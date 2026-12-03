/**
 * Command routing shared by the CLI entrypoint and its command modules.
 *
 * `cli.ts` owns the process: it parses argv, loads config, connects a client
 * and prints one JSON result. The helpers below take that already-prepared
 * context so lifecycle, daemon, inspection and script routing stay testable
 * without Commander, a real socket or a real model.
 */
import { parseIntegerOption } from "./args";
import { CliError, NotFoundError, TimeoutError, UsageError } from "./errors";
import { createFlow, type FlowOptions } from "./flow";
import { loadScript } from "./script";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  resolveAgentflowHome,
  shortComplementaryDirectory,
} from "./config-discovery";
import { stableStringify } from "./json";
import type { Env } from "./config";
import type {
  AmendInput,
  ClientLike,
  DrainReport,
  FlowFacade,
  OperatorOptions,
  RunRequest,
  RunSnapshot,
  Writer,
} from "./types";

/** Sleep/clock seams so wait loops are deterministic in tests. */
export interface RoutedRuntime {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface RunOperation {
  /** Run identifier the caller asked for. */
  runId: string;
  /** Operator receipt (or `AmendPreview`) exactly as the daemon recorded it. */
  receipt: unknown;
  /** Extra selection detail such as retry `failed`/`all`. */
  selection?: string;
}

export type OperatorMethod =
  "pauseRun" | "continueRun" | "limitRun" | "retryRun" | "amendRun";

/**
 * Call one lifecycle operator method and normalize its receipt.
 *
 * Core's client returns the operator receipt directly (`OperationReceipt`) and
 * `AmendPreview` for amendments; both carry `runId` and `kind`, so the CLI
 * reports exactly what the daemon recorded. A daemon without the operator
 * surface answers a `capability` error, which is preserved instead of being
 * replaced with a fake success.
 */
export async function runOperatorAction(input: {
  client: ClientLike;
  method: OperatorMethod;
  runId: string;
  args?: unknown[];
  selection?: string;
}): Promise<RunOperation> {
  const fn = (input.client as unknown as Record<string, unknown>)[input.method];
  if (typeof fn !== "function") {
    throw new CliError(
      `the connected AgentFlow client does not expose ${input.method}()`,
      {
        code: "RUNTIME",
        hint: "start the daemon with the same agentflow version as this CLI",
      },
    );
  }
  const result = await (fn as (...args: unknown[]) => Promise<unknown>).apply(
    input.client,
    [input.runId, ...(input.args ?? [])],
  );
  const record =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : undefined;
  if (record === undefined) {
    throw new CliError(
      `${input.method} returned no operator record for run ${input.runId}`,
      { code: "RUNTIME" },
    );
  }
  return {
    runId: input.runId,
    receipt: record,
    ...(input.selection !== undefined ? { selection: input.selection } : {}),
  };
}

/** Ask one daemon to drain. A missing `drain()` is reported, never assumed. */
export async function drainDaemon(
  client: ClientLike,
  graceMs: number | undefined,
): Promise<DrainReport> {
  const drain = (client as { drain?: unknown }).drain;
  if (typeof drain !== "function") {
    throw new CliError(
      "the connected AgentFlow client does not expose drain()",
      {
        code: "RUNTIME",
        hint: "start the daemon with the same agentflow version as this CLI",
      },
    );
  }
  const report = await (
    drain as (options?: { graceMs?: number }) => Promise<unknown>
  ).call(client, graceMs === undefined ? {} : { graceMs });
  if (!isDrainReport(report)) {
    throw new CliError("the daemon returned an invalid drain report", {
      code: "RUNTIME",
    });
  }
  return report;
}

const DRAIN_OUTCOMES = new Set(["complete", "timeout", "drained"]);

function isDrainReport(value: unknown): value is DrainReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const outcome = (value as { outcome?: unknown }).outcome;
  return typeof outcome === "string" && DRAIN_OUTCOMES.has(outcome);
}

export function isDrainTimeout(report: { outcome: string }): boolean {
  return report.outcome === "timeout" || report.outcome === "grace_timeout";
}

/** Parse durations such as `30s`, `500ms`, `2m` or `1h` into milliseconds. */
export function parseDuration(
  value: string | undefined,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  // The spec calls for a `<duration>`; a bare number would silently read as
  // either seconds or milliseconds, so the unit is mandatory.
  const match = /^([0-9]{1,9})(ms|s|m|h)$/.exec(value.trim());
  if (!match) {
    throw new UsageError(
      `${label} must be a duration with a unit, such as 500ms, 30s, 2m or 1h`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : 3_600_000;
  const ms = amount * multiplier;
  if (!Number.isSafeInteger(ms)) throw new UsageError(`${label} is too large`);
  return ms;
}

// ------------------------------------------------------- diagnostics/service

export type DebugSink = (
  scope: string,
  event: string,
  data?: Record<string, unknown>,
) => void;

/** Keys that must never reach a diagnostic line, even if a caller passes them. */
const DEBUG_FORBIDDEN =
  /^(env|environment|prompt|prompts|credential|credentials|secret|token|password|authorization|config|payload|providerpayload|apikey|apikeyid)$/i;
const DEBUG_STRING_MAX = 200;

/**
 * One structured JSON diagnostic line per event on stderr. Disabled calls are a
 * no-op, so call sites stay readable. Values are bounded and credential-shaped
 * or prompt-shaped keys are dropped; no environment or provider payload is
 * ever passed here.
 */
export function createDebugSink(
  writer: Writer,
  enabled: boolean,
  now: () => number = Date.now,
): DebugSink {
  if (!enabled) return () => {};
  return (scope, event, data) => {
    const extra =
      data === undefined
        ? {}
        : (safeDiagnostic(data, 0) as Record<string, unknown>);
    writer.write(
      `${stableStringify(
        {
          level: "debug",
          ts: new Date(now()).toISOString(),
          scope,
          event,
          ...extra,
        },
        true,
      )}\n`,
    );
  };
}

function safeDiagnostic(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === "string") {
    const text = value as string;
    return text.length > DEBUG_STRING_MAX
      ? `${text.slice(0, DEBUG_STRING_MAX)}…`
      : text;
  }
  if (kind === "number" || kind === "boolean") return value;
  if (kind !== "object") return String(value);
  if (depth >= 3) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => safeDiagnostic(entry, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (DEBUG_FORBIDDEN.test(key)) continue;
    if (entry === undefined) continue;
    result[key] = safeDiagnostic(entry, depth + 1);
  }
  return result;
}

export interface IsolatedService {
  stateDir: string;
  socketPath: string;
}

/**
 * Allocate a fresh owner-only state directory under
 * `<agentflow-home>/instances` and a short Unix socket under the temp root for
 * one parallel daemon.
 *
 * The OS names the instance directory uniquely, so two isolated daemons never
 * share a lock, database or socket, and the durable state stays in the normal
 * AgentFlow home where a later `logs`/`inspect` can reopen it from the startup
 * record. Only the socket lives under a short temp complement because
 * `sun_path` is limited to about 100 bytes.
 */
export function allocateIsolatedService(
  options: { env?: Env; home?: string; socketRoot?: string } = {},
): IsolatedService {
  const env = options.env ?? Bun.env;
  const home = options.home ?? resolveAgentflowHome(env);
  const instances = join(home, "instances");
  mkdirSync(instances, { recursive: true, mode: 0o700 });
  chmodSync(instances, 0o700);
  const stateDir = mkdtempSync(join(instances, "instance-"));
  chmodSync(stateDir, 0o700);
  const socketPath = join(
    shortComplementaryDirectory(stateDir, env, options.socketRoot ?? tmpdir()),
    "s.sock",
  );
  const bytes = new TextEncoder().encode(socketPath).length;
  if (bytes > 100) {
    throw new UsageError(
      `isolated socket path is ${bytes} bytes; Unix sockets must be at most 100 bytes`,
      "set TMPDIR to a shorter directory",
    );
  }
  return { stateDir, socketPath };
}

const DEFAULT_WAIT_POLL_MS = 50;

/**
 * Poll until `probe` returns a value. Returns `undefined` when the deadline
 * passes instead of throwing, so each caller decides its exit code.
 */
export async function pollUntil<T>(
  probe: () => Promise<T | undefined>,
  options: { timeoutMs: number } & RoutedRuntime,
): Promise<T | undefined> {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = now() + Math.max(0, options.timeoutMs);
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (now() >= deadline) return undefined;
    await sleep(Math.min(DEFAULT_WAIT_POLL_MS, Math.max(1, deadline - now())));
  }
}

/** Canonical success shape of one operator action. */
export function operationResult(
  action: string,
  operation: RunOperation,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    action,
    runId: operation.runId,
    ...extra,
    ...(operation.selection !== undefined
      ? { selection: operation.selection }
      : {}),
    receipt: operation.receipt,
  };
}

export function routePause(o: {
  client: ClientLike;
  runId: string;
  options?: OperatorOptions;
}): Promise<RunOperation> {
  const args = o.options === undefined ? [] : [o.options];
  return runOperatorAction({ ...o, method: "pauseRun", args });
}

export function routeContinue(o: {
  client: ClientLike;
  runId: string;
  options?: OperatorOptions;
}): Promise<RunOperation> {
  const args = o.options === undefined ? [] : [o.options];
  return runOperatorAction({ ...o, method: "continueRun", args });
}

export function routeLimit(o: {
  client: ClientLike;
  runId: string;
  maxConcurrent: number;
  options?: OperatorOptions;
}): Promise<RunOperation> {
  return runOperatorAction({
    client: o.client,
    method: "limitRun",
    runId: o.runId,
    args: [o.maxConcurrent, ...(o.options === undefined ? [] : [o.options])],
  });
}

/**
 * `retry` selects eligible failed steps. Core's `retryRun(id, options)` takes
 * an optional `steps` filter but no status flag, so `--failed` and `--all` are
 * both the same daemon call; the flags are validated here and echoed so the
 * selection stays explicit in the result.
 */
export function routeRetry(o: {
  client: ClientLike;
  runId: string;
  selection: "failed" | "all";
  options?: OperatorOptions;
}): Promise<RunOperation> {
  const args = o.options === undefined ? [] : [o.options];
  return runOperatorAction({
    client: o.client,
    method: "retryRun",
    runId: o.runId,
    args,
    selection: o.selection,
  });
}

export function routeAmend(o: {
  client: ClientLike;
  runId: string;
  amendment: { input: unknown; newRunId?: string; apply?: boolean };
}): Promise<RunOperation> {
  const amendment: AmendInput = {
    input: o.amendment.input,
    ...(o.amendment.newRunId === undefined
      ? {}
      : { newRunId: o.amendment.newRunId }),
    ...(o.amendment.apply === undefined ? {} : { apply: o.amendment.apply }),
  };
  return runOperatorAction({
    client: o.client,
    method: "amendRun",
    runId: o.runId,
    args: [amendment],
  });
}

export function parseConcurrency(value: string | undefined): number {
  const parsed = parseIntegerOption(value, "--concurrency", {
    min: 1,
    max: 100_000,
  });
  if (parsed === undefined)
    throw new UsageError("limit requires --concurrency <n>");
  return parsed;
}

export function parseRetrySelection(flags: {
  has(flag: string): boolean;
}): "failed" | "all" {
  const failed = flags.has("failed");
  const all = flags.has("all");
  if (failed && all) throw new UsageError("use only one of --failed or --all");
  if (!failed && !all) {
    throw new UsageError(
      "retry needs an explicit selection: --failed (eligible) or --all",
    );
  }
  return all ? "all" : "failed";
}

// ------------------------------------------------------------- input helpers

/** Read a JSON payload from an inline string, a file, or stdin (`-`). */
export async function readJsonSource(options: {
  inline?: string;
  file?: string;
  readStdin: () => Promise<string>;
  readFile: (path: string) => Promise<string>;
  label: string;
}): Promise<unknown> {
  const { inline, file } = options;
  if (inline !== undefined && file !== undefined) {
    throw new UsageError(`${options.label} accepts one JSON source, not both`);
  }
  if (inline === undefined && file === undefined) {
    throw new UsageError(`${options.label} requires a JSON payload`);
  }
  const text =
    inline !== undefined
      ? inline
      : file === "-"
        ? await options.readStdin()
        : await options.readFile(file as string);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(
      `${options.label} payload is not valid JSON: ${message(error)}`,
    );
  }
}

// ------------------------------------------------------------- script naming

/**
 * The CLI's local view of a run request. `scriptDigest` and `invocationId`
 * are the provenance this module attaches; they are kept local so the shared
 * CLI request type stays untouched while core accepts them additively.
 */
type ProvenanceRunRequest = RunRequest & {
  scriptDigest?: string;
  invocationId?: string;
};

/**
 * Load a script and call it with a facade that applies the CLI's defaults.
 *
 * `--name` and the project directory are defaults, never overrides: a script
 * that sets its own name keeps it, so it can still be reused unchanged. The
 * same holds for provenance: the snapshot digest and the invocation identity
 * attached by the CLI are defaults, and a request that already carries its own
 * keeps it.
 *
 * One load produces one invocation ID. Every `flow.start()` the script makes
 * shares it, so multiple runs from a single invocation stay distinct runs with
 * shared provenance instead of being collapsed into one.
 *
 * The returned provenance records which defaults were applied.
 */
export async function runScript(options: {
  scriptPath: string;
  cwd: string;
  client: ClientLike;
  name?: string;
  load?: typeof loadScript;
  flowOptions?: FlowOptions;
  /** Invocation identity seam for tests; a fresh UUID is minted when omitted. */
  invocationId?: string;
  /** Caller-owned launch buffer, still populated when the script throws. */
  runIds?: string[];
}): Promise<{
  result: unknown;
  provenance: Record<string, unknown>;
  /** Runs started by this invocation, in launch order. */
  runIds: string[];
}> {
  const loader = options.load ?? loadScript;
  const script = await loader(options.scriptPath, options.cwd);
  const invocationId = options.invocationId ?? crypto.randomUUID();
  const digest = script.cache?.digest;
  const base = createFlow(options.client, {
    cwd: options.cwd,
    ...(options.flowOptions ?? {}),
  });
  const applied: string[] = [];
  const runIds = options.runIds ?? [];
  const flow = withRunDefaults(
    base,
    {
      ...(options.name !== undefined ? { name: options.name } : {}),
      projectDir: options.cwd,
      invocationId,
      ...(digest !== undefined ? { scriptDigest: digest } : {}),
    },
    applied,
    runIds,
  );
  const result = await script.fn(flow);
  return {
    result,
    provenance: {
      script: script.path,
      ...(digest !== undefined ? { digest } : {}),
      invocationId,
      defaults: applied,
    },
    runIds,
  };
}

function withRunDefaults(
  flow: FlowFacade,
  defaults: {
    name?: string;
    projectDir?: string;
    scriptDigest?: string;
    invocationId: string;
  },
  applied: string[],
  runIds: string[],
): FlowFacade {
  return {
    ...flow,
    async start(request: RunRequest): Promise<RunSnapshot> {
      const resolved: ProvenanceRunRequest = { ...request };
      if (
        resolved.name === undefined &&
        defaults.name !== undefined &&
        defaults.name.length > 0
      ) {
        if (!applied.includes("name")) applied.push("name");
        resolved.name = defaults.name;
      }
      if (
        resolved.projectDir === undefined &&
        defaults.projectDir !== undefined
      ) {
        if (!applied.includes("projectDir")) applied.push("projectDir");
        resolved.projectDir = defaults.projectDir;
      }
      // Provenance is sent as plain values; nothing here reads the script file
      // and no secret is added to the request or to any event.
      if (
        resolved.scriptDigest === undefined &&
        defaults.scriptDigest !== undefined
      ) {
        resolved.scriptDigest = defaults.scriptDigest;
      }
      if (resolved.invocationId === undefined) {
        resolved.invocationId = defaults.invocationId;
      }
      const snapshot = await flow.start(resolved as RunRequest);
      const id = snapshot?.id ?? snapshot?.runId;
      if (typeof id === "string" && id.length > 0 && !runIds.includes(id)) {
        runIds.push(id);
      }
      return snapshot;
    },
  };
}

// ------------------------------------------------------------ run references

export interface RunLookupSnapshot {
  id?: unknown;
  runId?: unknown;
  name?: unknown;
  projectId?: unknown;
  projectDir?: unknown;
}

export interface ResolvedRun {
  id: string;
  name?: string;
  /** True when the caller passed a display name rather than an ID. */
  byName: boolean;
}

/**
 * Resolve `run-id|name` to exactly one run.
 *
 * IDs win: an exact ID match never consults names. A name is accepted only
 * when it matches a single run; otherwise the colliding IDs are listed so the
 * operator can pick one explicitly.
 */
export function resolveRunReference(
  reference: string,
  runs: readonly RunLookupSnapshot[],
  projectId?: string,
): ResolvedRun {
  const byId = runs.find(
    (run) => run.id === reference || run.runId === reference,
  );
  if (byId !== undefined && idOfRun(byId) !== undefined) {
    return {
      id: idOfRun(byId) as string,
      ...(typeof byId.name === "string" ? { name: byId.name } : {}),
      byName: false,
    };
  }
  const candidates = runs.filter((run) => idOfRun(run) !== undefined);
  if (candidates.length === 0) {
    // An empty listing says nothing about this reference: the caller may hold
    // an id the listing cannot show, so hand it to the daemon and let core
    // answer with its own not-found error.
    return { id: reference, byName: false };
  }
  const idShaped = ID_SHAPE.test(reference);
  if (idShaped) return { id: reference, byName: false };
  const scoped =
    projectId === undefined
      ? candidates
      : candidates.filter((run) => run.projectId === projectId);
  const matches = scoped.filter((run) => run.name === reference);
  if (matches.length === 1) {
    const run = matches[0] as RunLookupSnapshot;
    return { id: idOfRun(run) as string, name: reference, byName: true };
  }
  if (matches.length > 1) {
    const ids = matches
      .map((run) => idOfRun(run))
      .filter((id): id is string => id !== undefined)
      .sort();
    throw new UsageError(
      `run name "${reference}" is ambiguous (${ids.length} runs)`,
      `pass one of the run IDs instead: ${ids.join(", ")}`,
    );
  }
  if (projectId !== undefined) {
    throw new NotFoundError(
      `run name "${reference}" was not found in project ${projectId}`,
    );
  }
  throw new NotFoundError(`run "${reference}" was not found`);
}

/**
 * Run identifiers are opaque, but the ones core mints are a lowercase prefix
 * followed by `_` (for example `run_1`). An id-shaped reference the listing
 * does not know is more likely a stale id than a display name, so it is passed
 * through and the daemon answers with the authoritative error.
 */
const ID_SHAPE = /^[a-z][a-z0-9]*_[A-Za-z0-9-]+$/u;

function idOfRun(run: RunLookupSnapshot): string | undefined {
  if (typeof run.id === "string") return run.id;
  if (typeof run.runId === "string") return run.runId;
  return undefined;
}

// ------------------------------------------------------------- inspection

export type InspectMethod = "inspect" | "logs";

/**
 * Call the daemon inspection surface. A missing method is reported as
 * unavailable instead of returning an empty page that would read as
 * "nothing failed".
 */
export async function callInspection(
  method: InspectMethod,
  client: ClientLike,
  args: Record<string, unknown>,
): Promise<unknown> {
  const fn = (client as unknown as Record<string, unknown>)[method];
  if (typeof fn !== "function") {
    throw new CliError(
      `this daemon does not expose ${method}(); inspection is unavailable`,
      {
        code: "RUNTIME",
        hint: "inspection arrives with the daemon read API; status and events still work",
      },
    );
  }
  return (fn as (args: Record<string, unknown>) => Promise<unknown>).call(
    client,
    args,
  );
}

export interface InspectRequest {
  reference?: string;
  phase?: string;
  round?: string;
  agent?: string;
  failed?: boolean;
  project?: string;
  after?: number;
  limit?: number;
  follow?: boolean;
}

export async function routeInspect(options: {
  client: ClientLike;
  request: InspectRequest;
  runs: () => Promise<readonly RunLookupSnapshot[]>;
}): Promise<unknown> {
  const request = options.request;
  const args: Record<string, unknown> = {};
  if (request.reference !== undefined) {
    const resolved = resolveRunReference(
      request.reference,
      await options.runs(),
    );
    args.runId = resolved.id;
    if (resolved.name !== undefined) args.name = resolved.name;
  }
  for (const key of ["phase", "round", "agent", "project"] as const) {
    if (request[key] !== undefined) args[key] = request[key];
  }
  if (request.failed === true) args.failed = true;
  if (request.after !== undefined) args.after = request.after;
  if (request.limit !== undefined) args.limit = request.limit;
  if (request.follow === true) args.follow = true;
  return callInspection("inspect", options.client, args);
}

export interface LogsRequest {
  reference: string;
  agent?: string;
  step?: string;
  level?: string;
  after?: number;
  limit?: number;
  follow?: boolean;
}

const LOG_LEVELS = new Set(["debug", "info", "warn", "error"]);

export async function routeLogs(options: {
  client: ClientLike;
  request: LogsRequest;
  runs: () => Promise<readonly RunLookupSnapshot[]>;
}): Promise<unknown> {
  const request = options.request;
  if (request.level !== undefined && !LOG_LEVELS.has(request.level)) {
    throw new UsageError("--level must be one of debug, info, warn, error");
  }
  checkPageLimit(request.limit);
  const resolved = resolveRunReference(request.reference, await options.runs());
  const args: Record<string, unknown> = { runId: resolved.id };
  for (const key of ["agent", "step", "level"] as const) {
    if (request[key] !== undefined) args[key] = request[key];
  }
  if (request.after !== undefined) args.after = request.after;
  if (request.limit !== undefined) args.limit = request.limit;
  if (request.follow === true) args.follow = true;
  return callInspection("logs", options.client, args);
}

export function checkPageLimit(limit: number | undefined): void {
  if (limit === undefined) return;
  if (limit < 1 || limit > 500) {
    throw new UsageError("--limit must be between 1 and 500");
  }
}

/** Parse `--limit` for read commands with the shared 1..500 bound. */
export function parsePageLimit(value: string | undefined): number | undefined {
  const limit = parseIntegerOption(value, "--limit", { min: 1, max: 500 });
  checkPageLimit(limit);
  return limit;
}

/** Normalize a `runs()` result into lookup snapshots. */
export function normalizeRuns(value: unknown): RunLookupSnapshot[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    if (Array.isArray(value.runs)) return value.runs.filter(isRecord);
    if (typeof value.id === "string" || typeof value.runId === "string") {
      return [value];
    }
    return Object.values(value).filter(isRecord);
  }
  return [];
}

/** Reject positional noise early so a command never guesses. */
export function assertPositionalCount(
  positionals: readonly string[],
  max: number,
  label: string,
): void {
  const extra = positionals[max];
  if (extra !== undefined) {
    throw new UsageError(`unexpected argument "${extra}" for ${label}`);
  }
}

export function timeoutError(what: string, ms: number): TimeoutError {
  return new TimeoutError(`timed out after ${ms}ms waiting for ${what}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

/**
 * Workflow template sources in resolution order: global first, project last,
 * so a project template overrides a global one with the same name.
 *
 * Discovery is isolated from configuration discovery on purpose: templates are
 * pure JSON data and must never pull in a project config trust decision.
 */
export function workflowTemplateSources(options: {
  cwd: string;
  home: string;
  dir?: string;
}): { tier: "project" | "global"; dir: string }[] {
  const sources: { tier: "project" | "global"; dir: string }[] = [
    { tier: "global", dir: join(options.home, "workflows") },
    { tier: "project", dir: join(options.cwd, ".agentflow", "workflows") },
  ];
  if (options.dir !== undefined) {
    sources.push({ tier: "project", dir: resolve(options.cwd, options.dir) });
  }
  return sources;
}

/** Parse `--input` as inline JSON or `@file` without touching the network. */
export async function readWorkflowInput(options: {
  value: string | undefined;
  cwd: string;
  readFile: (path: string) => Promise<string>;
  readStdin: () => Promise<string>;
}): Promise<unknown> {
  const value = options.value;
  if (value === undefined) return {};
  if (value === "-") return parseWorkflowInputJson(await options.readStdin());
  if (value.startsWith("@")) {
    return parseWorkflowInputJson(
      await options.readFile(resolve(options.cwd, value.slice(1))),
    );
  }
  return parseWorkflowInputJson(value);
}

function parseWorkflowInputJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(
      `--input is not valid JSON: ${(error as Error).message}`,
      "pass --input '<json>' or --input @params.json",
    );
  }
}

/** Only the previewed plan digest may be approved. */
export function assertApproval(
  planDigest: string,
  approve: string | undefined,
): void {
  if (approve === undefined) return;
  if (approve !== planDigest) {
    throw new CliError(`--approve digest does not match the current plan`, {
      code: "USAGE",
      hint: `the plan digest is ${planDigest}; re-run \`workflow plan\` and approve that digest`,
    });
  }
}
