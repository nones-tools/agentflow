import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join } from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import { EngineImpl } from "./engine";
import { AgentFlowError, asAgentFlowError } from "./errors";
import { isPlainObject } from "./json";
import { JsonLines, JsonLineWriter } from "./jsonl-socket";
import {
  isRpcAction,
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

interface ServerConnection {
  lines: JsonLines;
  writer: JsonLineWriter<ServerConnection>;
  chain: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

const DEFAULT_MAX_REQUEST_BYTES = 1_000_000;
const MAX_SOCKET_PATH_BYTES = 100;
const LOCK_ATTEMPTS = 8;
const SOCKET_PROBE_TIMEOUT_MS = 250;

/**
 * Starts the owner-only Unix socket daemon around a new engine.
 *
 * The listener never uses TCP, never exposes the state directory, and owns a
 * lock file for the lifetime of the process.
 */
export async function serve(options: ServeOptions): Promise<ServeHandle> {
  if (!isPlainObject(options)) {
    throw new AgentFlowError("validation", "serve options must be an object");
  }
  if (typeof options.stateDir !== "string" || options.stateDir === "") {
    throw new AgentFlowError(
      "validation",
      "stateDir must be a non-empty string",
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
  let ownedSocket: FileIdentity | undefined;

  const cleanup = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    for (const socket of sockets) closeConnection(socket);
    sockets.clear();
    try {
      if (server !== undefined) {
        const current = server;
        server = undefined;
        current.stop(true);
      }
      if (engine !== undefined) {
        const current = engine;
        engine = undefined;
        await current.close();
      }
    } finally {
      if (ownedSocket !== undefined) {
        removeOwnedSocket(socketPath, ownedSocket);
        ownedSocket = undefined;
      }
      lock.release();
    }
  };

  try {
    if (customSocket) {
      // A custom path may be shared with a daemon that uses another stateDir,
      // so no existing path can be proven stale. Never unlink it.
      assertCustomSocketAvailable(socketPath);
    } else {
      // Holding this state directory's lock is the proof that a default
      // socket left at this path belongs to no live daemon for this state.
      await removeStaleDefaultSocket(socketPath);
    }
    engine = new EngineImpl(options);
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
          };
          sockets.add(socket);
          resetIdleTimeout(socket);
        },
        data(socket, chunk) {
          const connection = socket.data;
          if (connection.closed) return;
          resetIdleTimeout(socket);
          const withinLimit = connection.lines.receive(chunk, (line) => {
            connection.chain = connection.chain
              .then(() =>
                handleLine(runningEngine, line, (response) => {
                  if (connection.closed) return;
                  resetIdleTimeout(socket);
                  if (!connection.writer.send(response))
                    closeConnection(socket);
                }),
              )
              .catch(() => closeConnection(socket));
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
  } catch (error) {
    try {
      await cleanup();
    } catch {
      // Preserve the startup error; cleanup is best-effort.
    }
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  return {
    socketPath,
    close(): Promise<void> {
      if (closePromise === undefined) closePromise = cleanup();
      return closePromise;
    },
  };
}

function closeConnection(socket: Socket<ServerConnection>): void {
  if (socket.data.closed) return;
  socket.data.closed = true;
  clearTimeout(socket.data.idleTimer);
  socket.terminate();
}

async function handleLine(
  engine: Engine,
  line: string,
  send: (response: RpcResponse) => void,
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
  let args: unknown;
  try {
    args = validateActionArgs(request.action, request.args);
  } catch (error) {
    const failureInfo = asAgentFlowError(error);
    send(failure(id, failureInfo.code, failureInfo.message, failureInfo.data));
    return;
  }

  try {
    const result = await dispatch(engine, request.action, args);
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
      return { id: requireString(object, "id"), waves: object.waves };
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

function assertCustomSocketAvailable(socketPath: string): void {
  try {
    lstatSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  throw new AgentFlowError(
    "conflict",
    `custom socket path is already occupied: ${socketPath}`,
  );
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

  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (await socketAcceptsConnections(socketPath)) {
    throw new AgentFlowError(
      "conflict",
      `socket path is already in use: ${socketPath}`,
    );
  }

  let current: Stats;
  try {
    current = lstatSync(socketPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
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
    if (stats.dev !== identity.dev || stats.ino !== identity.ino) return;
    unlinkSync(socketPath);
  } catch {
    // Already gone or no longer removable; never touch an unverified path.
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
