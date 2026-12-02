import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type {
  AgentFlowModule,
  AgentFlowModuleOperation,
  SessionPermission,
} from "@nones/agentflow-core";
import {
  BoardError,
  BoardValidationError,
  createBoard,
  type BoardExecutor,
  type BoardIssue,
  type BoardUpdateStatus,
} from "./board";

/**
 * Opt-in Beads module.
 *
 * Read-only by default (`beads.ready` and `beads.show`). The destructive/claim
 * operations exist only when the trusted caller passes `write: true`. The
 * module always uses the canonical repository selected at construction; model
 * arguments can never supply a cwd, argv, executable or environment.
 */

export interface BeadsModuleOptions {
  /** Configured canonical local repository. Must already exist. */
  cwd: string;
  /** Enables claim/status/close/unblock. Defaults to false. */
  write?: boolean;
  /** Maximum issues returned by beads.ready. Defaults to 20, hard-capped at 50. */
  maxReady?: number;
  /** Maximum characters for one free-text summary field. Defaults to 400. */
  maxText?: number;
  /** Test injection for the existing Board executor. */
  exec?: BoardExecutor;
}

export const BEADS_READ_ONLY_OPERATIONS = [
  "beads.ready",
  "beads.show",
] as const;
export const BEADS_WRITE_OPERATIONS = [
  "beads.claim",
  "beads.status",
  "beads.close",
  "beads.unblock",
] as const;

export const BEADS_MAX_READY = 50;
export const BEADS_DEFAULT_READY = 20;
export const BEADS_DEFAULT_MAX_TEXT = 400;

/**
 * Native session guards for this module. These deny the common direct `bd`
 * shell forms and scoped `.beads` file reads/edits while leaving ordinary
 * coding tools untouched. They are provider permission intents, not an OS
 * sandbox; the local `bd` boundary still uses the Board executor's fixed argv,
 * `--sandbox`, and file-only protocol.
 */
export const BEADS_GUARD_PERMISSIONS: readonly SessionPermission[] =
  Object.freeze([
    { action: "shell", resource: "bd", effect: "deny" },
    { action: "shell", resource: "bd *", effect: "deny" },
    { action: "shell", resource: "*/bd *", effect: "deny" },
    { action: "shell", resource: "*/bd", effect: "deny" },
    { action: "shell", resource: "agentflow board", effect: "deny" },
    { action: "shell", resource: "agentflow board *", effect: "deny" },
    { action: "shell", resource: "*/agentflow board", effect: "deny" },
    { action: "shell", resource: "*/agentflow board *", effect: "deny" },
    {
      action: "shell",
      resource: "*apps/cli/src/main.ts board*",
      effect: "deny",
    },
    { action: "read", resource: ".beads", effect: "deny" },
    { action: "read", resource: ".beads/**", effect: "deny" },
    { action: "read", resource: "**/.beads", effect: "deny" },
    { action: "read", resource: "**/.beads/**", effect: "deny" },
    { action: "edit", resource: ".beads", effect: "deny" },
    { action: "edit", resource: ".beads/**", effect: "deny" },
    { action: "edit", resource: "**/.beads", effect: "deny" },
    { action: "edit", resource: "**/.beads/**", effect: "deny" },
    { action: "write", resource: ".beads/**", effect: "deny" },
  ]);

const UPDATE_STATUSES: ReadonlySet<BoardUpdateStatus> =
  new Set<BoardUpdateStatus>(["open", "in_progress", "blocked", "deferred"]);

export function createBeadsModule(
  options: BeadsModuleOptions,
): AgentFlowModule {
  if (options === null || typeof options !== "object") {
    throw new BoardValidationError(
      "createBeadsModule requires an options object",
    );
  }
  const cwd = canonicalRepository(options.cwd);
  const write = options.write === true;
  const maxReady = boundedInteger(
    options.maxReady,
    BEADS_DEFAULT_READY,
    BEADS_MAX_READY,
    "maxReady",
  );
  const maxText = boundedInteger(
    options.maxText,
    BEADS_DEFAULT_MAX_TEXT,
    4_000,
    "maxText",
  );
  const board = createBoard({
    cwd,
    ...(options.exec === undefined ? {} : { exec: options.exec }),
  });

  const operations: AgentFlowModuleOperation[] = [
    {
      name: "beads.ready",
      description:
        "List a bounded set of ready issues in the configured repository.",
      handler: (args) =>
        withBoardError("beads.ready", async () => {
          const input = requireArgs(args, ["limit"]);
          const limit =
            input.limit === undefined
              ? maxReady
              : positiveInteger(input.limit, "limit", maxReady);
          const issues = await board.ready();
          return {
            issues: issues
              .slice(0, limit)
              .map((issue) => summarize(issue, maxText)),
            total: issues.length,
            truncated: issues.length > limit,
          };
        }),
    },
    {
      name: "beads.show",
      description: "Show one issue by exact id in the configured repository.",
      handler: (args) =>
        withBoardError("beads.show", async () => {
          const input = requireArgs(args, ["id"]);
          const id = requireToken(input.id, "id");
          return summarize(await board.show(id), maxText);
        }),
    },
  ];

  if (write) {
    operations.push(
      {
        name: "beads.claim",
        description: "Atomically claim one issue.",
        handler: (args) =>
          withBoardError("beads.claim", async () => {
            const input = requireArgs(args, ["id"]);
            const id = requireToken(input.id, "id");
            return summarize(await board.claim(id), maxText);
          }),
      },
      {
        name: "beads.status",
        description:
          "Set an issue status (open, in_progress, blocked, deferred).",
        handler: (args) =>
          withBoardError("beads.status", async () => {
            const input = requireArgs(args, ["id", "status"]);
            const id = requireToken(input.id, "id");
            const status = requireStatus(input.status);
            return summarize(await board.status(id, status), maxText);
          }),
      },
      {
        name: "beads.close",
        description:
          "Close an issue with a required reason and optional evidence.",
        handler: (args) =>
          withBoardError("beads.close", async () => {
            const input = requireArgs(args, ["id", "reason", "evidence"]);
            const id = requireToken(input.id, "id");
            const reason = requireText(input.reason, "reason", 1_000);
            const evidence =
              input.evidence === undefined
                ? undefined
                : requireText(input.evidence, "evidence", 2_000);
            return summarize(
              await board.close(id, {
                reason,
                ...(evidence === undefined ? {} : { evidence }),
              }),
              maxText,
            );
          }),
      },
      {
        name: "beads.unblock",
        description: "Remove one named dependency with a required reason.",
        handler: (args) =>
          withBoardError("beads.unblock", async () => {
            const input = requireArgs(args, [
              "issueId",
              "dependencyId",
              "reason",
            ]);
            const issueId = requireToken(input.issueId, "issueId");
            const dependencyId = requireToken(
              input.dependencyId,
              "dependencyId",
            );
            const reason = requireText(input.reason, "reason", 1_000);
            return summarize(
              await board.unblock(issueId, dependencyId, { reason }),
              maxText,
            );
          }),
      },
    );
  }

  return {
    id: "beads",
    instructions: instructions(cwd, write, maxReady, operations),
    operations,
    permissions: BEADS_GUARD_PERMISSIONS,
  };
}

function instructions(
  cwd: string,
  write: boolean,
  maxReady: number,
  operations: readonly AgentFlowModuleOperation[],
): string {
  const names = operations.map((operation) => operation.name).join(", ");
  return [
    `AgentFlow Beads module for the canonical repository ${cwd}.`,
    "Use Beads only through these module operations; do not run bd or read/edit .beads directly.",
    `Enabled operations: ${names}.`,
    `beads.ready accepts {"limit"?: 1..${maxReady}} and returns at most ${maxReady} short issues.`,
    'beads.show accepts {"id": "<issue-id>"}.',
    ...(write
      ? [
          'Write operations: beads.claim {"id"}; beads.status {"id","status"}; beads.close {"id","reason","evidence"?}; beads.unblock {"issueId","dependencyId","reason"}. Writes require explicit task intent.',
        ]
      : [
          "This module is read-only; claim/status/close/unblock are not enabled.",
        ]),
    "To call one operation, reply with exactly one JSON object and no other text or keys:",
    '{"agentflowTool":{"name":"beads.ready","arguments":{}}}',
    "The bounded result arrives in the next turn as data. Do not repeat a call that already returned data.",
  ].join("\n");
}

function canonicalRepository(input: unknown): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new BoardValidationError(
      "createBeadsModule cwd must be a non-empty string",
    );
  }
  const absolute = resolve(input);
  let stats;
  try {
    stats = lstatSync(absolute);
  } catch {
    throw new BoardValidationError(
      `Beads module repository does not exist: ${absolute}`,
    );
  }
  if (!stats.isDirectory()) {
    throw new BoardValidationError(
      `Beads module repository is not a directory: ${absolute}`,
    );
  }
  try {
    return realpathSync(absolute);
  } catch {
    throw new BoardValidationError(
      `Beads module repository cannot be resolved: ${absolute}`,
    );
  }
}

function boundedInteger(
  value: unknown,
  fallback: number,
  maximum: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  return positiveInteger(value, label, maximum);
}

function positiveInteger(
  value: unknown,
  label: string,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new BoardValidationError(
      `${label} must be an integer from 1 to ${maximum}`,
    );
  }
  return value;
}

function requireArgs(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new BoardValidationError("module arguments must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new BoardValidationError(
        `unsupported module argument "${key}"; cwd and argv are never accepted`,
      );
    }
  }
  return record;
}

function requireToken(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    /\s/.test(value) ||
    value.length > 128
  ) {
    throw new BoardValidationError(
      `${label} must be a non-empty token without whitespace`,
    );
  }
  return value;
}

function requireText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BoardValidationError(
      `${label} is required and must not be empty`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > maximum) {
    throw new BoardValidationError(
      `${label} must be at most ${maximum} characters`,
    );
  }
  return trimmed;
}

function requireStatus(value: unknown): BoardUpdateStatus {
  if (
    typeof value !== "string" ||
    !UPDATE_STATUSES.has(value as BoardUpdateStatus)
  ) {
    throw new BoardValidationError(
      "status must be open, in_progress, blocked or deferred; use beads.close to close",
    );
  }
  return value as BoardUpdateStatus;
}

function summarize(
  issue: BoardIssue,
  maxText: number,
): Record<string, unknown> {
  const description = truncate(issue.description, maxText);
  const dependencies = dependencyIds(issue).slice(0, 20);
  return {
    id: issue.id,
    title: truncate(issue.title, maxText),
    status: issue.status,
    ...(typeof issue.priority === "number" ? { priority: issue.priority } : {}),
    ...(typeof issue.issue_type === "string"
      ? { issue_type: issue.issue_type }
      : {}),
    ...(typeof issue.assignee === "string" ? { assignee: issue.assignee } : {}),
    ...(description === undefined ? {} : { description }),
    ...(dependencies.length === 0 ? {} : { dependencies }),
  };
}

function truncate(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const simple = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (simple === "") return undefined;
  return simple.length <= maximum ? simple : `${simple.slice(0, maximum)}...`;
}

function dependencyIds(issue: BoardIssue): string[] {
  const ids = new Set<string>();
  for (const field of ["dependencies", "blocked_by", "blockedBy", "blockers"]) {
    const value = issue[field];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (typeof entry === "string" && entry !== "") {
        ids.add(entry);
      } else if (entry !== null && typeof entry === "object") {
        const id = (entry as Record<string, unknown>).id;
        if (typeof id === "string" && id !== "") ids.add(id);
      }
    }
  }
  return [...ids];
}

async function withBoardError<T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BoardValidationError) {
      // Argument diagnostics are already bounded and contain no command output.
      throw new Error(error.message);
    }
    throw new Error(`${operation} failed: ${safeBoardError(error)}`);
  }
}

/** Never forward stdout/stderr; only a short first line of the failure. */
function safeBoardError(error: unknown): string {
  if (!(error instanceof BoardError)) return "local Beads operation failed";
  const firstLine = error.message.split("\n", 1)[0] ?? "";
  const simplified = firstLine.replace(/\s+/g, " ").trim();
  return simplified === ""
    ? "local Beads operation failed"
    : simplified.slice(0, 200);
}
