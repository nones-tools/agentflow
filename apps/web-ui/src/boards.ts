import { CliError, runBoardCommand } from "@nones/agentflow";
import { redactValue } from "@nones/agentflow-core";
import { safeError, scrubValue } from "./security";
import type {
  BoardLoaderLike,
  WebUiBoard,
  WebUiBoardIssue,
  WebUiRunTasks,
} from "./types";

type BoardCommandArgs = Parameters<typeof runBoardCommand>[0]["args"];

/**
 * Read-only translation of the CLI board surface. Only `ready` and `show` are
 * ever called; the board package is resolved lazily from the selected project
 * and never imported by a browser request.
 */

export class BoardIssueNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoardIssueNotFoundError";
  }
}

const BOARD_LIMIT = 200;

export async function readBoard(
  projectDir: string,
  loadBoard?: BoardLoaderLike,
): Promise<WebUiBoard> {
  try {
    const result = await runBoardCommand({
      args: argsFor("ready", undefined, BOARD_LIMIT),
      cwd: projectDir,
      ...(loadBoard === undefined ? {} : { loadBoard: loadBoard as never }),
    });
    const issues = Array.isArray(result) ? result : [];
    return {
      state: "available",
      issues: issues
        .slice(0, BOARD_LIMIT)
        .map((issue) => boundRecord(issue))
        .filter(
          (issue): issue is Record<string, unknown> => issue !== undefined,
        ),
    };
  } catch (error) {
    return {
      state: "unavailable",
      issues: [],
      reason: boardReason(error),
    };
  }
}

/**
 * Run-scoped tasks. This uses only the CLI's `board linked` read projection;
 * the caller must verify the workspace run and agent membership first.
 */
export async function readLinkedTasks(
  projectDir: string,
  runId: string,
  agentId: string | undefined,
  limit: number,
  loadBoard?: BoardLoaderLike,
): Promise<WebUiRunTasks> {
  const options = new Map<string, string[]>();
  options.set("run", [runId]);
  options.set("limit", [String(limit)]);
  if (agentId !== undefined) options.set("agent", [agentId]);
  try {
    const result = await runBoardCommand({
      args: {
        command: "board",
        positionals: ["linked"],
        options,
        flags: new Set(),
        raw: [],
      },
      cwd: projectDir,
      ...(loadBoard === undefined ? {} : { loadBoard: loadBoard as never }),
    });
    const tasks = Array.isArray(result)
      ? result
      : result !== null &&
          typeof result === "object" &&
          Array.isArray((result as Record<string, unknown>).tasks)
        ? ((result as Record<string, unknown>).tasks as unknown[])
        : [];
    return {
      state: "available",
      runId,
      ...(agentId === undefined ? {} : { agent: agentId }),
      tasks: tasks
        .slice(0, limit)
        .map((task) => boundRecord(task))
        .filter((task): task is Record<string, unknown> => task !== undefined),
    };
  } catch (error) {
    return {
      state: "unavailable",
      runId,
      ...(agentId === undefined ? {} : { agent: agentId }),
      tasks: [],
      reason: boardReason(error),
    };
  }
}

export async function readBoardIssue(
  projectDir: string,
  issueId: string,
  loadBoard?: BoardLoaderLike,
): Promise<WebUiBoardIssue> {
  if (typeof issueId !== "string" || issueId.trim() === "") {
    throw new BoardIssueNotFoundError("a board issue id is required");
  }
  try {
    const result = await runBoardCommand({
      args: argsFor("show", issueId, undefined),
      cwd: projectDir,
      ...(loadBoard === undefined ? {} : { loadBoard: loadBoard as never }),
    });
    const issue = boundRecord(result);
    if (issue === undefined) {
      return {
        state: "unavailable",
        reason: "board returned no readable issue",
      };
    }
    return { state: "available", issue };
  } catch (error) {
    if (isNotFound(error)) {
      throw new BoardIssueNotFoundError(
        error instanceof Error ? error.message : "board issue not found",
      );
    }
    return {
      state: "unavailable",
      reason: boardReason(error),
    };
  }
}

function isNotFound(error: unknown): boolean {
  if (error instanceof CliError) return error.code === "NOT_FOUND";
  const code = (error as { code?: unknown } | undefined)?.code;
  return (
    code === "NOT_FOUND" || code === "not_found" || code === "UNKNOWN_TASK"
  );
}

function argsFor(
  subcommand: "ready" | "show",
  issueId: string | undefined,
  limit: number | undefined,
): BoardCommandArgs {
  const options = new Map<string, string[]>();
  if (limit !== undefined) options.set("limit", [String(limit)]);
  return {
    command: "board",
    positionals: issueId === undefined ? [subcommand] : [subcommand, issueId],
    options,
    flags: new Set(),
    raw: [],
  };
}

function boardReason(error: unknown): string {
  if (error instanceof CliError) {
    return safeError(
      error.hint === undefined
        ? error.message
        : `${error.message} (${error.hint})`,
    );
  }
  return safeError(error);
}

function boundRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const redacted = redactValue(value, 128 * 1024);
  const scrubbed = scrubValue(redacted.value);
  if (
    scrubbed === null ||
    typeof scrubbed !== "object" ||
    Array.isArray(scrubbed)
  )
    return undefined;
  return scrubbed as Record<string, unknown>;
}
