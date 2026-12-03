import { AgentFlowError } from "./errors";
import { assertSerializable } from "./json";
import type {
  AmendPreview,
  AmendRunRequest,
  AppendRequest,
  ContinueRunOptions,
  DrainSummary,
  EventOptions,
  LimitRunOptions,
  OperationReceipt,
  PauseRunOptions,
  RecoveryItem,
  ResumeOptions,
  RetryRunOptions,
  RunRequest,
  SendOptions,
} from "./types";

export const RPC_ACTIONS = [
  "ping",
  "start",
  "runs",
  "status",
  "events",
  "append",
  "send",
  "seal",
  "cancel",
  "resume",
  "limits",
  "output",
  "pauseRun",
  "continueRun",
  "limitRun",
  "retryRun",
  "amendRun",
  "drain",
  "operations",
  "recovery",
] as const;

export type RpcAction = (typeof RPC_ACTIONS)[number];

export interface RpcRequest {
  id: string | number | null;
  action: string;
  args?: unknown;
}

export interface RpcErrorPayload {
  code: string;
  message: string;
  data?: unknown;
}

export type RpcResponse =
  | { id: string | number | null; ok: true; result: unknown }
  | { id: string | number | null; ok: false; error: RpcErrorPayload };

export interface RpcActionArgs {
  ping: Record<string, never>;
  start: RunRequest;
  runs: Record<string, never>;
  status: { id: string };
  events: { id: string; after?: number; agentId?: string };
  append: {
    id: string;
    waves: AppendRequest["waves"];
    scripts?: AppendRequest["scripts"];
    gates?: AppendRequest["gates"];
  };
  send: { id: string; agentId: string } & SendOptions;
  seal: { id: string };
  cancel: { id: string };
  resume: { id: string; agentId: string } & ResumeOptions;
  limits: Record<string, never>;
  output: { id: string; artifactId: string };
  pauseRun: { id: string } & PauseRunOptions;
  continueRun: { id: string } & ContinueRunOptions;
  limitRun: { id: string; maxConcurrent: number } & LimitRunOptions;
  retryRun: { id: string } & RetryRunOptions;
  amendRun: { id: string; amendment: AmendRunRequest };
  /** Daemon-level drain. Carries no run identity. */
  drain: { graceMs?: number };
  operations: { id: string } & OperatorOptions;
  recovery: { id: string } & OperatorOptions;
}

/** Shared `actionId`, `actor` and `reason` fields of an operator action. */
export type OperatorOptions = PauseRunOptions;

/**
 * Operator result kinds. Named aliases keep the server, the client and tests
 * on the exact wire shapes the engine already declares in `types.ts`.
 */
export type OperatorReceipt = OperationReceipt;
export type OperatorAmendPreview = AmendPreview;
export type OperatorDrainSummary = DrainSummary;
export type OperatorRecoveryItem = RecoveryItem;

/** Client-side types for the additive operator RPCs. */
export type AmendRunPayload = AmendRunRequest;
export type DrainOptions = { graceMs?: number };
export type DrainReport = DrainSummary;

/** Compatible aliases kept for the package export surface. */
export type AmendRunArgs = AmendRunRequest;
export type DrainOutcome = DrainSummary["outcome"];

/**
 * Graceful daemon drain exposed by the server handle. The server owns the
 * listener, the lock and the reply ordering; the engine owns the durable
 * `DrainSummary` and its recovery reasons.
 */
export interface Drainer {
  drain(options?: DrainOptions): Promise<DrainReport>;
}

/**
 * Actions admitted while the daemon drains. They are read-only or they finish
 * the drain itself; every other mutation is rejected.
 */
export const DRAIN_READONLY_ACTIONS: ReadonlySet<string> = new Set([
  "ping",
  "runs",
  "status",
  "events",
  "limits",
  "output",
  "operations",
  "recovery",
  "drain",
]);

export function isDrainReadOnlyAction(action: string): boolean {
  return DRAIN_READONLY_ACTIONS.has(action);
}

/**
 * Parses the `amendRun` payload. Validation is shallow by design: the engine
 * owns plan semantics and returns the canonical error for a bad plan.
 */
export function parseAmendRunArgs(args: Record<string, unknown>): {
  id: string;
  amendment: AmendRunRequest;
} {
  const raw = args.amendment;
  if (!isRecord(raw)) {
    throw new AgentFlowError(
      "ipc",
      "amendRun args.amendment must be an object",
    );
  }
  if (!("input" in raw) || raw.input === undefined) {
    throw new AgentFlowError(
      "ipc",
      "amendRun args.amendment.input is required",
    );
  }
  try {
    assertSerializable(raw.input, "amendRun args.amendment.input");
  } catch (error) {
    throw new AgentFlowError(
      "ipc",
      `amendRun args.amendment.input is not serializable: ${(error as Error).message}`,
    );
  }
  const amendment: AmendRunRequest = { input: raw.input };
  const newRunId = optionalAmendField(raw, "newRunId");
  if (newRunId !== undefined) amendment.newRunId = newRunId;
  const strategy = optionalAmendField(raw, "strategy");
  if (strategy !== undefined) amendment.strategy = strategy;
  const apply = raw.apply;
  if (apply !== undefined) {
    if (typeof apply !== "boolean") {
      throw new AgentFlowError(
        "ipc",
        "amendRun args.amendment.apply must be a boolean",
      );
    }
    amendment.apply = apply;
  }
  Object.assign(amendment, operatorOptions(raw, "amendRun"));
  return { id: typeof args.id === "string" ? args.id : "", amendment };
}

/** Shared `actionId`, `actor` and `reason` fields of every operator action. */
export function operatorOptions(
  args: Record<string, unknown>,
  action: string,
): PauseRunOptions {
  const options: PauseRunOptions = {};
  for (const key of ["actionId", "actor", "reason"] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "") {
      throw new AgentFlowError(
        "ipc",
        `${action} args.${key} must be a non-empty string`,
      );
    }
    options[key] = value;
  }
  return options;
}

function optionalAmendField(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new AgentFlowError(
      "ipc",
      `amendRun args.amendment.${key} must be a non-empty string`,
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type RpcActionHandlers = {
  [Action in RpcAction]: (
    args: RpcActionArgs[Action],
  ) => unknown | Promise<unknown>;
};

/** Narrow runtime check used by both the server and client. */
export function isRpcAction(value: string): value is RpcAction {
  return (RPC_ACTIONS as readonly string[]).includes(value);
}

export function eventOptionsFromArgs(args: {
  after?: unknown;
  agentId?: unknown;
}): EventOptions {
  const options: EventOptions = {};
  if (typeof args.after === "number") options.after = args.after;
  if (typeof args.agentId === "string") options.agentId = args.agentId;
  return options;
}
