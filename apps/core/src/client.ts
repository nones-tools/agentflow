import type { Socket } from "bun";
import { AgentFlowError } from "./errors";
import { sleep } from "./json";
import { JsonLines, JsonLineWriter } from "./jsonl-socket";
import type {
  AmendRunPayload,
  DrainOptions,
  DrainReport,
  RpcResponse,
} from "./protocol";
import type {
  AmendPreview,
  AppendRequest,
  ArtifactOutput,
  Client,
  ClientEventsOptions,
  ClientOptions,
  ContinueRunOptions,
  EngineEvent,
  LimitRunOptions,
  LimitsSnapshot,
  MessageSnapshot,
  OperationReceipt,
  PauseRunOptions,
  RecoveryItem,
  ResumeOptions,
  RetryRunOptions,
  RunRequest,
  RunSnapshot,
  SendOptions,
} from "./types";

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ClientConnection {
  lines: JsonLines;
  writer: JsonLineWriter<ClientConnection>;
}

/**
 * Local JSON-lines RPC client. Event waits are ordinary cursor polls with an
 * optional abort signal, so a closed caller never changes daemon state.
 */
export function createClient(options: ClientOptions): Client {
  return new ClientImpl(options);
}

class ClientImpl implements Client {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  private socket: Socket<ClientConnection> | undefined;
  private connecting: Promise<Socket<ClientConnection>> | undefined;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCall>();

  constructor(options: ClientOptions) {
    if (
      options === null ||
      typeof options !== "object" ||
      typeof options.socketPath !== "string" ||
      options.socketPath === ""
    ) {
      throw new AgentFlowError(
        "validation",
        "createClient requires socketPath",
      );
    }
    this.socketPath = options.socketPath;
    this.timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : 30_000;
  }

  async start(request: RunRequest): Promise<RunSnapshot> {
    return this.call<RunSnapshot>("start", request);
  }

  async runs(): Promise<RunSnapshot[]> {
    return this.call<RunSnapshot[]>("runs", {});
  }

  async status(id: string): Promise<RunSnapshot> {
    return this.call<RunSnapshot>("status", { id });
  }

  async events(
    id: string,
    options: ClientEventsOptions = {},
  ): Promise<EngineEvent[]> {
    const waitMs = Math.max(0, options.waitMs ?? 0);
    const pollInterval = Math.max(10, options.pollIntervalMs ?? 50);
    const deadline = Date.now() + waitMs;
    while (true) {
      if (this.closed) throw new AgentFlowError("closed", "client is closed");
      if (options.signal?.aborted) return [];
      const events = await this.call<EngineEvent[]>("events", {
        id,
        ...(options.after === undefined ? {} : { after: options.after }),
        ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
      });
      if (events.length > 0) return events;
      if (Date.now() >= deadline) return [];
      try {
        await sleep(
          Math.min(pollInterval, Math.max(0, deadline - Date.now())),
          options.signal,
        );
      } catch {
        return [];
      }
    }
  }

  async append(id: string, request: AppendRequest): Promise<RunSnapshot> {
    return this.call<RunSnapshot>("append", {
      id,
      waves: request.waves,
      ...(request.scripts === undefined ? {} : { scripts: request.scripts }),
      ...(request.gates === undefined ? {} : { gates: request.gates }),
    });
  }

  async send(
    id: string,
    agentId: string,
    options: SendOptions,
  ): Promise<MessageSnapshot> {
    return this.call<MessageSnapshot>("send", {
      id,
      agentId,
      prompt: options.prompt,
      ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
      ...(options.fromRun === undefined ? {} : { fromRun: options.fromRun }),
      ...(options.messageId === undefined
        ? {}
        : { messageId: options.messageId }),
    });
  }

  async seal(id: string): Promise<RunSnapshot> {
    return this.call<RunSnapshot>("seal", { id });
  }

  async cancel(id: string): Promise<RunSnapshot> {
    return this.call<RunSnapshot>("cancel", { id });
  }

  async resume(
    id: string,
    agentId: string,
    options: ResumeOptions = {},
  ): Promise<RunSnapshot> {
    return this.call<RunSnapshot>("resume", {
      id,
      agentId,
      ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    });
  }

  async limits(): Promise<LimitsSnapshot> {
    return this.call<LimitsSnapshot>("limits", {});
  }

  async output(id: string, artifactId: string): Promise<ArtifactOutput> {
    return this.call<ArtifactOutput>("output", { id, artifactId });
  }

  async pauseRun(
    id: string,
    options: PauseRunOptions = {},
  ): Promise<OperationReceipt> {
    return this.call<OperationReceipt>("pauseRun", { id, ...options });
  }

  async continueRun(
    id: string,
    options: ContinueRunOptions = {},
  ): Promise<OperationReceipt> {
    return this.call<OperationReceipt>("continueRun", { id, ...options });
  }

  async limitRun(
    id: string,
    maxConcurrent: number,
    options: LimitRunOptions = {},
  ): Promise<OperationReceipt> {
    return this.call<OperationReceipt>("limitRun", {
      id,
      maxConcurrent,
      ...options,
    });
  }

  async retryRun(
    id: string,
    options: RetryRunOptions = {},
  ): Promise<OperationReceipt> {
    return this.call<OperationReceipt>("retryRun", { id, ...options });
  }

  async amendRun(
    id: string,
    amendment: AmendRunPayload,
  ): Promise<AmendPreview> {
    return this.call<AmendPreview>("amendRun", {
      id,
      amendment: {
        input: amendment.input,
        ...(amendment.strategy === undefined
          ? {}
          : { strategy: amendment.strategy }),
        ...(amendment.newRunId === undefined
          ? {}
          : { newRunId: amendment.newRunId }),
        ...(amendment.apply === undefined ? {} : { apply: amendment.apply }),
        ...operatorOptionsOf(amendment),
      },
    });
  }

  async operations(id: string): Promise<OperationReceipt[]> {
    return this.call<OperationReceipt[]>("operations", { id });
  }

  async recovery(id: string): Promise<RecoveryItem[]> {
    return this.call<RecoveryItem[]>("recovery", { id });
  }

  async drain(options: DrainOptions = {}): Promise<DrainReport> {
    return this.call<DrainReport>(
      "drain",
      options.graceMs === undefined ? {} : { graceMs: options.graceMs },
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new AgentFlowError("closed", "client is closed"));
    this.socket?.terminate();
    this.socket = undefined;
  }

  private call<T>(action: string, args: unknown): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AgentFlowError("closed", "client is closed"));
    }
    return this.connect().then(
      (socket) =>
        new Promise<T>((resolve, reject) => {
          if (this.closed) {
            reject(new AgentFlowError("closed", "client is closed"));
            return;
          }
          const id = this.nextId;
          this.nextId += 1;
          const timer = setTimeout(() => {
            this.pending.delete(id);
            reject(
              new AgentFlowError(
                "ipc",
                `request ${action} timed out after ${this.timeoutMs}ms`,
              ),
            );
          }, this.timeoutMs);
          this.pending.set(id, {
            resolve: (value) => resolve(value as T),
            reject,
            timer,
          });
          try {
            if (!socket.data.writer.send({ id, action, args })) {
              throw new AgentFlowError(
                "ipc",
                "could not write request: connection is closed",
              );
            }
          } catch (error) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(error);
          }
        }),
    );
  }

  private connect(): Promise<Socket<ClientConnection>> {
    if (this.closed) {
      return Promise.reject(new AgentFlowError("closed", "client is closed"));
    }
    if (this.socket !== undefined && this.socket.readyState === 1) {
      return Promise.resolve(this.socket);
    }
    if (this.connecting !== undefined) return this.connecting;
    if (this.socket !== undefined) {
      const stale = this.socket;
      this.disconnected(stale);
      stale.terminate();
    }
    this.connecting = Bun.connect<ClientConnection>({
      unix: this.socketPath,
      socket: {
        open: (socket) => {
          socket.data = {
            lines: new JsonLines(),
            writer: new JsonLineWriter(socket),
          };
          if (this.closed) socket.terminate();
          else this.socket = socket;
        },
        data: (socket, chunk) => {
          if (this.socket !== socket) return;
          socket.data.lines.receive(chunk, (line) => this.handleLine(line));
        },
        drain(socket) {
          if (!socket.data.writer.drain()) socket.terminate();
        },
        connectError() {},
        error(socket) {
          socket.terminate();
        },
        close: (socket) => {
          this.disconnected(socket);
        },
      },
    })
      .then(
        (socket) => {
          if (this.closed)
            throw new AgentFlowError("closed", "client is closed");
          if (this.socket !== socket) {
            throw new AgentFlowError(
              "ipc",
              "daemon connection closed before reply",
            );
          }
          return socket;
        },
        (error: Error) => {
          throw new AgentFlowError(
            "ipc",
            `could not connect to ${this.socketPath}: ${error.message}`,
          );
        },
      )
      .finally(() => {
        this.connecting = undefined;
      });
    return this.connecting;
  }

  private disconnected(socket: Socket<ClientConnection>): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.rejectAll(
      new AgentFlowError("ipc", "daemon connection closed before reply"),
    );
  }

  private handleLine(line: string): void {
    let parsed: RpcResponse;
    try {
      parsed = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }
    if (parsed === null || typeof parsed.id !== "number") return;
    const call = this.pending.get(parsed.id);
    if (call === undefined) return;
    this.pending.delete(parsed.id);
    clearTimeout(call.timer);
    if (parsed.ok) {
      call.resolve(parsed.result);
    } else {
      call.reject(
        new AgentFlowError(
          parsed.error.code as AgentFlowError["code"],
          parsed.error.message,
          parsed.error.data,
        ),
      );
    }
  }

  private rejectAll(error: unknown): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }
}

/** Copies only the shared operator fields that were actually provided. */
function operatorOptionsOf(
  options: PauseRunOptions,
): Pick<PauseRunOptions, "actionId" | "actor" | "reason"> {
  return {
    ...(options.actionId === undefined ? {} : { actionId: options.actionId }),
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  };
}
