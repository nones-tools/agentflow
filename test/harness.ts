import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const TEST_DIR = import.meta.dir;
export const REPO_ROOT = path.resolve(TEST_DIR, "..");
export const FIXTURES_DIR = path.join(TEST_DIR, "fixtures");
export const FAKE_CLI_PATH = path.join(FIXTURES_DIR, "fake-cli.ts");
export const TEST_SERVER_PATH = path.join(FIXTURES_DIR, "test-server.ts");
export const DEFAULT_TIMEOUT_MS = 20_000;

export type ProcessResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  command: string[];
};

export type CliConfiguration = {
  raw: string | null;
  resolved: string | null;
  exists: boolean;
};

/** Resolve AGENTFLOW_CLI without assuming the product is built yet. */
export function cliConfiguration(): CliConfiguration {
  const raw = Bun.env.AGENTFLOW_CLI?.trim() || null;
  if (!raw) {
    return { raw: null, resolved: null, exists: false };
  }
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw);
  return { raw, resolved, exists: existsSync(resolved) };
}

export function configuredCliPath(): string | null {
  const configuration = cliConfiguration();
  return configuration.exists ? configuration.resolved : null;
}

export function makeStateDir(prefix = "agentflow-test-"): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Unix sockets are limited to ~100 bytes by the product. os.tmpdir() on macOS
 * can already be most of that budget, so keep only the socket in /tmp while
 * ordinary state/work directories stay in the platform temp directory.
 */
export function makeSocketPath(): string {
  return path.join(
    "/tmp",
    `agentflow-${crypto.randomUUID().slice(0, 12)}.sock`,
  );
}

export async function removeStateDir(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true });
}

/** A .ts/.js entrypoint is run through this Bun process; a built binary is run directly. */
export function cliArgv(cliPath: string, args: string[]): string[] {
  return /\.(?:[cm]?[jt]sx?)$/.test(cliPath)
    ? [process.execPath, cliPath, ...args]
    : [cliPath, ...args];
}

export async function runProcess(
  argv: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  } = {},
): Promise<ProcessResult> {
  const command = [...argv];
  const proc = Bun.spawn(command, {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...Bun.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // The process may already have exited.
      }
      reject(
        new Error(
          `command timed out after ${timeoutMs}ms: ${command.join(" ")}`,
        ),
      );
    }, timeoutMs);
  });

  try {
    const output = await Promise.race([
      Promise.all([
        Bun.readableStreamToText(proc.stdout),
        Bun.readableStreamToText(proc.stderr),
        proc.exited,
      ]),
      timeout,
    ]);
    const [stdout, stderr, exitCode] = output as [string, string, number];
    return { exitCode, stdout, stderr, command };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Isolate HOME/XDG state as well as the documented state dir so an optional
 * real-CLI test cannot read or write the operator's global configuration.
 */
export async function isolatedEnv(
  stateDir: string,
  extra: Record<string, string | undefined> = {},
): Promise<Record<string, string | undefined>> {
  const home = path.join(stateDir, "home");
  const work = path.join(stateDir, "work");
  const xdgState = path.join(stateDir, "xdg-state");
  const xdgConfig = path.join(stateDir, "xdg-config");
  const xdgCache = path.join(stateDir, "xdg-cache");

  await Promise.all(
    [home, work, xdgState, xdgConfig, xdgCache].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );

  return {
    ...extra,
    AGENTFLOW_STATE_DIR: stateDir,
    AGENTFLOW_HOME: stateDir,
    AGENTFLOW_TEST_STATE_DIR: stateDir,
    XDG_STATE_HOME: xdgState,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    HOME: home,
    NO_COLOR: "1",
  };
}

export async function runFakeCli(
  args: string[],
  options: { stateDir: string; cwd?: string; timeoutMs?: number },
): Promise<ProcessResult> {
  const env = await isolatedEnv(options.stateDir);
  return runProcess(cliArgv(FAKE_CLI_PATH, args), {
    cwd: options.cwd ?? path.join(options.stateDir, "work"),
    env,
    timeoutMs: options.timeoutMs,
  });
}

export async function runConfiguredCli(
  args: string[],
  options: {
    stateDir: string;
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
  },
): Promise<ProcessResult> {
  const cliPath = configuredCliPath();
  if (!cliPath) {
    throw new Error(
      "AGENTFLOW_CLI is not set to an existing file. Point it at the built CLI " +
        "(for example AGENTFLOW_CLI=$PWD/apps/cli/src/main.ts) before running the real-CLI suite.",
    );
  }
  const env = await isolatedEnv(options.stateDir, options.env);
  return runProcess(cliArgv(cliPath, args), {
    cwd: options.cwd ?? path.join(options.stateDir, "work"),
    env,
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Optional contract import. A missing package yields null instead of exploding
 * while the product packages are still being written by their owners.
 */
let coreImport: Promise<unknown | null> | undefined;

export function loadCore(): Promise<unknown | null> {
  if (!coreImport) {
    coreImport = import("@nones/agentflow-core").catch((error) => {
      if (Bun.env.AGENTFLOW_CORE === "1") {
        console.warn(
          `[agentflow harness] @nones/agentflow-core is not importable yet: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return null;
    });
  }
  return coreImport;
}

/** Parse either a single JSON document, JSONL, or balanced JSON objects. */
export function parseStdoutJson(stdout: string): unknown {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) {
    throw new Error("expected JSON on stdout, got an empty stream");
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to line/balanced-object parsing.
  }

  const objects = findJsonObjects(trimmed);
  if (objects.length > 0) {
    return objects[objects.length - 1];
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Keep looking for a parseable line.
    }
  }

  throw new Error(`stdout did not contain JSON: ${truncate(trimmed, 400)}`);
}

/** Find top-level balanced JSON objects in noisy stdout (string-aware). */
export function findJsonObjects(text: string): unknown[] {
  const source = String(text ?? "");
  const found: unknown[] = [];

  for (let start = 0; start < source.length; start += 1) {
    if (source[start] !== "{") {
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < source.length; index += 1) {
      const character = source[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === '"') {
          inString = false;
        }
        continue;
      }
      if (character === '"') {
        inString = true;
      } else if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            found.push(JSON.parse(source.slice(start, index + 1)));
          } catch {
            // Not a complete JSON object; keep scanning.
          }
          start = index;
          break;
        }
      }
    }
  }

  return found;
}

export function findRunId(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.runId === "string" && record.runId.length > 0) {
    return record.runId;
  }
  if (
    typeof record.id === "string" &&
    (/^run[-_]/i.test(record.id) ||
      record.waves !== undefined ||
      record.strategy !== undefined ||
      record.status !== undefined)
  ) {
    return record.id;
  }
  for (const child of Object.values(record)) {
    const found = findRunId(child);
    if (found) {
      return found;
    }
  }
  return undefined;
}

export function eventsFromStdout(stdout: string): unknown[] {
  const events: unknown[] = [];
  for (const object of findJsonObjects(stdout)) {
    collectEvents(object, events);
  }
  const seen = new Set<string>();
  return events.filter((event) => {
    const record = event as Record<string, unknown>;
    const key = `${record.seq}:${record.type}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function collectEvents(value: unknown, output: unknown[]): void {
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectEvents(item, output);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  if (Array.isArray(record.events)) {
    for (const event of record.events) {
      if (
        event !== null &&
        typeof event === "object" &&
        typeof (event as Record<string, unknown>).seq === "number"
      ) {
        output.push(event);
      }
    }
  }
  if (typeof record.type === "string" && typeof record.seq === "number") {
    output.push(record);
  }
  for (const [key, child] of Object.entries(record)) {
    if (key !== "events") {
      collectEvents(child, output);
    }
  }
}

export function eventsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (value !== null && typeof value === "object") {
    const events = (value as Record<string, unknown>).events;
    if (Array.isArray(events)) {
      return events;
    }
  }
  return [];
}

export function isTerminalStatus(value: unknown): boolean {
  const status =
    typeof value === "string"
      ? value
      : value !== null && typeof value === "object"
        ? ((value as Record<string, unknown>).status ??
          (
            (value as Record<string, unknown>).run as
              Record<string, unknown> | undefined
          )?.status)
        : undefined;
  return (
    status === "completed" ||
    status === "succeeded" ||
    status === "failed" ||
    status === "paused" ||
    status === "cancelled"
  );
}

export async function waitFor<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() <= deadline) {
    try {
      const value = await check();
      if (value !== undefined && value !== false) {
        return value as T;
      }
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(intervalMs);
  }

  throw new Error(
    `${options.label ?? "condition"} was not met within ${timeoutMs}ms${
      lastError
        ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}`
        : ""
    }`,
  );
}

export function truncate(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, length)}…`;
}
