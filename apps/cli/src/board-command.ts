import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createBoard,
  type Board,
  type BoardIssue,
  type BoardUpdateStatus,
} from "@nones/agentflow-beads";
import { option, parseIntegerOption, type ParsedArgs } from "./args";
import { expandHome, type Env } from "./config";
import { CliError, UsageError } from "./errors";
import { readUtf8 } from "./text";

/**
 * Typed CLI surface over the actual local Beads package.
 *
 * The exported aliases keep the command testable with an injected in-memory
 * board while production uses the direct `@nones/agentflow-beads` implementation.
 */
export type BoardLike = Board;
export type BoardIssueLike = BoardIssue;

export interface BoardModule {
  createBoard(options: { cwd: string }): Promise<Board> | Board;
}

export type BoardLoader = () => Promise<BoardModule>;

export interface BoardCommandOptions {
  args: ParsedArgs;
  cwd?: string;
  env?: Env;
  loadBoard?: BoardLoader;
}

/** Durable Beads issue -> run/agent association owned by the CLI. */
export interface BoardLinkage {
  readonly issueId: string;
  readonly runId: string;
  readonly agentId: string | null;
}

const SUBCOMMANDS = new Set([
  "ready",
  "show",
  "claim",
  "status",
  "close",
  "unblock",
]);
const LINKAGE_DIRECTORY = "agentflow";
const LINKAGE_MAX_BYTES = 4 * 1024;
const LINKAGE_TOKEN_MAX_LENGTH = 1024;

export async function runBoardCommand(
  options: BoardCommandOptions,
): Promise<unknown> {
  const args = options.args;
  const subcommand = args.positionals[0];
  if (!subcommand) {
    throw new UsageError(
      "board needs a subcommand: ready, show, claim, status, close or unblock",
    );
  }
  if (!SUBCOMMANDS.has(subcommand)) {
    throw new UsageError(
      `unknown board subcommand "${subcommand}"`,
      "use ready, show, claim, status, close or unblock",
    );
  }

  const env = options.env ?? Bun.env;
  const requestedCwd = option(args, "cwd") ?? options.cwd ?? process.cwd();
  const cwd = resolve(expandHome(requestedCwd, env));
  await assertLocalBeadsRepository(cwd);

  const loader = options.loadBoard ?? loadBoardModule;
  let module: BoardModule;
  try {
    module = await loader();
  } catch (error) {
    throw new CliError(
      `cannot load the local board module: ${message(error)}`,
      {
        code: "RUNTIME",
        hint: "@nones/agentflow-beads provides createBoard; board commands are local-only",
      },
    );
  }
  if (!module || typeof module.createBoard !== "function") {
    throw new CliError("board module does not export createBoard", {
      code: "RUNTIME",
    });
  }

  const board = await module.createBoard({ cwd });
  assertBoard(board);

  switch (subcommand) {
    case "ready": {
      const limit = parseIntegerOption(option(args, "limit"), "--limit", {
        min: 1,
        max: 10_000,
      });
      const issues = await board.ready();
      if (limit === undefined) return issues;
      if (!Array.isArray(issues)) {
        throw new CliError("board ready did not return a list", {
          code: "RUNTIME",
        });
      }
      // Board.ready() intentionally has no limit parameter; the CLI slices.
      return issues.slice(0, limit);
    }
    case "show": {
      const taskId = requireTaskId(args, 1);
      const issue = await board.show(taskId);
      return attachLinkage(issue, await readLinkage(cwd, taskId));
    }
    case "claim": {
      const taskId = requireTaskId(args, 1);
      const runId = requireClaimToken(option(args, "run"), "--run");
      const agent = option(args, "agent");
      const linkage = validateLinkage({
        issueId: taskId,
        runId,
        agentId: agent === undefined ? null : agent,
      });

      const issue = await board.claim(taskId);
      await writeLinkage(cwd, linkage);
      return attachLinkage(issue, linkage);
    }
    case "status": {
      const taskId = requireTaskId(args, 1);
      const state = option(args, "state");
      if (!state) throw new UsageError("board status requires --state <state>");
      // The board validates the raw CLI value and reports unsupported states.
      return board.status(taskId, state as BoardUpdateStatus);
    }
    case "close": {
      const taskId = requireTaskId(args, 1);
      const reason = option(args, "reason");
      if (!reason) throw new UsageError("board close requires --reason <text>");
      const evidence = option(args, "evidence");
      return board.close(taskId, {
        reason,
        ...(evidence !== undefined ? { evidence } : {}),
      });
    }
    case "unblock": {
      const taskId = requireTaskId(args, 1);
      const dependency = option(args, "dependency");
      const reason = option(args, "reason");
      if (!dependency)
        throw new UsageError("board unblock requires --dependency <name>");
      if (!reason) {
        throw new UsageError(
          "board unblock requires --reason <text>",
          "removing a named dependency always requires a reason",
        );
      }
      return board.unblock(taskId, dependency, { reason });
    }
    default:
      throw new UsageError(`unknown board subcommand "${subcommand}"`);
  }
}

export async function loadBoardModule(): Promise<BoardModule> {
  return { createBoard };
}

/** Absolute per-issue linkage file below the selected repository. */
export function boardLinkagePath(cwd: string, issueId: string): string {
  return join(
    resolve(cwd),
    ".beads",
    LINKAGE_DIRECTORY,
    `${linkFileName(issueId)}.json`,
  );
}

async function assertLocalBeadsRepository(cwd: string): Promise<void> {
  let repository;
  try {
    repository = await Bun.file(cwd).stat();
  } catch {
    throw new UsageError(`board repository not found: ${cwd}`);
  }
  if (!repository.isDirectory()) {
    throw new UsageError(`board repository is not a directory: ${cwd}`);
  }
  try {
    const beads = await Bun.file(join(cwd, ".beads")).stat();
    if (!beads.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new UsageError(
      `not a local Beads repository: ${cwd} (missing .beads)`,
      "board commands never initialize Beads implicitly; select a repository that already uses it",
    );
  }
}

function assertBoard(board: unknown): asserts board is BoardLike {
  if (!board || typeof board !== "object") {
    throw new CliError("createBoard returned no board", { code: "RUNTIME" });
  }
  for (const method of [
    "ready",
    "show",
    "claim",
    "status",
    "close",
    "unblock",
  ]) {
    if (typeof (board as Record<string, unknown>)[method] !== "function") {
      throw new CliError(`board module is missing ${method}()`, {
        code: "RUNTIME",
      });
    }
  }
}

function requireTaskId(args: ParsedArgs, index: number): string {
  const taskId = args.positionals[index];
  if (!taskId || taskId.length === 0) {
    throw new UsageError("board command requires a task ID");
  }
  return taskId;
}

function requireClaimToken(value: string | undefined, label: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new UsageError(`board claim requires ${label} <run-id>`);
  }
  if (/\s/.test(value)) {
    throw new UsageError(`${label} must not contain whitespace`);
  }
  if (value.length > LINKAGE_TOKEN_MAX_LENGTH) {
    throw new UsageError(`${label} is too long`);
  }
  return value;
}

function validateLinkage(input: {
  issueId: string;
  runId: string;
  agentId: string | null;
}): BoardLinkage {
  return Object.freeze({
    issueId: requireLinkageToken(input.issueId, "linkage issue ID"),
    runId: requireLinkageToken(input.runId, "linkage run ID"),
    agentId:
      input.agentId === null
        ? null
        : requireLinkageToken(input.agentId, "linkage agent ID"),
  });
}

function parseLinkage(value: unknown, expectedIssueId: string): BoardLinkage {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("board linkage must decode to an object", {
      code: "RUNTIME",
    });
  }
  const record = value as Record<string, unknown>;
  const issueId = requireLinkageToken(record.issueId, "linkage issue ID");
  if (issueId !== expectedIssueId) {
    throw new CliError(
      `board linkage is for ${issueId}, expected ${expectedIssueId}`,
      { code: "RUNTIME" },
    );
  }
  const agentId =
    record.agentId === null || record.agentId === undefined
      ? null
      : requireLinkageToken(record.agentId, "linkage agent ID");
  return validateLinkage({
    issueId,
    runId: requireLinkageToken(record.runId, "linkage run ID"),
    agentId,
  });
}

function requireLinkageToken(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    /\s/.test(value)
  ) {
    throw new CliError(
      `${label} must be a non-empty token without whitespace`,
      {
        code: "RUNTIME",
      },
    );
  }
  if (value.length > LINKAGE_TOKEN_MAX_LENGTH) {
    throw new CliError(`${label} is too long`, { code: "RUNTIME" });
  }
  return value;
}

function attachLinkage(
  issue: unknown,
  linkage: BoardLinkage | null,
): Record<string, unknown> {
  if (!issue || typeof issue !== "object" || Array.isArray(issue)) {
    throw new CliError("board did not return an issue object", {
      code: "RUNTIME",
    });
  }
  // Keep the issue intact (notably its exact `.id`) and add the association.
  return { ...(issue as Record<string, unknown>), linkage };
}

async function readLinkage(
  cwd: string,
  issueId: string,
): Promise<BoardLinkage | null> {
  const path = boardLinkagePath(cwd, issueId);
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw new CliError(
      `cannot inspect board linkage ${path}: ${message(error)}`,
      {
        code: "RUNTIME",
      },
    );
  }
  if (entry.isSymbolicLink()) {
    throw new CliError(`refusing symlinked board linkage ${path}`, {
      code: "RUNTIME",
    });
  }
  if (!entry.isFile()) {
    throw new CliError(`board linkage ${path} is not a file`, {
      code: "RUNTIME",
    });
  }
  if (entry.size > LINKAGE_MAX_BYTES) {
    throw new CliError(
      `board linkage ${path} exceeds ${LINKAGE_MAX_BYTES} bytes`,
      {
        code: "RUNTIME",
      },
    );
  }

  let text: string;
  try {
    text = await readUtf8(Bun.file(path));
  } catch (error) {
    throw new CliError(`cannot read board linkage ${path}: ${message(error)}`, {
      code: "RUNTIME",
    });
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (error) {
    throw new CliError(
      `invalid board linkage JSON at ${path}: ${message(error)}`,
      {
        code: "RUNTIME",
      },
    );
  }
  return parseLinkage(decoded, issueId);
}

async function writeLinkage(cwd: string, linkage: BoardLinkage): Promise<void> {
  const directory = join(resolve(cwd), ".beads", LINKAGE_DIRECTORY);
  await ensurePrivateDirectory(directory);

  const target = boardLinkagePath(cwd, linkage.issueId);
  const temporary = join(
    directory,
    `.${linkFileName(linkage.issueId)}.${process.pid}.${crypto.getRandomValues(new Uint8Array(6)).toHex()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(linkage)}\n`, "utf8");
    await handle.chmod(0o600);
    await handle.close();
    handle = undefined;
    await rename(temporary, target);
    await chmod(target, 0o600);
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error instanceof CliError
      ? error
      : new CliError(
          `cannot persist board linkage ${target}: ${message(error)}`,
          {
            code: "RUNTIME",
          },
        );
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  let entry;
  try {
    entry = await lstat(directory);
  } catch (error) {
    if (!isNotFound(error)) {
      throw new CliError(
        `cannot inspect board linkage directory ${directory}: ${message(error)}`,
        { code: "RUNTIME" },
      );
    }
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (mkdirError) {
      throw new CliError(
        `cannot create board linkage directory ${directory}: ${message(mkdirError)}`,
        { code: "RUNTIME" },
      );
    }
    entry = await lstat(directory);
  }

  if (entry.isSymbolicLink()) {
    throw new CliError(
      `refusing symlinked board linkage directory ${directory}`,
      {
        code: "RUNTIME",
      },
    );
  }
  if (!entry.isDirectory()) {
    throw new CliError(`board linkage path ${directory} is not a directory`, {
      code: "RUNTIME",
    });
  }
  await chmod(directory, 0o700);
}

function linkFileName(issueId: string): string {
  // Beads IDs are normally filename-safe already. Encode anything else so an
  // issue ID can never escape the linkage directory.
  return encodeURIComponent(issueId);
}

function isNotFound(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
