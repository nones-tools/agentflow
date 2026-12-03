import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import { EngineImpl } from "./engine";
import { AgentFlowError, asAgentFlowError } from "./errors";
import { isPlainObject } from "./json";
import { JsonLines, JsonLineWriter } from "./jsonl-socket";
import {
  isDrainReadOnlyAction,
  isRpcAction,
  operatorOptions,
  parseAmendRunArgs,
  type DrainOptions,
  type DrainReport,
  type RpcActionArgs,
  type RpcErrorPayload,
  type RpcRequest,
  type RpcResponse,
} from "./protocol";
import type {
  AppendRequest,
  Engine,
  RunRequest,
  SendOptions,
  ServeHandle,
  ServeOptions,
} from "./types";

interface FileIdentity {
  dev: number;
  ino: number;
}

interface LockSnapshot extends FileIdentity {
  content: string;
}

interface LockHandle {
  path: string;
  release(): void;
}

/** Owner-private record of the custom socket a daemon bound for a state dir. */
interface SocketReceipt extends FileIdentity {
  path: string;
}

interface ServerConnection {
  lines: JsonLines;
  writer: JsonLineWriter<ServerConnection>;
  chain: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
  /** In-flight request count; zero means the connection is idle. */
  busy: number;
  /** Set before any shutdown: close once the current reply is written. */
  closeAfterChain: boolean;
}

const DEFAULT_MAX_REQUEST_BYTES = 1_000_000;
const MAX_SOCKET_PATH_BYTES = 100;
const LOCK_ATTEMPTS = 8;
const SOCKET_PROBE_TIMEOUT_MS = 250;
const SOCKET_RECEIPT_FILE = "socket.receipt";

/**
 * Shutdown supervisor shared by `close()`, the `drain` RPC and the host
 * `ServeHandle.drain()`. Exactly one engine shutdown runs; concurrent
 * requests join it. The caller's reply is flushed before the socket path and
 * the state-directory lock are released, so a replacement daemon can never
 * start against a live owner.
 */
class ShutdownSupervisor {
  private report: DrainReport | undefined;
  private settled: Promise<void> | undefined;
  /** True once the engine drain has settled. */
  done = false;

  constructor(
    private readonly engine: Engine,
    private readonly sockets: Set<Socket<ServerConnection>>,
    private readonly defaultGraceMs: number | undefined,
  ) {}

  /**
   * Starts or joins the drain. The grace deadline only bounds how long the
   * engine may take to settle; the engine's own durable summary (including
   * its recovery reasons) is the report either way.
   */
  async drain(graceMs?: number): Promise<DrainReport> {
    if (this.settled === undefined) {
      // Keep read-only requests available until the engine settles.
      for (const live of this.sockets) {
        const state = live.data;
        if (state === undefined || state.closed) continue;
        state.closeAfterChain = true;
      }
      // The drain caller's own request is still in flight; shutdown closes it
      // right after its reply is flushed.
      this.settled = this.run(graceMs ?? this.defaultGraceMs);
    }
    await this.settled;
    const report = this.report;
    if (report === undefined) {
      throw new AgentFlowError("closed", "daemon drain did not settle");
    }
    return report;
  }

  private async run(graceMs: number | undefined): Promise<void> {
    // The engine owns the durable summary and its grace handling. It is
    // observed either way so a rejection can never surface as unhandled.
    const closing = this.engine.drain(graceMs).then(
      (summary) => summary,
      () => undefined,
    );
    const summary = await closing;
    if (summary === undefined) {
      // The engine rejected; a joining caller sees the same failure.
      throw new AgentFlowError("closed", "daemon drain failed");
    }
    this.report = summary;
    this.done = true;
    // Idle connections close now. The drain caller is still busy with its own
    // reply and every other in-flight reply drains first; shutdown then
    // closes the rest.
    for (const live of this.sockets) {
      const state = live.data;
      if (state !== undefined && state.busy === 0 && state.closeAfterChain) {
        closeConnection(live, true);
      }
    }
  }
}

/**
 * Detect an engine generation that carries the lifecycle operator surface.
 * Structural detection keeps the listener callable for older engines, which
 * answer with a `capability` error instead of failing to start.
 */
type OperatorKeys =
  | "pauseRun"
  | "continueRun"
  | "limitRun"
  | "retryRun"
  | "amendRun"
  | "operations"
  | "recovery";

function requireRunOperator(engine: Engine): Engine {
  const candidate = engine as Partial<Record<OperatorKeys, unknown>>;
  const present: OperatorKeys[] = [
    "pauseRun",
    "continueRun",
    "limitRun",
    "retryRun",
    "amendRun",
    "operations",
    "recovery",
  ];
  if (present.every((key) => typeof candidate[key] === "function")) {
    return engine;
  }
  throw new AgentFlowError(
    "capability",
    "this daemon does not support lifecycle operator actions",
  );
}

/**
 * Starts the owner-only Unix socket daemon around a new engine.
 *
 * The listener never uses TCP, never exposes the state directory, and owns a
 * lock file for the lifetime of the process.
 */
export async function serve(options: ServeOptions): Promise<ServeHandle> {
  return serveWithEngine(options, (options) => new EngineImpl(options));
}

/**
 * Binds the owner-only Unix socket listener to a caller-provided engine.
 *
 * This is the structural seam used by integration tests and by embedders
 * that already own an engine. The listener, lock and drain semantics are
 * identical to `serve`; only the engine is supplied.
 */
export async function serveWithEngine(
  options: ServeOptions,
  engineFactory: (options: ServeOptions) => Engine | Promise<Engine>,
): Promise<ServeHandle> {
  if (!isPlainObject(options)) {
    throw new AgentFlowError("validation", "serve options must be an object");
  }
  if (typeof options.stateDir !== "string" || options.stateDir === "") {
    throw new AgentFlowError(
      "validation",
      "stateDir must be a non-empty string",
    );
  }
  if (graceIsInvalid(options.rpc?.drainGraceMs)) {
    throw new AgentFlowError(
      "validation",
      "rpc.drainGraceMs must be a non-negative number",
    );
  }

  const socketPath =
    options.socketPath === undefined
      ? join(options.stateDir, "s.sock")
      : options.socketPath;
  if (typeof socketPath !== "string" || socketPath === "") {
    throw new AgentFlowError(
      "validation",
      "socketPath must be a non-empty string",
    );
  }
  if (new TextEncoder().encode(socketPath).length > MAX_SOCKET_PATH_BYTES) {
    throw new AgentFlowError(
      "validation",
      `socketPath is too long for a Unix domain socket (${socketPath}); use a short path`,
    );
  }
  const customSocket = options.socketPath !== undefined;

  // Existing directories are never chmodded. They must already be a real,
  // same-owner, private 0700 directory. Only a missing directory is created.
  preparePrivateDirectory(options.stateDir, "stateDir");
  if (customSocket) {
    preparePrivateDirectory(dirname(socketPath), "socket parent");
  }

  const lock = acquireLock(options.stateDir);
  let engine: Engine | undefined;
  let server: UnixSocketListener<ServerConnection> | undefined;
  const sockets = new Set<Socket<ServerConnection>>();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let supervisor: ShutdownSupervisor | undefined;
  let ownedSocket: FileIdentity | undefined;
  const defaultGraceMs = options.rpc?.drainGraceMs;

  const hostDrain = (options?: DrainOptions): Promise<DrainReport> =>
    drainWithGrace(options?.graceMs);

  const cleanup = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      if (server !== undefined) {
        const current = server;
        server = undefined;
        current.stop(false);
      }
      // In-flight replies are finished and written before the engine is
      // drained: a request that was already admitted keeps its reply.
      await flushInFlightReplies();
      if (engine !== undefined) {
        // One supervisor: the engine drains once whether the host called
        // `close()`, `drain()` or a client sent the `drain` RPC. A drain that
        // was already requested is joined, never repeated.
        await hostDrain();
      }
      // The socket path and the lock are released only after every reply,
      // including the drain report, has reached the wire.
      await closeIdleConnections();
    } finally {
      for (const socket of sockets) closeConnection(socket);
      sockets.clear();
      if (ownedSocket !== undefined) {
        removeOwnedSocket(socketPath, ownedSocket);
        ownedSocket = undefined;
      }
      lock.release();
    }
  };

  /** Waits until no connection has an admitted request in flight. */
  async function flushInFlightReplies(): Promise<void> {
    while (true) {
      const busy = [...sockets].filter(
        (socket) => !socket.data.closed && socket.data.busy > 0,
      );
      if (busy.length === 0) return;
      await Promise.all(busy.map((socket) => socket.data.chain));
    }
  }

  /** Closes every connection; all replies are already on the wire. */
  async function closeIdleConnections(): Promise<void> {
    await flushInFlightReplies();
    for (const socket of [...sockets]) closeConnection(socket, true);
  }

  try {
    if (customSocket) {
      // A custom path may be shared with a daemon that uses another stateDir.
      // A path is reclaimed only when this state dir's receipt proves that
      // this state's own daemon bound exactly that inode and it is now stale.
      await reclaimStaleCustomSocket(options.stateDir, socketPath);
    } else {
      // Holding this state directory's lock is the proof that a default
      // socket left at this path belongs to no live daemon for this state.
      await removeStaleDefaultSocket(socketPath);
    }
    engine = await engineFactory(options);
    const runningEngine = engine;
    await runningEngine.ready();

    const maxRequestBytes =
      options.rpc?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    const idleTimeoutMs = options.rpc?.idleTimeoutMs ?? 0;

    function resetIdleTimeout(socket: Socket<ServerConnection>): void {
      if (!(idleTimeoutMs > 0) || socket.data.closed) return;
      clearTimeout(socket.data.idleTimer);
      socket.data.idleTimer = setTimeout(
        () => closeConnection(socket),
        idleTimeoutMs,
      );
    }

    server = Bun.listen<ServerConnection>({
      unix: socketPath,
      allowHalfOpen: false,
      socket: {
        open(socket) {
          socket.data = {
            lines: new JsonLines(maxRequestBytes),
            writer: new JsonLineWriter(socket),
            chain: Promise.resolve(),
            closed: false,
            busy: 0,
            closeAfterChain: isDraining(),
          };
          sockets.add(socket);
          resetIdleTimeout(socket);
        },
        data(socket, chunk) {
          const connection = socket.data;
          if (connection.closed) return;
          resetIdleTimeout(socket);
          const withinLimit = connection.lines.receive(chunk, (line) => {
            connection.busy += 1;
            connection.chain = connection.chain
              .then(() =>
                handleLine(
                  runningEngine,
                  line,
                  (response) => {
                    if (connection.closed) return;
                    resetIdleTimeout(socket);
                    if (!connection.writer.send(response))
                      closeConnection(socket);
                  },
                  (graceMs) => drainWithGrace(graceMs),
                  isDraining,
                ),
              )
              .then(
                () => {
                  connection.busy -= 1;
                  if (connection.closeAfterChain && connection.busy === 0) {
                    // A read-only call admitted just before the drain still
                    // gets its reply; shutdown starts once it has settled.
                    if (supervisor?.done === true && engine !== undefined) {
                      closePromise ??= cleanup();
                      void closePromise.catch(() => {});
                    }
                  }
                },
                () => {
                  connection.busy -= 1;
                  closeConnection(socket);
                },
              );
          });
          if (!withinLimit) closeConnection(socket);
        },
        drain(socket) {
          if (socket.data.closed) return;
          if (!socket.data.writer.drain()) closeConnection(socket);
          else resetIdleTimeout(socket);
        },
        error(socket) {
          closeConnection(socket);
        },
        close(socket) {
          socket.data.closed = true;
          clearTimeout(socket.data.idleTimer);
          sockets.delete(socket);
        },
      },
    });
    ownedSocket = socketIdentity(socketPath);
    chmodSync(socketPath, 0o600);
    if (customSocket) {
      // Publish the reclaimable receipt while the state lock is still held.
      writeSocketReceipt(options.stateDir, socketPath, ownedSocket);
    }
  } catch (error) {
    try {
      await cleanup();
    } catch {
      // Preserve the startup error; cleanup is best-effort.
    }
    throw error;
  }

  return {
    socketPath,
    // Host-facing graceful drain: the same single supervisor operation the
    // `drain` RPC joins, so an embedded host shares the daemon contract.
    async drain(options: DrainOptions = {}): Promise<DrainReport> {
      const report = await drainWithGrace(options.graceMs);
      closePromise ??= cleanup();
      await closePromise;
      return report;
    },
    close(): Promise<void> {
      if (closePromise === undefined) closePromise = cleanup();
      return closePromise;
    },
  };

  function drainWithGrace(graceMs?: number): Promise<DrainReport> {
    if (supervisor === undefined) {
      const runningEngine = engine;
      if (runningEngine === undefined) {
        return Promise.reject(
          new AgentFlowError("closed", "daemon is already closed"),
        );
      }
      supervisor = new ShutdownSupervisor(
        runningEngine,
        sockets,
        defaultGraceMs,
      );
    }
    return supervisor.drain(graceMs);
  }

  /** True once a host or client drain has started. */
  function isDraining(): boolean {
    return supervisor !== undefined;
  }
}

function closeConnection(
  socket: Socket<ServerConnection>,
  graceful = false,
): void {
  if (socket.data.closed) return;
  socket.data.closed = true;
  clearTimeout(socket.data.idleTimer);
  if (graceful) socket.end();
  else socket.terminate();
}

async function handleLine(
  engine: Engine,
  line: string,
  send: (response: RpcResponse) => void,
  drain: (graceMs?: number) => Promise<DrainReport>,
  isDraining: () => boolean,
): Promise<void> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    send(failure(null, "ipc", "request is not valid JSON"));
    return;
  }
  if (!isPlainObject(request)) {
    send(failure(null, "ipc", "request must be a JSON object"));
    return;
  }
  const id =
    typeof request.id === "string" || typeof request.id === "number"
      ? request.id
      : null;
  if (typeof request.action !== "string" || !isRpcAction(request.action)) {
    send(failure(id, "ipc", `unknown action ${String(request.action)}`));
    return;
  }
  if (isDraining() && !isDrainReadOnlyAction(request.action)) {
    // Mutations are refused before any argument validation or engine call;
    // read-only progress still flows during the grace period.
    send(
      failure(
        id,
        "closed",
        `daemon is draining; ${request.action} is not accepted`,
        { action: request.action, draining: true },
      ),
    );
    return;
  }
  let args: unknown;
  try {
    args = validateActionArgs(request.action, request.args);
  } catch (error) {
    const failureInfo = asAgentFlowError(error);
    send(failure(id, failureInfo.code, failureInfo.message, failureInfo.data));
    return;
  }

  try {
    const result = await dispatch(engine, request.action, args, drain);
    send({ id, ok: true, result });
  } catch (error) {
    const failureInfo = asAgentFlowError(error);
    send(failure(id, failureInfo.code, failureInfo.message, failureInfo.data));
  }
}

function failure(
  id: string | number | null,
  code: string,
  message: string,
  data?: unknown,
): RpcResponse {
  const error: RpcErrorPayload = {
    code,
    message,
    ...(data === undefined ? {} : { data }),
  };
  return { id, ok: false, error };
}

async function dispatch(
  engine: Engine,
  action: string,
  args: unknown,
  drain: (graceMs?: number) => Promise<DrainReport>,
): Promise<unknown> {
  switch (action) {
    case "ping":
      return { ok: true, at: Date.now() };
    case "start":
      return engine.start(args as RunRequest);
    case "runs":
      return engine.runs();
    case "status":
      return engine.status((args as RpcActionArgs["status"]).id);
    case "events": {
      const typed = args as RpcActionArgs["events"];
      return engine.events(typed.id, {
        ...(typed.after === undefined ? {} : { after: typed.after }),
        ...(typed.agentId === undefined ? {} : { agentId: typed.agentId }),
      });
    }
    case "append": {
      const typed = args as RpcActionArgs["append"];
      return engine.append(typed.id, {
        waves: typed.waves,
        ...(typed.scripts === undefined ? {} : { scripts: typed.scripts }),
        ...(typed.gates === undefined ? {} : { gates: typed.gates }),
      } as AppendRequest);
    }
    case "send": {
      const typed = args as RpcActionArgs["send"];
      const options: SendOptions = {
        prompt: typed.prompt,
        ...(typed.delivery === undefined ? {} : { delivery: typed.delivery }),
        ...(typed.fromRun === undefined ? {} : { fromRun: typed.fromRun }),
        ...(typed.messageId === undefined
          ? {}
          : { messageId: typed.messageId }),
      };
      return engine.send(typed.id, typed.agentId, options);
    }
    case "seal":
      return engine.seal((args as RpcActionArgs["seal"]).id);
    case "cancel":
      return engine.cancel((args as RpcActionArgs["cancel"]).id);
    case "resume": {
      const typed = args as RpcActionArgs["resume"];
      return engine.resume(typed.id, typed.agentId, {
        ...(typed.prompt === undefined ? {} : { prompt: typed.prompt }),
      });
    }
    case "limits":
      return engine.limits();
    case "output": {
      const typed = args as RpcActionArgs["output"];
      return engine.output(typed.id, typed.artifactId);
    }
    case "pauseRun": {
      const typed = args as RpcActionArgs["pauseRun"];
      const { id, ...options } = typed;
      return requireRunOperator(engine).pauseRun(id, options);
    }
    case "continueRun": {
      const typed = args as RpcActionArgs["continueRun"];
      const { id, ...options } = typed;
      return requireRunOperator(engine).continueRun(id, options);
    }
    case "limitRun": {
      const typed = args as RpcActionArgs["limitRun"];
      const { id, maxConcurrent, ...options } = typed;
      return requireRunOperator(engine).limitRun(id, maxConcurrent, options);
    }
    case "retryRun": {
      const typed = args as RpcActionArgs["retryRun"];
      const { id, ...options } = typed;
      return requireRunOperator(engine).retryRun(id, options);
    }
    case "amendRun": {
      const typed = args as RpcActionArgs["amendRun"];
      return requireRunOperator(engine).amendRun(typed.id, typed.amendment);
    }
    case "operations":
      return requireRunOperator(engine).operations(
        (args as RpcActionArgs["operations"]).id,
      );
    case "recovery":
      return requireRunOperator(engine).recovery(
        (args as RpcActionArgs["recovery"]).id,
      );
    case "drain": {
      const typed = args as RpcActionArgs["drain"];
      return drain(typed.graceMs);
    }
    default:
      throw new AgentFlowError("ipc", `action ${action} is not allowed`);
  }
}

function validateActionArgs(action: string, args: unknown): unknown {
  const object =
    args === undefined || args === null
      ? {}
      : (() => {
          if (!isPlainObject(args)) {
            throw new AgentFlowError("ipc", "request.args must be an object");
          }
          return args;
        })();

  switch (action) {
    case "ping":
    case "runs":
    case "limits":
      return object;
    case "start":
      return object;
    case "status":
    case "seal":
    case "cancel":
      return { id: requireString(object, "id") };
    case "events":
      return {
        id: requireString(object, "id"),
        ...optionalNumber(object, "after"),
        ...optionalString(object, "agentId"),
      };
    case "append": {
      if (!Array.isArray(object.waves)) {
        throw new AgentFlowError("ipc", "append args.waves must be an array");
      }
      for (const key of ["scripts", "gates"] as const) {
        if (object[key] !== undefined && !Array.isArray(object[key])) {
          throw new AgentFlowError(
            "ipc",
            `append args.${key} must be an array`,
          );
        }
      }
      return {
        id: requireString(object, "id"),
        waves: object.waves,
        ...(object.scripts === undefined ? {} : { scripts: object.scripts }),
        ...(object.gates === undefined ? {} : { gates: object.gates }),
      };
    }
    case "send": {
      const delivery = object.delivery;
      if (
        delivery !== undefined &&
        delivery !== "steer" &&
        delivery !== "queue"
      ) {
        throw new AgentFlowError(
          "ipc",
          "send args.delivery must be steer or queue",
        );
      }
      return {
        id: requireString(object, "id"),
        agentId: requireString(object, "agentId"),
        prompt: requireString(object, "prompt"),
        ...(delivery === undefined ? {} : { delivery }),
        ...optionalString(object, "fromRun"),
        ...optionalString(object, "messageId"),
      };
    }
    case "resume":
      return {
        id: requireString(object, "id"),
        agentId: requireString(object, "agentId"),
        ...optionalString(object, "prompt"),
      };
    case "output":
      return {
        id: requireString(object, "id"),
        artifactId: requireString(object, "artifactId"),
      };
    case "pauseRun":
    case "continueRun":
      return {
        id: requireString(object, "id"),
        ...operatorOptions(object, action),
      };
    case "retryRun": {
      const steps = object.steps;
      if (
        steps !== undefined &&
        (!Array.isArray(steps) ||
          steps.some((step) => typeof step !== "string" || step === ""))
      ) {
        throw new AgentFlowError(
          "ipc",
          "retryRun args.steps must be an array of non-empty strings",
        );
      }
      return {
        id: requireString(object, "id"),
        ...operatorOptions(object, action),
        ...(steps === undefined ? {} : { steps }),
      };
    }
    case "limitRun": {
      const maxConcurrent = object.maxConcurrent;
      if (
        typeof maxConcurrent !== "number" ||
        !Number.isSafeInteger(maxConcurrent) ||
        maxConcurrent < 1
      ) {
        throw new AgentFlowError(
          "ipc",
          "limitRun args.maxConcurrent must be a positive safe integer",
        );
      }
      return {
        id: requireString(object, "id"),
        maxConcurrent,
        ...operatorOptions(object, action),
      };
    }
    case "amendRun":
      return parseAmendRunArgs({
        ...object,
        id: requireString(object, "id"),
      });
    case "operations":
    case "recovery":
      return { id: requireString(object, "id") };
    case "drain":
      return optionalNumber(object, "graceMs");
    default:
      throw new AgentFlowError("ipc", `unknown action ${action}`);
  }
}
function requireString(object: Record<string, unknown>, key: string): string {
  const value = object[key];
  if (typeof value !== "string" || value === "") {
    throw new AgentFlowError("ipc", `args.${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(
  object: Record<string, unknown>,
  key: string,
): Record<string, string> {
  const value = object[key];
  if (value === undefined) return {};
  if (typeof value !== "string") {
    throw new AgentFlowError("ipc", `args.${key} must be a string`);
  }
  return { [key]: value };
}

function optionalNumber(
  object: Record<string, unknown>,
  key: string,
): Record<string, number> {
  const value = object[key];
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new AgentFlowError(
      "ipc",
      `args.${key} must be a non-negative number`,
    );
  }
  return { [key]: value };
}

function graceIsInvalid(value: unknown): boolean {
  return (
    value !== undefined &&
    (typeof value !== "number" || !Number.isFinite(value) || value < 0)
  );
}

function preparePrivateDirectory(directory: string, label: string): void {
  let stats: Stats | undefined;
  try {
    stats = lstatSync(directory);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  if (stats === undefined) {
    // Only a directory created here is chmodded by the kernel/umask; an
    // existing directory is validated below and left untouched.
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    stats = lstatSync(directory);
  }
  assertPrivateDirectory(directory, stats, label);
}

function assertPrivateDirectory(
  directory: string,
  stats: Stats,
  label: string,
): void {
  if (stats.isSymbolicLink()) {
    throw new AgentFlowError(
      "conflict",
      `${label} must not be a symbolic link: ${directory}`,
    );
  }
  if (!stats.isDirectory()) {
    throw new AgentFlowError(
      "conflict",
      `${label} must be a directory: ${directory}`,
    );
  }
  const uid = currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw new AgentFlowError(
      "conflict",
      `${label} must be owned by the current user: ${directory}`,
    );
  }
  if ((stats.mode & 0o7777) !== 0o700) {
    throw new AgentFlowError(
      "conflict",
      `${label} must be a private 0700 directory: ${directory}`,
    );
  }
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * Reclaims a custom socket only when this state directory's own receipt proves
 * the path was bound by this daemon's predecessor for this state.
 *
 * Reclaim requires every proof: the receipt is a same-owner 0600 regular file,
 * records exactly this state dir and this canonical path with the identity
 * (device/inode) that is still present, the path is a same-owner socket that
 * refuses connections, and the identity still matches right before unlink.
 * Any other path — active, foreign, unrecorded, or replaced — is untouched and
 * rejected exactly like before.
 */
async function reclaimStaleCustomSocket(
  stateDir: string,
  socketPath: string,
): Promise<void> {
  let stats: Stats;
  try {
    stats = lstatSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }

  const realStateDir = realpathSync(stateDir);
  const canonicalPath = resolve(socketPath);
  const uid = currentUid();
  if (
    !stats.isSocket() ||
    (uid !== undefined && stats.uid !== uid) ||
    !receiptMatches(
      realStateDir,
      canonicalPath,
      { dev: stats.dev, ino: stats.ino },
      uid,
    )
  ) {
    throw occupiedCustomSocket(socketPath);
  }

  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (await socketAcceptsConnections(socketPath)) {
    throw occupiedCustomSocket(socketPath);
  }

  let current: Stats;
  try {
    current = lstatSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  // Re-check the identity immediately before unlink so a socket that was
  // replaced while probing is never removed.
  if (
    !current.isSocket() ||
    (uid !== undefined && current.uid !== uid) ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino
  ) {
    throw occupiedCustomSocket(socketPath);
  }

  try {
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
}

function occupiedCustomSocket(socketPath: string): AgentFlowError {
  return new AgentFlowError(
    "conflict",
    `custom socket path is already occupied: ${socketPath}`,
  );
}

function socketReceiptPath(stateDir: string): string {
  return join(stateDir, SOCKET_RECEIPT_FILE);
}

/**
 * True only when the receipt belongs to this state directory and records the
 * exact canonical socket path and the exact device/inode observed now. The
 * receipt must itself be a same-owner 0600 regular file.
 */
function receiptMatches(
  realStateDir: string,
  canonicalPath: string,
  identity: FileIdentity,
  uid: number | undefined,
): boolean {
  const path = socketReceiptPath(realStateDir);
  try {
    const stats = lstatSync(path);
    if (
      !stats.isFile() ||
      (stats.mode & 0o7777) !== 0o600 ||
      (uid !== undefined && stats.uid !== uid)
    ) {
      return false;
    }
    const record: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(record)) return false;
    return (
      record.stateDir === realStateDir &&
      record.socketPath === canonicalPath &&
      record.dev === identity.dev &&
      record.ino === identity.ino
    );
  } catch {
    return false;
  }
}

/** Atomically publishes this daemon's receipt for its custom socket. */
function writeSocketReceipt(
  stateDir: string,
  socketPath: string,
  identity: FileIdentity,
): void {
  const path = socketReceiptPath(stateDir);
  const tempPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let tempCreated = false;
  try {
    writeFileSync(
      tempPath,
      `${JSON.stringify({
        stateDir: realpathSync(stateDir),
        socketPath: resolve(socketPath),
        dev: identity.dev,
        ino: identity.ino,
      })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    tempCreated = true;
    // A hard link never replaces an existing receipt; a leftover receipt from
    // a predecessor is replaced only once startup proved it stale.
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
    linkSync(tempPath, path);
  } finally {
    if (tempCreated) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Another process may have removed our temporary name.
      }
    }
  }
}

function socketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), SOCKET_PROBE_TIMEOUT_MS);
    const finish = (active: boolean): void => {
      clearTimeout(timer);
      resolve(active);
    };
    void Bun.connect({
      unix: socketPath,
      socket: { data() {}, connectError() {}, error() {} },
    }).then(
      (socket) => {
        socket.terminate();
        finish(true);
      },
      (error: Error & { code?: string }) => {
        // Only a refused or vanished socket is safe to replace.
        finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
      },
    );
  });
}

function socketIdentity(socketPath: string): FileIdentity {
  const stats = lstatSync(socketPath);
  if (!stats.isSocket()) {
    throw new AgentFlowError(
      "internal",
      `listening socket disappeared: ${socketPath}`,
    );
  }
  const uid = currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw new AgentFlowError(
      "internal",
      `listening socket is owned by another user: ${socketPath}`,
    );
  }
  return { dev: stats.dev, ino: stats.ino };
}

function removeOwnedSocket(socketPath: string, identity: FileIdentity): void {
  try {
    const stats = lstatSync(socketPath);
    if (!stats.isSocket()) return;
    const uid = currentUid();
    if (uid !== undefined && stats.uid !== uid) return;
    // Only the socket this process bound is removed; a replaced path is left.
    if (stats.dev !== identity.dev || stats.ino !== identity.ino) return;
    unlinkSync(socketPath);
  } catch {
    // Already gone or no longer removable; never touch an unverified path.
  }
}

async function removeStaleDefaultSocket(socketPath: string): Promise<void> {
  let stats: Stats;
  try {
    stats = lstatSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  if (!stats.isSocket()) {
    throw new AgentFlowError(
      "conflict",
      `socket path exists and is not a socket: ${socketPath}`,
    );
  }
  const uid = currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw new AgentFlowError(
      "conflict",
      `socket path is owned by another user: ${socketPath}`,
    );
  }

  // Holding this state directory's lock proves the socket belongs to no live
  // daemon, so an accepting socket here is a foreign process, not ours.
  if (await socketAcceptsConnections(socketPath)) {
    throw new AgentFlowError(
      "conflict",
      `socket path is already in use: ${socketPath}`,
    );
  }

  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  let current: Stats;
  try {
    current = lstatSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  // Never unlink a socket that was replaced while it was being probed.
  if (
    !current.isSocket() ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino
  ) {
    throw new AgentFlowError(
      "conflict",
      `socket path changed while checking it: ${socketPath}`,
    );
  }

  try {
    unlinkSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
}

function acquireLock(stateDir: string): LockHandle {
  const path = join(stateDir, "daemon.lock");
  const content = `${process.pid}\n`;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    const tempPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let tempCreated = false;
    try {
      // Publish the complete lock content atomically via a hard link so a
      // competing process can never observe a half-written owner record.
      writeFileSync(tempPath, content, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      tempCreated = true;
      const tempStats = lstatSync(tempPath);
      linkSync(tempPath, path);
      const identity: FileIdentity = {
        dev: tempStats.dev,
        ino: tempStats.ino,
      };
      return {
        path,
        release(): void {
          releaseLock(path, identity, content);
        },
      };
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      if (!tempCreated) continue;
      const snapshot = snapshotLock(path);
      if (snapshot === undefined) continue;
      const owner = parseLockOwner(snapshot.content);
      if (owner !== undefined && processAlive(owner)) {
        throw new AgentFlowError(
          "locked",
          `state directory ${stateDir} is already owned by daemon ${owner}`,
          { owner },
        );
      }
      // Remove the stale record only if it is still byte-for-byte and
      // inode-for-inode the record that was inspected. This prevents a
      // racing daemon's fresh lock from being deleted.
      unlinkStaleLock(path, snapshot);
    } finally {
      if (tempCreated) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Another process may have removed our temporary name.
        }
      }
    }
  }
  throw new AgentFlowError(
    "locked",
    `could not acquire state directory lock at ${path}`,
  );
}

function snapshotLock(path: string): LockSnapshot | undefined {
  try {
    const stats = lstatSync(path);
    return {
      content: readFileSync(path, "utf8"),
      dev: stats.dev,
      ino: stats.ino,
    };
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseLockOwner(content: string): number | undefined {
  const firstLine = content.split("\n", 1)[0]?.trim() ?? "";
  const owner = Number(firstLine);
  return Number.isInteger(owner) && owner > 0 ? owner : undefined;
}

function unlinkStaleLock(path: string, snapshot: LockSnapshot): void {
  let current: LockSnapshot | undefined;
  try {
    current = snapshotLock(path);
  } catch {
    return;
  }
  if (
    current === undefined ||
    current.dev !== snapshot.dev ||
    current.ino !== snapshot.ino ||
    current.content !== snapshot.content
  ) {
    return;
  }
  try {
    unlinkSync(path);
  } catch {
    // Another process may have removed it first.
  }
}

function releaseLock(
  path: string,
  identity: FileIdentity,
  content: string,
): void {
  try {
    const stats = lstatSync(path);
    if (stats.dev !== identity.dev || stats.ino !== identity.ino) return;
    if (readFileSync(path, "utf8") !== content) return;
    unlinkSync(path);
  } catch {
    // Already removed or replaced by another owner.
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

// Keep the request shape visible to TypeScript consumers of the protocol.
export type { RpcRequest };
