import { CodexProcessError, CodexTimeoutError } from "./errors";
import {
  JsonLineSplitter,
  asString,
  isRecord,
  readStream,
  type JsonRecord,
} from "./json";
import type { SpawnLike } from "./types";

/**
 * A newline-delimited JSON-RPC 2.0 client over a spawned app-server.
 *
 * Scope is deliberately narrow: initialize handshake, request/response with
 * bounded deadlines, and a clean shutdown. Server-initiated notifications are
 * recorded by type only; their payloads are never parsed or forwarded.
 */
export interface JsonRpcClient {
  request<T = unknown>(
    method: string,
    params: JsonRecord | undefined,
    timeoutMs: number,
  ): Promise<T>;
  notify(method: string, params?: JsonRecord): void;
  /** Resolves once the child has exited, if it has already started. */
  exitCode(): number | undefined;
  close(): Promise<void>;
}

export interface JsonRpcClientOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string | undefined>;
  spawn: SpawnLike;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SpawnedJsonRpcClient implements JsonRpcClient {
  private readonly pending = new Map<number, Pending>();
  private readonly child: ReturnType<SpawnLike>;
  private nextId = 1;
  private closed = false;
  private code: number | undefined;
  private stdoutTask: Promise<void> | undefined;
  private stderrTask: Promise<void> | undefined;
  private writer: WritableStreamDefaultWriter<Uint8Array> | undefined;

  constructor(options: JsonRpcClientOptions) {
    this.child = options.spawn([options.command, ...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdin = this.child.stdin;
    if (stdin) {
      this.writer = stdin.getWriter();
    }
    this.stdoutTask = this.pump();
    this.stderrTask = this.drainStderr();
    void this.child.exited
      .then((code) => {
        this.code = code;
        this.failAll(
          new CodexProcessError(
            `codex app-server exited with code ${code} before replying.`,
            code,
          ),
        );
      })
      .catch(() => {
        this.failAll(
          new CodexProcessError("codex app-server child failed to spawn."),
        );
      });
  }

  async request<T>(
    method: string,
    params: JsonRecord | undefined,
    timeoutMs: number,
  ): Promise<T> {
    if (this.closed) {
      throw new CodexProcessError("codex app-server connection is closed.");
    }
    const id = this.nextId++;
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CodexTimeoutError(
            `codex app-server did not answer "${method}" within ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
    });
    try {
      await this.write(`${message}\n`);
    } catch (error) {
      this.settle(id, error);
    }
    return result;
  }

  notify(method: string, params?: JsonRecord): void {
    if (this.closed) return;
    const message = JSON.stringify({ jsonrpc: "2.0", method, params });
    void this.write(`${message}\n`).catch(() => {
      // A broken pipe means the child is gone; the exit path reports it.
    });
  }

  exitCode(): number | undefined {
    return this.code;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new CodexProcessError("codex app-server connection closed."));
    try {
      await this.writer?.close();
    } catch {
      // Process may already be gone.
    }
    try {
      this.child.kill();
    } catch {
      // Already exited.
    }
    await Promise.allSettled([this.stdoutTask, this.stderrTask]);
    try {
      await this.child.exited;
    } catch {
      // Exit status is observed through exitCode() when it matters.
    }
  }

  private async write(text: string): Promise<void> {
    if (!this.writer) {
      throw new CodexProcessError(
        "codex app-server stdin is unavailable; cannot send JSON-RPC.",
      );
    }
    await this.writer.write(new TextEncoder().encode(text));
  }

  private settle(id: number, error: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.reject(error);
  }

  private failAll(error: unknown): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private async pump(): Promise<void> {
    const stream = this.child.stdout;
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const splitter = new JsonLineSplitter();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const record of splitter.push(
          decoder.decode(value, { stream: true }),
        )) {
          this.dispatch(record);
        }
      }
      for (const record of splitter.flush()) this.dispatch(record);
    } catch {
      // A read error is reported through process exit.
    }
  }

  private async drainStderr(): Promise<void> {
    // Stderr is drained so the child never blocks on a full pipe; its content
    // is intentionally discarded rather than logged or retained.
    try {
      await readStream(this.child.stderr);
    } catch {
      // Ignore.
    }
  }

  private dispatch(record: JsonRecord): void {
    const id = typeof record.id === "number" ? record.id : undefined;
    if (id !== undefined && ("result" in record || "error" in record)) {
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      if ("error" in record && record.error !== undefined) {
        const error = record.error;
        const message = isRecord(error)
          ? (asString(error.message) ?? "JSON-RPC error")
          : "JSON-RPC error";
        entry.reject(new CodexProcessError(message));
      } else {
        entry.resolve(record.result);
      }
      return;
    }
    // Server notifications and server-initiated requests are ignored. This
    // adapter only consumes request/response pairs for read-only inventory.
  }
}

/**
 * Perform the documented handshake: `initialize`, then the `initialized`
 * notification.
 */
export async function initializeRpc(
  rpc: JsonRpcClient,
  clientInfo: { name: string; title: string; version: string },
  timeoutMs: number,
): Promise<void> {
  await rpc.request("initialize", { clientInfo, capabilities: {} }, timeoutMs);
  rpc.notify("initialized");
}
