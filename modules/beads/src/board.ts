import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/**
 * Narrow Beads board integration.
 *
 * The board never opens or owns the Beads SQLite/Dolt database. It only runs
 * fixed `bd` argv vectors through an injected executor. The default executor
 * uses Bun.spawn directly (never a shell), adds `--sandbox`, pins BEADS_DIR to
 * the selected repository's real `.beads` directory, forces file-only Git
 * protocols, requests JSON, and bounds captured output and piped input.
 *
 * Beads -> run/agent associations are caller-owned. Use the serializable
 * assignment helpers at the bottom of this file and persist the result in the
 * caller's own state directory.
 *
 * Failure ordering is intentional:
 *   validate inputs -> confirm the repository workspace -> read/verify the
 *   issue -> run the mutation -> refresh the issue.
 * A mutation is never attempted until validation, workspace, and dependency
 * checks pass. If bd exits 0 but its JSON cannot be decoded, a protocol error is
 * still raised even though bd may already have committed the change; callers
 * should re-read before retrying a close or unblock.
 */

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_MAX_STDIN_BYTES = 64 * 1024;

export interface BoardCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface BoardExecOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly maxOutputBytes: number;
  /** Present only when the command needs piped stdin (currently `bd batch`). */
  readonly stdin?: string;
}

/**
 * Runs one already-tokenized command. Implementations must not invoke a shell.
 * Tests inject a fake; production defaults to `bunBoardExecutor`.
 */
export type BoardExecutor = (
  argv: readonly string[],
  options: BoardExecOptions,
) => Promise<BoardCommandResult>;

export type BoardStatus =
  "open" | "in_progress" | "blocked" | "closed" | "deferred";

/** Status values accepted by `board.status()`; closing has its own evidence path. */
export type BoardUpdateStatus = Exclude<BoardStatus, "closed">;

export interface BoardDependency {
  readonly id: string;
  readonly dependency_type?: string;
  readonly type?: string;
  readonly status?: string;
  readonly [key: string]: unknown;
}

export interface BoardIssue {
  readonly id: string;
  readonly title?: string;
  readonly status?: BoardStatus | string;
  readonly priority?: number;
  readonly issue_type?: string;
  readonly assignee?: string;
  readonly description?: string;
  readonly dependencies?: readonly (string | BoardDependency)[];
  readonly blocked_by?: readonly (string | BoardDependency)[];
  readonly blockedBy?: readonly (string | BoardDependency)[];
  readonly blockers?: readonly (string | BoardDependency)[];
  readonly [key: string]: unknown;
}

export interface BoardWorkspace {
  /** Absolute selected repository root. */
  readonly cwd: string;
  /** Absolute `<cwd>/.beads` directory. */
  readonly beadsDir: string;
  /** Location reported by `bd where --json`, resolved to an absolute path. */
  readonly location: string;
}

export interface BoardCloseOptions {
  /** Required operator-visible reason recorded by Beads. */
  readonly reason: string;
  /** Optional verification detail appended to the reason. */
  readonly evidence?: string;
}

export interface BoardUnblockOptions {
  /** Required reason for removing exactly one named dependency. */
  readonly reason: string;
}

export interface BoardOptions {
  /** Selected local repository. Must contain an existing `.beads` directory. */
  readonly cwd: string;
  readonly exec?: BoardExecutor;
  readonly maxOutputBytes?: number;
}

export interface Board {
  readonly cwd: string;
  /** Confirm and describe the actual Beads workspace used for this repository. */
  workspace(): Promise<BoardWorkspace>;
  /** Ready issues, in the order Beads returns them. */
  ready(): Promise<BoardIssue[]>;
  /** One issue by exact Beads ID. */
  show(id: string): Promise<BoardIssue>;
  /** Atomic claim using `bd update <id> --claim`; does not touch blockers. */
  claim(id: string): Promise<BoardIssue>;
  /** Update status without using the close path. Closed requires `close()`. */
  status(id: string, status: BoardUpdateStatus): Promise<BoardIssue>;
  /** Close with a required reason (and optional verification evidence). */
  close(id: string, options: BoardCloseOptions): Promise<BoardIssue>;
  /**
   * Remove exactly one named dependency. The dependency must be listed on the
   * issue by exact ID. Removal uses a transactional `bd batch` whose audit
   * message includes the reason and exact IDs, then returns a fresh issue read.
   */
  unblock(
    issueId: string,
    dependencyId: string,
    options: BoardUnblockOptions,
  ): Promise<BoardIssue>;
}

export interface BoardErrorDetails {
  readonly argv?: readonly string[];
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly cause?: unknown;
}

export class BoardError extends Error {
  readonly argv: readonly string[];
  readonly exitCode?: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Original thrown value, when the failure came from the injected executor. */
  readonly originalError?: unknown;

  constructor(message: string, details: BoardErrorDetails = {}) {
    super(message);
    this.name = new.target.name;
    this.argv = Object.freeze([...(details.argv ?? [])]);
    this.exitCode = details.exitCode;
    this.stdout = details.stdout ?? "";
    this.stderr = details.stderr ?? "";
    this.originalError = details.cause;
    if (details.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: details.cause,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
  }
}

export class BoardValidationError extends BoardError {}

export class BoardWorkspaceError extends BoardError {}

export class BoardCommandError extends BoardError {
  constructor(argv: readonly string[], result: BoardCommandResult) {
    const stderr = result.stderr.trim();
    super(
      `bd command failed with exit ${result.code}: ${formatCommand(argv)}${stderr ? `\n${stderr}` : ""}`,
      {
        argv,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }
}

export class BoardProtocolError extends BoardError {}

export class BoardExecutionError extends BoardError {}

export class BoardInputError extends BoardError {}

export class BoardOutputError extends BoardError {}

/**
 * Default executor. `argv` is passed as an array to Bun.spawn, so no shell
 * interpolation or globbing occurs. `bd` and `--sandbox` are prefixed here and
 * are not part of the injectable argv contract. The environment is an allowlist
 * plus BEADS_DIR pinned to the selected repository and file-only Git protocols.
 * BEADS_DB and other ambient Beads targeting variables are deliberately not
 * inherited.
 */
export async function bunBoardExecutor(
  argv: readonly string[],
  options: BoardExecOptions,
): Promise<BoardCommandResult> {
  const stdin = options.stdin;
  let stdinBytes: Uint8Array | undefined;
  if (stdin !== undefined) {
    if (typeof stdin !== "string") {
      throw new BoardInputError("stdin must be a string when provided", {
        argv,
      });
    }
    stdinBytes = new TextEncoder().encode(stdin);
    if (stdinBytes.byteLength > DEFAULT_MAX_STDIN_BYTES) {
      throw new BoardInputError(
        `bd stdin exceeded the ${DEFAULT_MAX_STDIN_BYTES}-byte limit`,
        { argv },
      );
    }
  }

  const child = Bun.spawn({
    // `bd` is the executable; `--sandbox` is Beads 1.2.2's local-only mode.
    cmd: ["bd", "--sandbox", ...argv],
    cwd: options.cwd,
    env: options.env,
    // Pipe stdin only when a caller explicitly supplies it (batch), then close.
    stdin: stdinBytes === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const kill = () => {
    try {
      child.kill();
    } catch {
      // The process may already have exited; the original error is preserved.
    }
  };

  try {
    const input: Promise<StdinOutcome> =
      stdinBytes === undefined
        ? Promise.resolve({ ok: true as const })
        : writeStdin(child.stdin, stdinBytes, argv).then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          );

    const [stdout, stderr, code, stdinOutcome] = await Promise.all([
      readBounded(child.stdout, options.maxOutputBytes, "stdout", argv, kill),
      readBounded(child.stderr, options.maxOutputBytes, "stderr", argv, kill),
      child.exited,
      input,
    ]);

    // Prefer the command's own error when stdio failed because bd exited.
    if (!stdinOutcome.ok && code === 0) {
      throw new BoardExecutionError(
        `Failed to write stdin for ${formatCommand(argv)}`,
        {
          argv,
          cause: stdinOutcome.error,
        },
      );
    }
    return { code, stdout, stderr };
  } catch (error) {
    kill();
    if (error instanceof BoardError) throw error;
    throw new BoardExecutionError(`Failed to execute ${formatCommand(argv)}`, {
      argv,
      cause: error,
    });
  }
}

type StdinOutcome =
  { readonly ok: true } | { readonly ok: false; readonly error: unknown };

interface ByteSink {
  write(data: Uint8Array): number | Promise<number>;
  end(): void | Promise<void>;
}

async function writeStdin(
  stream: unknown,
  bytes: Uint8Array,
  argv: readonly string[],
): Promise<void> {
  const sink = stream as ByteSink | undefined;
  if (
    !sink ||
    typeof sink.write !== "function" ||
    typeof sink.end !== "function"
  ) {
    throw new BoardExecutionError("bd stdin was not captured with a pipe", {
      argv,
    });
  }

  let failure: unknown;
  try {
    await sink.write(bytes);
  } catch (error) {
    failure = error;
  }
  try {
    await sink.end();
  } catch (error) {
    if (failure === undefined) failure = error;
  }
  if (failure !== undefined) throw failure;
}

interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}

interface ByteStream {
  getReader(): ByteReader;
}

async function readBounded(
  stream: unknown,
  limit: number,
  label: string,
  argv: readonly string[],
  kill: () => void,
): Promise<string> {
  const readable = stream as ByteStream | undefined;
  if (!readable || typeof readable.getReader !== "function") {
    throw new BoardExecutionError(`bd ${label} was not captured with a pipe`, {
      argv,
    });
  }

  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        kill();
        if (reader.cancel) await reader.cancel().catch(() => undefined);
        throw new BoardOutputError(
          `bd ${label} exceeded the ${limit}-byte limit; command was terminated`,
          { argv },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Create a board bound to one repository. All commands use this `cwd`; there is
 * no implicit `bd init` and no fallback to a home/global Beads workspace.
 */
export function createBoard(options: BoardOptions): Board {
  const cwd = resolve(requireNonEmpty(options?.cwd, "cwd"));
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new BoardValidationError(
      "maxOutputBytes must be a positive safe integer",
    );
  }

  const beadsDir = join(cwd, ".beads");
  const env = sandboxEnvironment(beadsDir);
  const executor = options.exec ?? bunBoardExecutor;

  const run = async (
    argv: readonly string[],
    purpose: string,
    stdin?: string,
  ): Promise<BoardCommandResult> => {
    let result: BoardCommandResult;
    try {
      result = await executor(argv, {
        cwd,
        env,
        maxOutputBytes,
        ...(stdin === undefined ? {} : { stdin }),
      });
    } catch (error) {
      if (error instanceof BoardError) throw error;
      throw new BoardExecutionError(
        `Failed to execute ${formatCommand(argv)} while trying to ${purpose}`,
        { argv, cause: error },
      );
    }
    if (result.code !== 0) throw new BoardCommandError(argv, result);
    return result;
  };

  const fetchIssue = async (id: string): Promise<BoardIssue> => {
    const result = await run(["show", id, "--json"], `show issue ${id}`);
    return parseIssueResult(result, ["show", id, "--json"]);
  };

  const probeWorkspace = async (): Promise<BoardWorkspace> => {
    const expectedBeadsDir = assertRepositoryWorkspace(cwd, beadsDir);
    const argv = ["where", "--json"] as const;
    const result = await run(argv, "confirm the repository Beads workspace");
    const location = workspaceLocation(result, argv);
    const absolute = isAbsolute(location)
      ? resolve(location)
      : resolve(cwd, location);
    const actual = canonicalizePath(absolute);
    assertInsideWorkspace(actual, expectedBeadsDir, location);
    return { cwd, beadsDir, location: actual };
  };

  return {
    cwd,

    workspace: probeWorkspace,

    async ready(): Promise<BoardIssue[]> {
      await probeWorkspace();
      const argv = ["ready", "--json"] as const;
      const result = await run(argv, "list ready issues");
      return parseIssueListResult(result, argv);
    },

    async show(id: string): Promise<BoardIssue> {
      const issueId = requireToken(id, "issue id");
      await probeWorkspace();
      return fetchIssue(issueId);
    },

    async claim(id: string): Promise<BoardIssue> {
      const issueId = requireToken(id, "issue id");
      await probeWorkspace();
      const argv = ["update", issueId, "--claim", "--json"] as const;
      const result = await run(argv, `claim issue ${issueId}`);
      return parseIssueResult(result, argv);
    },

    async status(id: string, status: BoardUpdateStatus): Promise<BoardIssue> {
      const issueId = requireToken(id, "issue id");
      const nextStatus = requireUpdateStatus(status);
      await probeWorkspace();
      const argv = [
        "update",
        issueId,
        "--status",
        nextStatus,
        "--json",
      ] as const;
      const result = await run(argv, `set issue ${issueId} to ${nextStatus}`);
      return parseIssueResult(result, argv);
    },

    async close(
      id: string,
      closeOptions: BoardCloseOptions,
    ): Promise<BoardIssue> {
      const issueId = requireToken(id, "issue id");
      const reason = closeReason(closeOptions);
      await probeWorkspace();
      const argv = ["close", issueId, "--reason", reason, "--json"] as const;
      const result = await run(argv, `close issue ${issueId}`);
      return parseIssueResult(result, argv);
    },

    async unblock(
      issueIdInput: string,
      dependencyIdInput: string,
      unblockOptions: BoardUnblockOptions,
    ): Promise<BoardIssue> {
      const issueId = requireToken(issueIdInput, "issue id");
      const dependencyId = requireToken(dependencyIdInput, "dependency id");
      if (issueId === dependencyId) {
        throw new BoardValidationError("An issue cannot be its own dependency");
      }
      const reason = requireReason(unblockOptions?.reason, "unblock reason");

      // Confirmation and dependency verification happen before the mutation.
      await probeWorkspace();
      const issue = await fetchIssue(issueId);
      const dependencies = dependencyIds(issue);
      if (dependencies === undefined) {
        throw new BoardValidationError(
          `bd show ${issueId} did not expose dependency data; refusing to remove ${dependencyId}`,
        );
      }
      if (!dependencies.has(dependencyId)) {
        throw new BoardValidationError(
          `Dependency ${dependencyId} is not listed on ${issueId}; refusing to mutate`,
        );
      }

      // Beads 1.2.2 does not support `bd dep remove --reason`. Use a
      // transactional batch with an audit message, then read the fresh issue.
      // Everything before this point is read-only verification.
      const auditMessage = `remove dependency ${dependencyId} from ${issueId}; reason: ${reason}`;
      const batchStdin = `dep remove ${issueId} ${dependencyId}\n`;
      const argv = ["batch", "--message", auditMessage, "--json"] as const;
      const result = await run(
        argv,
        `remove dependency ${dependencyId} from ${issueId}`,
        batchStdin,
      );
      parseJsonResult(result, argv);

      const refreshed = await fetchIssue(issueId);
      const remaining = dependencyIds(refreshed);
      if (remaining?.has(dependencyId)) {
        throw new BoardProtocolError(
          `bd batch succeeded but dependency ${dependencyId} is still listed on ${issueId}`,
          {
            argv,
            exitCode: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
          },
        );
      }
      return refreshed;
    },
  };
}

/** Absolute `.beads` path expected for this repository. */
export function beadsDirectoryFor(cwd: string): string {
  return join(resolve(requireNonEmpty(cwd, "cwd")), ".beads");
}

/**
 * Beads -> run/agent association. This module deliberately does not persist it;
 * the caller owns the state store (for example, a core run record).
 */
export interface BoardAssignmentLink {
  readonly issueId: string;
  readonly runId: string;
  readonly agentId: string;
}

/** Validate and freeze a serializable association for caller-side persistence. */
export function createAssignmentLink(
  input: BoardAssignmentLink,
): BoardAssignmentLink {
  if (!input || typeof input !== "object") {
    throw new BoardValidationError("Assignment link must be an object");
  }
  return Object.freeze({
    issueId: requireToken(input.issueId, "issueId"),
    runId: requireToken(input.runId, "runId"),
    agentId: requireToken(input.agentId, "agentId"),
  });
}

/** Serialize a validated association. Safe to store as a JSON string. */
export function serializeAssignmentLink(link: BoardAssignmentLink): string {
  return JSON.stringify(createAssignmentLink(link));
}

/** Parse a stored association (JSON string or already-decoded object). */
export function parseAssignmentLink(
  value: string | unknown,
): BoardAssignmentLink {
  let decoded: unknown = value;
  if (typeof value === "string") {
    try {
      decoded = JSON.parse(value);
    } catch (error) {
      throw new BoardValidationError("Assignment link is not valid JSON", {
        cause: error,
      });
    }
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new BoardValidationError("Assignment link must decode to an object");
  }
  return createAssignmentLink(decoded as BoardAssignmentLink);
}

function sandboxEnvironment(beadsDir: string): Record<string, string> {
  const allowlist = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
  ];
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const value = Bun.env[key];
    if (value !== undefined) env[key] = value;
  }
  // Pin discovery to the selected repository and never inherit BEADS_DB or a
  // global BEADS_DIR from the parent process. Keep Git protocols local-only.
  env.BEADS_DIR = beadsDir;
  env.GIT_ALLOW_PROTOCOL = "file";
  return env;
}

function assertRepositoryWorkspace(cwd: string, beadsDir: string): string {
  let linkStats: ReturnType<typeof lstatSync>;
  try {
    linkStats = lstatSync(beadsDir);
  } catch {
    throw new BoardWorkspaceError(
      `No .beads directory at ${beadsDir}; refusing implicit initialization or a home/global Beads fallback`,
    );
  }
  if (linkStats.isSymbolicLink()) {
    throw new BoardWorkspaceError(
      `Refusing symlinked .beads at ${beadsDir}; use the real repository workspace instead`,
    );
  }
  if (!linkStats.isDirectory()) {
    throw new BoardWorkspaceError(`${beadsDir} exists but is not a directory`);
  }

  // Resolve parent symlinks (for example /var -> /private/var on macOS) while
  // requiring the workspace itself to remain the real <cwd>/.beads directory.
  const actual = canonicalizePath(beadsDir);
  const expected = join(canonicalizePath(cwd), ".beads");
  if (actual !== expected) {
    throw new BoardWorkspaceError(
      `Refusing .beads at ${beadsDir} because it resolves to ${actual}, not ${expected}`,
    );
  }
  return actual;
}

function assertInsideWorkspace(
  actual: string,
  expected: string,
  reported: string,
): void {
  const homeBeads = canonicalizePath(join(resolve(homedir()), ".beads"));
  const insideExpected =
    actual === expected || actual.startsWith(expected + sep);
  if (!insideExpected) {
    const where =
      actual === homeBeads
        ? "the home Beads workspace"
        : "a global/other Beads workspace";
    throw new BoardWorkspaceError(
      `bd resolved ${reported} (${actual}), which is ${where}; expected ${expected}`,
    );
  }
}

function workspaceLocation(
  result: BoardCommandResult,
  argv: readonly string[],
): string {
  const data = parseJsonResult(result, argv);
  const location = findWorkspaceLocation(data, 0);

  if (!location || location.trim() === "") {
    throw new BoardWorkspaceError(
      `bd where --json did not report a workspace location; refusing to run against an unknown Beads workspace`,
      { argv, stdout: result.stdout, stderr: result.stderr },
    );
  }
  return normalizePathText(location);
}

function findWorkspaceLocation(
  value: unknown,
  depth: number,
): string | undefined {
  if (depth > 3 || value === undefined || value === null) return undefined;

  const direct = pathField(value, [
    "beads_dir",
    "beadsDir",
    "workspace",
    "root",
    "database_path",
    "databasePath",
    "db_path",
    "dbPath",
    "database",
    "db",
    "path",
    "location",
  ]);
  if (direct) return direct;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findWorkspaceLocation(entry, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;

  for (const key of [
    "workspace",
    "root",
    "database",
    "db",
    "beads",
    "info",
    "metadata",
    "data",
  ]) {
    const found = findWorkspaceLocation(value[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

function pathField(
  value: unknown,
  keys: readonly string[],
): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate;
    }
  }
  return undefined;
}

function normalizePathText(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return Bun.fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function canonicalizePath(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function parseIssueResult(
  result: BoardCommandResult,
  argv: readonly string[],
): BoardIssue {
  const data = parseJsonResult(result, argv);
  const issue = extractIssue(data);
  if (!issue) {
    throw new BoardProtocolError(
      `Expected one issue object from ${formatCommand(argv)}`,
      {
        argv,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }
  return issue;
}

function parseIssueListResult(
  result: BoardCommandResult,
  argv: readonly string[],
): BoardIssue[] {
  const data = parseJsonResult(result, argv);
  return extractIssueList(data, result, argv);
}

function parseJsonResult(
  result: BoardCommandResult,
  argv: readonly string[],
): unknown {
  const trimmed = result.stdout.replace(/^\uFEFF/, "").trim();
  if (trimmed === "") {
    throw new BoardProtocolError(
      `Expected JSON from ${formatCommand(argv)}, received empty stdout`,
      {
        argv,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }

  try {
    return JSON.parse(trimmed);
  } catch (cause) {
    // Be tolerant of a warning line before otherwise valid JSON, but never
    // reinterpret arbitrary text as a board result.
    const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")]
      .filter((index) => index > 0)
      .sort((a, b) => a - b);
    for (const start of starts) {
      try {
        return JSON.parse(trimmed.slice(start));
      } catch {
        // Try the next candidate, then preserve the original parse failure.
      }
    }
    throw new BoardProtocolError(
      `Expected JSON from ${formatCommand(argv)}, received invalid stdout`,
      {
        argv,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        cause,
      },
    );
  }
}

function extractIssue(value: unknown): BoardIssue | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = extractIssue(item);
      if (issue) return issue;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;

  for (const key of ["issue", "issues", "results", "data"]) {
    if (key in value) {
      const issue = extractIssue(value[key]);
      if (issue) return issue;
    }
  }

  const id = value.id ?? value.issue_id;
  if (typeof id === "string" && id.trim() !== "") {
    return { ...value, id } as BoardIssue;
  }
  return undefined;
}

function extractIssueList(
  value: unknown,
  result: BoardCommandResult,
  argv: readonly string[],
): BoardIssue[] {
  let items: unknown[] | undefined;
  if (Array.isArray(value)) {
    items = value;
  } else if (isRecord(value)) {
    for (const key of ["issues", "ready", "results", "data"]) {
      if (Array.isArray(value[key])) {
        items = value[key] as unknown[];
        break;
      }
    }
    if (!items) {
      const single = extractIssue(value);
      if (single) return [single];
    }
  }

  if (!items) {
    throw new BoardProtocolError(
      `Expected an issue list from ${formatCommand(argv)}`,
      {
        argv,
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    );
  }

  const issues: BoardIssue[] = [];
  for (const item of items) {
    const issue = extractIssue(item);
    if (!issue) {
      throw new BoardProtocolError(
        `Expected every item from ${formatCommand(argv)} to be an issue object`,
        {
          argv,
          exitCode: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
        },
      );
    }
    issues.push(issue);
  }
  return issues;
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "blocked_by",
  "blockedBy",
  "blockers",
] as const;

function dependencyIds(issue: BoardIssue): Set<string> | undefined {
  const ids = new Set<string>();
  let found = false;
  for (const field of DEPENDENCY_FIELDS) {
    const value = issue[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      throw new BoardValidationError(
        `Issue ${issue.id} has a non-array ${field} field`,
      );
    }
    found = true;
    for (const entry of value) {
      const id = dependencyId(entry);
      if (id) ids.add(id);
    }
  }
  return found ? ids : undefined;
}

function dependencyId(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const key of [
    "id",
    "dependency_id",
    "dependencyId",
    "depends_on",
    "dependsOn",
    "issue_id",
    "issueId",
  ]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate;
    }
  }
  return undefined;
}

function closeReason(options: BoardCloseOptions | undefined): string {
  if (!options || typeof options !== "object") {
    throw new BoardValidationError("close requires a reason");
  }
  const reason = requireReason(options.reason, "close reason");
  const evidence = options.evidence;
  if (evidence === undefined) return reason;
  if (typeof evidence !== "string") {
    throw new BoardValidationError("close evidence must be a string");
  }
  const trimmed = evidence.trim();
  return trimmed === "" ? reason : `${reason} [evidence: ${trimmed}]`;
}

const UPDATE_STATUSES: ReadonlySet<string> = new Set<BoardUpdateStatus>([
  "open",
  "in_progress",
  "blocked",
  "deferred",
]);

function requireUpdateStatus(status: unknown): BoardUpdateStatus {
  if (typeof status !== "string" || status.trim() === "") {
    throw new BoardValidationError("status must be a non-empty string");
  }
  if (status === "closed") {
    throw new BoardValidationError(
      'Use close() with a reason instead of status("closed")',
    );
  }
  if (!UPDATE_STATUSES.has(status)) {
    throw new BoardValidationError(`Unsupported update status: ${status}`);
  }
  return status as BoardUpdateStatus;
}

function requireReason(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BoardValidationError(
      `${label} is required and must not be empty`,
    );
  }
  return value.trim();
}

function requireToken(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "" || /\s/.test(value)) {
    throw new BoardValidationError(
      `${label} must be a non-empty token without whitespace`,
    );
  }
  return value;
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BoardValidationError(`${label} must be a non-empty string`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatCommand(argv: readonly string[]): string {
  return ["bd", ...argv]
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}
