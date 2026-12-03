import { resolve } from "node:path";
import type {
  PlanHandler,
  PlanHandlerContext,
  PlanHandlerOutput,
} from "@nones/agentflow-core";
import {
  assertOnlyKeys,
  expectHandlerName,
  expectHandlerVersion,
  expectOptionalString,
  expectRecord,
  fail,
  isRecord,
} from "./internal";

/**
 * Maximum bytes retained from each of stdout and stderr. Bytes beyond the cap
 * are drained and discarded, and the matching `*Truncated` flag is set.
 */
const MAX_STREAM_BYTES = 16 * 1024;

/**
 * Core stores one handler result as at most 64 KiB of JSON. Keep a small
 * headroom so `stdout` and `stderr` always fit even after JSON escaping.
 */
const MAX_DATA_JSON_BYTES = 60 * 1024;

/** Maximum serialized upstream map written to stdin in `"upstream"` mode. */
const MAX_STDIN_BYTES = 64 * 1024;

/** Grace period before escalating a persistent child to SIGKILL. */
const SIGKILL_GRACE_MS = 1_000;

/**
 * Minimal platform environment inherited from the daemon. Provider tokens,
 * cloud credentials and other ambient secrets are never copied.
 */
const BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
] as const;

const HANDLER_OPTION_FIELDS = [
  "name",
  "argv",
  "version",
  "cwd",
  "timeoutMs",
  "env",
  "stdin",
] as const;

export interface CreateShellHandlerOptions {
  /** Trusted registry name selected by plan steps. */
  name: string;
  /** Exact executable and arguments. No shell parses or interpolates them. */
  argv: readonly string[];
  /** Monotonic handler revision. Defaults to `"1"`. */
  version?: string;
  /**
   * Trusted working directory. Defaults to the daemon's current directory at
   * creation. Plan-provided `cwd` values never change this directory.
   */
  cwd?: string;
  /** Kill the child and report a failed result after this many milliseconds. */
  timeoutMs?: number;
  /** Explicit trusted environment overrides, applied after the allowlist. */
  env?: Record<string, string>;
  /**
   * `"ignore"` (default) leaves stdin closed. `"upstream"` writes bounded JSON
   * of `PlanHandlerContext.upstream` to stdin before the child runs.
   */
  stdin?: "ignore" | "upstream";
}

/** Result data available to later steps through the engine's upstream map. */
export interface ShellHandlerData {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

interface StreamCapture {
  text: string;
  truncated: boolean;
}

interface ByteSink {
  write(data: Uint8Array): number | Promise<number>;
  end(): void | Promise<void>;
  flush?(): void | Promise<void>;
}

interface ShellChild {
  readonly stdin: ByteSink | undefined;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  kill(signal?: number | string): void;
}

type StdinOutcome =
  { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/**
 * Build a trusted `script` handler that runs one fixed argv vector.
 *
 * The handler never invokes a shell, never reads executable input from the
 * plan and never changes its working directory from plan data. It inherits only
 * a small platform environment allowlist, merges explicit trusted overrides,
 * bounds both output streams and terminates the child on timeout or run
 * cancellation.
 */
export function createShellHandler(
  options: CreateShellHandlerOptions,
): PlanHandler {
  const parsed = parseOptions(options);

  return {
    name: parsed.name,
    version: parsed.version,
    kind: "script",
    run: async (context) => runShell(parsed, context),
  };
}

interface ParsedOptions {
  name: string;
  argv: string[];
  version: string;
  cwd: string;
  timeoutMs: number | undefined;
  env: Record<string, string>;
  stdin: "ignore" | "upstream";
}

function parseOptions(options: CreateShellHandlerOptions): ParsedOptions {
  const path = "shell handler";
  const record = expectRecord(options, path);
  assertOnlyKeys(record, HANDLER_OPTION_FIELDS, path);

  const name = expectHandlerName(record.name, `${path}.name`);
  const argv = expectArgv(record.argv, `${path}.argv`);
  const version =
    record.version === undefined
      ? "1"
      : expectHandlerVersion(record.version, `${path}.version`);

  const cwd =
    record.cwd === undefined
      ? resolve(process.cwd())
      : resolve(expectOptionalString(record.cwd, `${path}.cwd`) as string);

  let timeoutMs: number | undefined;
  if (record.timeoutMs !== undefined) {
    if (
      typeof record.timeoutMs !== "number" ||
      !Number.isSafeInteger(record.timeoutMs) ||
      record.timeoutMs <= 0
    ) {
      fail(`${path}.timeoutMs`, "must be a positive safe integer");
    }
    timeoutMs = record.timeoutMs;
  }

  const stdin = record.stdin === undefined ? "ignore" : record.stdin;
  if (stdin !== "ignore" && stdin !== "upstream") {
    fail(`${path}.stdin`, 'must be "ignore" or "upstream"');
  }

  const env = buildEnvironment(record.env, `${path}.env`);

  return { name, argv, version, cwd, timeoutMs, env, stdin };
}

function expectArgv(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    fail(path, "must be an array of strings, not a raw command string");
  }
  if (value.length === 0) {
    fail(path, "must contain an executable");
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string") {
      fail(`${path}[${index}]`, "must be a string");
    }
    if (entry.includes("\u0000")) {
      fail(`${path}[${index}]`, "must not contain NUL characters");
    }
    if (index === 0 && entry.trim().length === 0) {
      fail(`${path}[0]`, "must name an executable");
    }
    return entry;
  });
}

function buildEnvironment(
  value: unknown,
  path: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of BASE_ENV_KEYS) {
    const inherited = Bun.env[key];
    if (inherited !== undefined) {
      env[key] = inherited;
    }
  }

  if (value === undefined) {
    return env;
  }
  if (!isRecord(value)) {
    fail(path, "must be a plain object of string values");
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key.length === 0 || key.includes("=") || key.includes("\u0000")) {
      fail(`${path}.${key}`, "must be a valid environment variable name");
    }
    if (typeof entry !== "string") {
      fail(`${path}.${key}`, "must be a string");
    }
    if (entry.includes("\u0000")) {
      fail(`${path}.${key}`, "must not contain NUL characters");
    }
    env[key] = entry;
  }
  return env;
}

async function runShell(
  options: ParsedOptions,
  context: PlanHandlerContext,
): Promise<PlanHandlerOutput> {
  const startedAt = Date.now();
  const { signal } = context;

  if (signal?.aborted) {
    throw new Error("shell command cancelled");
  }

  let stdinBytes: Uint8Array | undefined;
  if (options.stdin === "upstream") {
    let serialized: Uint8Array;
    try {
      serialized = serializeUpstream(context.upstream);
    } catch (error) {
      return failed(
        `could not serialize upstream data: ${diagnostic(error)}`,
        emptyData(startedAt),
      );
    }
    if (serialized.byteLength > MAX_STDIN_BYTES) {
      return failed(
        `upstream JSON is ${serialized.byteLength} bytes; the stdin limit is ${MAX_STDIN_BYTES} bytes`,
        emptyData(startedAt),
      );
    }
    stdinBytes = serialized;
  }

  let child: ShellChild;
  try {
    child = Bun.spawn({
      cmd: [...options.argv],
      cwd: options.cwd,
      env: options.env,
      stdin: stdinBytes === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as ShellChild;
  } catch (error) {
    return failed(
      `failed to start command: ${diagnostic(error)}`,
      emptyData(startedAt),
    );
  }

  return await supervise(child, {
    stdinBytes,
    timeoutMs: options.timeoutMs,
    signal,
    startedAt,
  });
}

async function supervise(
  child: ShellChild,
  options: {
    stdinBytes: Uint8Array | undefined;
    timeoutMs: number | undefined;
    signal: AbortSignal | undefined;
    startedAt: number;
  },
): Promise<PlanHandlerOutput> {
  const stdoutReader = child.stdout.getReader();
  const stderrReader = child.stderr.getReader();

  let timedOut = false;
  let cancelled = false;
  let terminating = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;

  const closePipes = (): void => {
    void stdoutReader.cancel().catch(() => undefined);
    void stderrReader.cancel().catch(() => undefined);
    try {
      const ended = child.stdin?.end();
      if (ended !== undefined) {
        void Promise.resolve(ended).catch(() => undefined);
      }
    } catch {
      // The pipe may already be closed by the child exiting.
    }
  };

  const terminate = (): void => {
    if (terminating) {
      return;
    }
    terminating = true;
    // The direct child may already have exited while a grandchild still holds
    // inherited stdout/stderr pipes. Cleanup must still close those pipes.
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
      escalation = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
      }, SIGKILL_GRACE_MS);
      escalation.unref?.();
    }
    closePipes();
  };

  const onAbort = (): void => {
    cancelled = true;
    terminate();
  };

  if (options.signal !== undefined) {
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) {
      onAbort();
    }
  }

  if (options.timeoutMs !== undefined) {
    timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
  }

  const stdinPromise: Promise<StdinOutcome> =
    options.stdinBytes === undefined
      ? Promise.resolve({ ok: true as const })
      : writeStdin(child.stdin, options.stdinBytes).then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );

  let stdout: StreamCapture;
  let stderr: StreamCapture;
  let exitCode: number;
  let stdinOutcome: StdinOutcome;

  try {
    [stdout, stderr, exitCode, stdinOutcome] = await Promise.all([
      readStream(stdoutReader),
      readStream(stderrReader),
      child.exited,
      stdinPromise,
    ]);
  } catch (error) {
    terminate();
    await child.exited.catch(() => undefined);
    throw error;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (escalation !== undefined) clearTimeout(escalation);
    options.signal?.removeEventListener("abort", onAbort);
  }

  if (cancelled || options.signal?.aborted === true) {
    throw new Error("shell command cancelled");
  }

  const durationMs = Date.now() - options.startedAt;
  const data: ShellHandlerData = {
    stdout: stdout.text,
    stderr: stderr.text,
    exitCode,
    signal: child.signalCode,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    timedOut,
    durationMs,
  };
  fitResultData(data);

  if (timedOut) {
    return failed(`command timed out after ${options.timeoutMs ?? 0}ms`, data);
  }
  if (child.signalCode !== null) {
    return failed(`command terminated by signal ${child.signalCode}`, data);
  }
  if (exitCode !== 0) {
    return failed(`command exited with code ${exitCode}`, data);
  }
  if (!stdinOutcome.ok) {
    return failed(
      `failed to write upstream data to command stdin: ${diagnostic(stdinOutcome.error)}`,
      data,
    );
  }
  return { status: "succeeded", data };
}

async function readStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<StreamCapture> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let kept = 0;
  let truncated = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;

      total += value.byteLength;
      if (kept < MAX_STREAM_BYTES) {
        const remaining = MAX_STREAM_BYTES - kept;
        const part =
          value.byteLength <= remaining ? value : value.subarray(0, remaining);
        chunks.push(part);
        kept += part.byteLength;
      }
      if (total > MAX_STREAM_BYTES) {
        truncated = true;
      }
    }
  } catch {
    // A cancelled pipe is expected after timeout or run cancellation.
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released or cancelled.
    }
  }

  return { text: decodeChunks(chunks, kept), truncated };
}

function decodeChunks(chunks: readonly Uint8Array[], length: number): string {
  const merged = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function writeStdin(
  stream: ByteSink | undefined,
  bytes: Uint8Array,
): Promise<void> {
  if (
    stream === undefined ||
    typeof stream.write !== "function" ||
    typeof stream.end !== "function"
  ) {
    throw new Error("upstream stdin was not captured with a pipe");
  }

  let failure: unknown;
  try {
    await stream.write(bytes);
    await stream.flush?.();
  } catch (error) {
    failure = error;
  }
  try {
    await stream.end();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) {
    throw failure;
  }
}

function serializeUpstream(upstream: ReadonlyMap<string, unknown>): Uint8Array {
  const record: Record<string, unknown> = {};
  for (const [key, value] of upstream) {
    record[key] = value;
  }
  return new TextEncoder().encode(`${JSON.stringify(record)}\n`);
}

/**
 * Keep the persisted result within core's 64 KiB data budget. Stream caps make
 * this rare, but JSON escaping can still expand control characters. The
 * truncation flags remain the evidence of any additional reduction.
 */
function fitResultData(data: ShellHandlerData): void {
  if (JSON.stringify(data).length <= MAX_DATA_JSON_BYTES) {
    return;
  }
  fitField(data, "stdout");
  fitField(data, "stderr");
  if (JSON.stringify(data).length > MAX_DATA_JSON_BYTES) {
    data.stdout = "";
    data.stderr = "";
    data.stdoutTruncated = true;
    data.stderrTruncated = true;
  }
}

function fitField(data: ShellHandlerData, field: "stdout" | "stderr"): void {
  const original = data[field];
  let low = 0;
  let high = original.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...data, [field]: original.slice(0, middle) };
    if (JSON.stringify(candidate).length <= MAX_DATA_JSON_BYTES) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  if (low < original.length) {
    data[field] = original.slice(0, low);
    if (field === "stdout") {
      data.stdoutTruncated = true;
    } else {
      data.stderrTruncated = true;
    }
  }
}

function emptyData(startedAt: number): ShellHandlerData {
  return {
    stdout: "",
    stderr: "",
    exitCode: null,
    signal: null,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    durationMs: Date.now() - startedAt,
  };
}

function failed(reason: string, data: ShellHandlerData): PlanHandlerOutput {
  return { status: "failed", reason, data };
}

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
