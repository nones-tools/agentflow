import { Database, type SQLQueryBindings } from "bun:sqlite";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { AgentFlowError } from "./errors";
import {
  listArtifactVersions,
  type ArtifactCatalogueEntry,
} from "./artifact-history";
import { SCHEMA_VERSION, canonicalProjectId } from "./store";
import type {
  AgentStatus,
  OperationReceipt,
  PlanPhaseDescriptor,
  PlanStepDescriptor,
  RecoveryItem,
  RunPlanMetadata,
  RunStatus,
  WaveStatus,
} from "./types";

/**
 * Read-only SQLite inspection.
 *
 * The inspector opens the durable state database with `readonly`, so it never
 * creates, migrates or writes anything and works while the daemon is down or
 * running. Every query is parameterized and every list is keyset-paginated with
 * a bounded page size, so an active run cannot exceed an IPC response limit.
 * Nothing here infers a PID, a daemon generation or ownership of a live process:
 * only what AgentFlow actually persisted is reported.
 */

export const INSPECTION_SNAPSHOT_VERSION = 1;
export const INSPECTION_DEFAULT_LIMIT = 100;
export const INSPECTION_MAX_LIMIT = 500;
/** Payload bound for one page. Records past it are dropped and the cursor keeps resuming. */
export const INSPECTION_PAGE_MAX_BYTES = 256 * 1024;
/** Hard cap on exported document bytes before value-level truncation. */
export const INSPECTION_VALUE_MAX_BYTES = 2 * 1024;

export type StepKind = "agent" | "script" | "gate";

/** Every terminal step status, including the older `blocked`/`skipped` names. */
export const STEP_TERMINAL_STATUSES: readonly string[] = [
  "succeeded",
  "failed",
  "paused",
  "blocked",
  "skipped",
  "cancelled",
  "interrupted",
];

const ERROR_EVENT_FILTER =
  "(type LIKE '%.error' OR type LIKE '%.failed' OR type LIKE '%.failure' OR type IN ('error', 'failed', 'quota.exhausted'))";

const REDACTED = "[redacted]";
const SECRET_KEY =
  /(authorization|api[-_]?key|access[-_]?token|refresh[-]?token|bearer|cookie|credential|passw(or)?d|private[-_]?key|secret|session[-_]?token|client[-_]?secret)/i;
/** `token`, `auth` and `key` are secrets only as exact keys, not `tokenCount`. */
const SECRET_EXACT = /^(token|auth|key|cookie|session)$/i;

/** Project identity, mirroring `Store.getRunSnapshot`'s canonical fields. */
export interface InspectionProject {
  id?: string;
  dir?: string;
}

export interface RunHeader {
  id: string;
  name?: string;
  project: InspectionProject;
  strategy: string;
  /** Digest of the plan the run is executing, when one was persisted. */
  planDigest?: string;
  /** Highest applied plan revision; absent when no amendment was applied. */
  revision?: number;
  predecessorId?: string;
  successorId?: string;
  /** Stable lifecycle reason: the run error or a derived `stopped` marker. */
  lifecycleReason?: string;
  /** Daemon generation persisted with the run's newest event. */
  activeDaemonGeneration?: number;
  adapter: string;
  sealed: boolean;
  stopped: boolean;
  maxConcurrent?: number;
  activeTurns: number;
  turnCounts: Record<string, number>;
  createdAt: number;
  updatedAt: number;
  /** Elapsed time up to `updatedAt`; never measured from a PID. */
  elapsedMs: number;
  status: RunStatus;
}

/** Explicit terminal breakdown: current counts and a completed total. */
export interface StatusCounts {
  total: number;
  byStatus: Record<string, number>;
  /** Steps in any terminal state (see `STEP_TERMINAL_STATUSES`). */
  completed: number;
  /** Terminal steps that still block progress. */
  current: number;
  breakdown: { succeeded: number; failed: number; blocked: number };
}

export interface PhaseSummary {
  waveId: string;
  index: number;
  status: WaveStatus;
  phaseId?: string;
  startedAt?: number;
  finishedAt?: number;
  counts: StatusCounts;
}

export interface StepSummary {
  /** Stable step key: the agent id, or its persisted `stepKey`. */
  id: string;
  agentId: string;
  waveId: string;
  phaseId: string;
  kind: StepKind;
  status: AgentStatus | string;
  profileId: string;
  adapter: string;
  model?: string;
  quotaGroup: string;
  attempts: number;
  attempt?: string;
  reason?: string;
  blocker?: string;
  session?: string;
  turns: number;
  reusedFrom?: string;
  startedAt?: number;
  finishedAt?: number;
  counts: StatusCounts;
}

export interface InspectionSummary {
  status: RunStatus;
  run: { status: RunStatus; decided: boolean };
  waves: StatusCounts & { byStatus: Record<string, number> };
  agents: StatusCounts & { byStatus: Record<string, number> };
  /** Steps (agent rows) broken down by status. */
  steps: StatusCounts;
  /** Waves broken down by status, kept alongside `waves.byStatus`. */
  byWaveStatus: Record<string, number>;
  byAgentStatus: Record<string, number>;
  events: number;
  lastEventAt?: number;
  recovery: RecoveryItem[];
  operations: OperationReceipt[];
}

export interface InspectionPage {
  snapshotVersion: number;
  readOnly: true;
  mode: "snapshot" | "runs";
  at: number;
  limit: number;
  /** True when the page stopped before its limit because of the byte cap. */
  truncated: boolean;
  /** Resume token for the next page; null when this page is the last. */
  nextCursor: string | null;
  /** Highest sequence/created-at observed, for follow reconnects. */
  highWaterMark: number;
  summary?: InspectionSummary;
  header?: RunHeader;
  phases?: PhaseSummary[];
  steps?: StepSummary[];
  artifacts?: Array<{
    id: string;
    type: string;
    state: string;
    required: boolean;
  }>;
  artifactVersions?: ArtifactCatalogueEntry[];
  history?: {
    provider: string;
    sessionId: string;
    status: string;
    capturedAt: number;
    records: { seq: number; data: unknown }[];
  };
  runs?: RunListItem[];
}

export interface RunListItem {
  id: string;
  name?: string;
  status: RunStatus;
  project: InspectionProject;
  strategy: string;
  createdAt: number;
  updatedAt: number;
}

export interface InspectOptions {
  /** Run id, or a display name (newest run wins when names repeat). */
  selector?: string;
  /** Canonical project directory or id used to resolve a selector. */
  project?: string;
  /** Only runs recorded for this project. */
  projectOnly?: string;
  phase?: string;
  round?: number;
  agent?: string;
  failed?: boolean;
  /** Resume from a previous page's `nextCursor`. */
  after?: string;
  limit?: number;
}

export interface LogRecord {
  seq: number;
  runId: string;
  at: number;
  level: string;
  type: string;
  waveId?: string;
  agentId?: string;
  /** Non-agent step selected from the event payload, when recorded. */
  stepId?: string;
  /** Immutable step attempt selected from the event payload, when recorded. */
  attemptId?: string;
  data?: unknown;
  /** Explicit data states so a missing body never reads as success. */
  state: "included" | "redacted" | "truncated" | "omitted";
  omitted?: string;
  /** Stable failure code for error records. */
  code?: string;
  /** Safe one-line summary for error records. */
  summary?: string;
}

export type LogsScope = "run" | "invocation" | "step";

/** The durable identity behind `logs <attempt-id>`. */
export interface StepAttemptScope {
  attemptId: string;
  waveId: string;
  stepId: string;
  kind: StepKind;
  status: string;
}

export interface LogsPage {
  snapshotVersion: number;
  readOnly: true;
  /** How the reference was resolved: a run, a script invocation or a step attempt. */
  scope: LogsScope;
  runId: string;
  /** All runs covered by an invocation page; one run for a run or attempt page. */
  runIds: string[];
  /** Present when the page was resolved from a script invocation ID. */
  invocationId?: string;
  /** Present when the page was resolved from a non-agent step attempt ID. */
  step?: StepAttemptScope;
  limit: number;
  truncated: boolean;
  nextCursor: string | null;
  highWaterMark: number;
  /** True when the cursor is past everything persisted in this scope. */
  atEnd: boolean;
  records: LogRecord[];
  /** Non-fatal projection problems (undecodable payloads, dropped bytes). */
  projectionErrors: string[];
}

export interface ReadLogsOptions {
  after?: string;
  limit?: number;
  agent?: string;
  step?: string;
  level?: string;
  /** Only error/failure events (stable code + summary). */
  errorsOnly?: boolean;
}

const SUPPORTED_SCHEMA_VERSION = SCHEMA_VERSION;

interface DbRow {
  [key: string]: unknown;
}

interface CursorShape {
  v: 1;
  k: "runs" | "steps" | "logs";
  id?: string;
  createdAt?: number;
  seq?: number;
}

/** The resolved reference behind one `logs` page. */
interface LogScope {
  mode: LogsScope;
  /** The exact reference the caller supplied, echoed when no run id exists. */
  selector: string;
  runIds: string[];
  invocationId?: string;
  step?: StepAttemptScope;
}

/**
 * A non-agent step event belongs to one attempt only when its payload carries
 * that attempt identity. Older events without the field stay untagged instead
 * of being attributed to an attempt that may not have produced them.
 */
function attemptEventMatches(
  row: { wave_id: string | null; data_json: string | null },
  step: StepAttemptScope,
): boolean {
  if (row.wave_id !== null && row.wave_id !== step.waveId) return false;
  const data = parseJson(row.data_json);
  if (!isPlainObject(data)) return false;
  if (typeof data.attemptId !== "string") return false;
  if (data.attemptId !== step.attemptId) return false;
  return typeof data.stepId !== "string" || data.stepId === step.stepId;
}

/**
 * Encode a resumable cursor. Human-readable mode prints it too, so machines can
 * always resume from the last delivered record.
 */
export function encodeCursor(cursor: Omit<CursorShape, "v">): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor })).toString("base64url");
}

export function decodeCursor(
  value: string | undefined,
  kind: CursorShape["k"],
): CursorShape | undefined {
  if (value === undefined || value.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new AgentFlowError("validation", `invalid ${kind} cursor`, {
      cursor: value,
    });
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as CursorShape).v !== 1 ||
    (parsed as CursorShape).k !== kind
  ) {
    throw new AgentFlowError("validation", `invalid ${kind} cursor`, {
      cursor: value,
    });
  }
  const cursor = parsed as CursorShape;
  if (kind === "logs") {
    if (typeof cursor.seq !== "number" || !Number.isSafeInteger(cursor.seq)) {
      throw new AgentFlowError("validation", `invalid ${kind} cursor`, {
        cursor: value,
      });
    }
  } else if (
    typeof cursor.id !== "string" ||
    typeof cursor.createdAt !== "number" ||
    !Number.isSafeInteger(cursor.createdAt) ||
    cursor.createdAt < 0
  ) {
    throw new AgentFlowError("validation", `invalid ${kind} cursor`, {
      cursor: value,
    });
  }
  return cursor;
}

function boundedLimit(value: number | undefined): number {
  if (value === undefined) return INSPECTION_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new AgentFlowError("validation", "limit must be a positive integer");
  }
  return Math.min(value, INSPECTION_MAX_LIMIT);
}

/**
 * Structural redaction for persisted payloads: obvious credential keys are
 * replaced, strings are capped and deep/oversized values become explicit
 * truncation markers instead of unbounded dumps.
 */
export function redactValue(
  value: unknown,
  maxBytes = INSPECTION_VALUE_MAX_BYTES,
): { value: unknown; state: LogRecord["state"]; omitted?: string } {
  let state: LogRecord["state"] = "included";
  const seen = new WeakSet<object>();
  const walk = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) return input;
    const kind = typeof input;
    if (kind === "string") {
      const text = input as string;
      if (Buffer.byteLength(text) > maxBytes) {
        state = state === "redacted" ? state : "truncated";
        const cut = Buffer.from(text).subarray(0, maxBytes).toString("utf8");
        return `${cut}…[truncated ${Buffer.byteLength(text) - maxBytes} bytes]`;
      }
      return text;
    }
    if (kind === "number" || kind === "boolean") return input;
    if (kind !== "object") return String(input);
    if (depth > 6) {
      state = "truncated";
      return "[truncated: depth]";
    }
    const object = input as object;
    if (seen.has(object)) {
      state = "truncated";
      return "[truncated: cycle]";
    }
    seen.add(object);
    try {
      if (Array.isArray(object)) {
        if (object.length > 50) {
          state = "truncated";
          return [
            ...object.slice(0, 50).map((entry) => walk(entry, depth + 1)),
            `[truncated ${object.length - 50} elements]`,
          ];
        }
        return object.map((entry) => walk(entry, depth + 1));
      }
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(object)) {
        if (SECRET_KEY.test(key) || SECRET_EXACT.test(key)) {
          state = state === "truncated" ? state : "redacted";
          result[key] = REDACTED;
          continue;
        }
        result[key] = walk(entry, depth + 1);
      }
      return result;
    } finally {
      seen.delete(object);
    }
  };
  const projected = walk(value, 0);
  return { value: projected, state };
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "");
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyCounts(keys: readonly string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const key of keys) result[key] = 0;
  return result;
}

/**
 * Canonical project identity for display. The persisted `project_dir` is
 * normalized the same way `canonicalProjectId` normalizes it, so a legacy row
 * that stored `/work/app/../app` reads back as `/work/app`; when the directory
 * cannot be normalized the persisted value is reported unchanged. Only stored
 * values are used, so nothing is invented for a run that never recorded a
 * project.
 */
function projectIdentity(
  projectId: string | null,
  projectDir: string | null,
): InspectionProject {
  let dir: string | undefined;
  if (projectDir !== null) {
    try {
      dir = canonicalProjectId(projectDir);
    } catch {
      dir = projectDir;
    }
  }
  const id =
    projectId !== null
      ? projectId
      : dir === undefined
        ? undefined
        : canonicalProjectId(dir);
  return {
    ...(id === undefined ? {} : { id }),
    ...(dir === undefined ? {} : { dir }),
  };
}

function statusCounts(
  rows: readonly { status: string }[],
  keys: readonly string[],
): StatusCounts & { byStatus: Record<string, number> } {
  const byStatus = emptyCounts(keys);
  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }
  let completed = 0;
  for (const status of STEP_TERMINAL_STATUSES) {
    completed += byStatus[status] ?? 0;
  }
  return {
    total: rows.length,
    byStatus,
    completed,
    current: (byStatus.failed ?? 0) + (byStatus.blocked ?? 0),
    breakdown: {
      succeeded: byStatus.succeeded ?? 0,
      failed: byStatus.failed ?? 0,
      blocked: byStatus.blocked ?? 0,
    },
  };
}

/** One read-only connection; close it when the read is complete. */
export class InspectionReader {
  private readonly db: Database;
  private readonly path: string;
  readonly readOnly = true;

  constructor(path: string) {
    this.path = path;
    let info;
    try {
      info = statSync(path);
    } catch {
      throw new AgentFlowError(
        "not_found",
        `no AgentFlow state database at ${path}`,
        { path },
      );
    }
    if (!info.isFile()) {
      throw new AgentFlowError(
        "not_found",
        `AgentFlow state path is not a file: ${path}`,
        { path },
      );
    }
    try {
      this.db = new Database(path, { readonly: true });
    } catch (error) {
      throw new AgentFlowError(
        "internal",
        `cannot open the state database read-only: ${error instanceof Error ? error.message : String(error)}`,
        { path },
      );
    }
    // Owner-only path: a state database readable by anyone else is refused so
    // inspection never becomes a way around the private store.
    const mode = info.mode & 0o777;
    if (typeof process.getuid === "function") {
      if (
        (info.uid !== process.getuid() && info.uid !== 0) ||
        (mode & 0o077) !== 0
      ) {
        this.db.close();
        throw new AgentFlowError(
          "validation",
          `refusing to inspect ${basename(path)}: it is not an owner-only state database`,
          { path, mode: mode.toString(8) },
        );
      }
    }
    try {
      const row = this.db
        .query<{ user_version: number }, SQLQueryBindings[]>(
          "PRAGMA user_version",
        )
        .get();
      const version = row?.user_version ?? 0;
      if (version > SUPPORTED_SCHEMA_VERSION) {
        throw new AgentFlowError(
          "conflict",
          `state database schema version ${version} is newer than the supported version ${SUPPORTED_SCHEMA_VERSION}`,
          {
            stateSchemaVersion: version,
            supportedSchemaVersion: SUPPORTED_SCHEMA_VERSION,
          },
        );
      }
    } catch (error) {
      this.db.close();
      if (error instanceof AgentFlowError) throw error;
      throw new AgentFlowError(
        "internal",
        `cannot read the state database: ${error instanceof Error ? error.message : String(error)}`,
        { path },
      );
    }
  }

  close(): void {
    this.db.close();
  }

  get databasePath(): string {
    return this.path;
  }

  /**
   * True when an optional table exists. Additive schema steps and older
   * projections may omit a table; a read of it then reports nothing instead of
   * failing the whole inspection.
   */
  private hasTable(table: string): boolean {
    return (
      this.one(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
        table,
      ) !== undefined
    );
  }

  /** Additive columns are probed so an older, un-migrated file stays readable. */
  private hasColumn(table: string, column: string): boolean {
    return this.all<{ name: string }>(`PRAGMA table_info("${table}")`).some(
      (row) => row.name === column,
    );
  }

  private all<T extends DbRow>(
    sql: string,
    ...params: SQLQueryBindings[]
  ): T[] {
    return this.db.query<T, SQLQueryBindings[]>(sql).all(...params);
  }

  private one<T extends DbRow>(
    sql: string,
    ...params: SQLQueryBindings[]
  ): T | undefined {
    return (
      (this.db.query<T, SQLQueryBindings[]>(sql).get(...params) as T | null) ??
      undefined
    );
  }

  /** One consistent snapshot: lists and headers come from the same read txn. */
  private consistent<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      return fn();
    } finally {
      this.db.exec("COMMIT");
    }
  }

  // ------------------------------------------------------------- resolution

  /** Resolve a run id — or, failing that, a name — to its durable id. */
  resolveRun(
    selector: string,
    project?: string,
  ): { id: string; name: string | null } {
    if (typeof selector !== "string" || selector.trim() === "") {
      throw new AgentFlowError("validation", "a run id or name is required");
    }
    const projectId =
      project === undefined ? undefined : canonicalProjectId(project);
    const byId =
      projectId === undefined
        ? this.one<{ id: string; name: string | null }>(
            "SELECT id, name FROM runs WHERE id = ?",
            selector,
          )
        : this.one<{ id: string; name: string | null }>(
            "SELECT id, name FROM runs WHERE id = ? AND (project_id = ? OR project_dir = ?)",
            selector,
            projectId,
            projectId,
          );
    if (byId !== undefined) return byId;
    const byName =
      projectId === undefined
        ? this.one<{ id: string; name: string | null }>(
            "SELECT id, name FROM runs WHERE name = ? ORDER BY created_at DESC, id DESC LIMIT 1",
            selector,
          )
        : this.one<{ id: string; name: string | null }>(
            "SELECT id, name FROM runs WHERE name = ? AND (project_id = ? OR project_dir = ?) ORDER BY created_at DESC, id DESC LIMIT 1",
            selector,
            projectId,
            projectId,
          );
    if (byName !== undefined) return byName;
    throw new AgentFlowError(
      "not_found",
      `no run matches ${JSON.stringify(selector)}`,
      {
        selector,
        ...(projectId === undefined ? {} : { project: projectId }),
      },
    );
  }

  /** Run summary plus optional step drill-down; never requires a daemon. */
  inspect(options: InspectOptions = {}): InspectionPage {
    const limit = boundedLimit(options.limit);
    const cursor = decodeCursor(
      options.after,
      options.selector ? "steps" : "runs",
    );
    return this.consistent(() =>
      options.selector === undefined || options.selector === ""
        ? this.listRunsPage(options, limit, cursor)
        : this.runPage(options, limit, cursor),
    );
  }

  private listRunsPage(
    options: InspectOptions,
    limit: number,
    cursor: CursorShape | undefined,
  ): InspectionPage {
    const at = Date.now();
    const params: SQLQueryBindings[] = [];
    let where = "1 = 1";
    if (options.projectOnly !== undefined) {
      const projectId = canonicalProjectId(options.projectOnly);
      where += " AND (project_id = ? OR project_dir = ?)";
      params.push(projectId, projectId);
    }
    if (cursor?.id !== undefined && cursor.createdAt !== undefined) {
      where += " AND (created_at < ? OR (created_at = ? AND id < ?))";
      params.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    const rows = this.all<{
      id: string;
      name: string | null;
      status: RunStatus;
      project_id: string | null;
      project_dir: string | null;
      strategy: string;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, name, status, project_id, project_dir, strategy, created_at, updated_at
       FROM runs WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const page = this.boundRecords(
      rows.map((row) => ({
        id: row.id,
        ...(row.name === null ? {} : { name: row.name }),
        status: row.status,
        project: projectIdentity(row.project_id, row.project_dir),
        strategy: row.strategy,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      limit,
    );
    const last = page.records[page.records.length - 1];
    const hasMore = page.records.length < limit ? false : rows.length > limit;
    return {
      snapshotVersion: INSPECTION_SNAPSHOT_VERSION,
      readOnly: true,
      mode: "runs",
      at,
      limit,
      truncated: page.truncated,
      nextCursor:
        hasMore && last !== undefined
          ? encodeCursor({ k: "runs", id: last.id, createdAt: last.createdAt })
          : null,
      highWaterMark: rows[0]?.created_at ?? cursor?.createdAt ?? 0,
      runs: page.records,
    };
  }

  private runPage(
    options: InspectOptions,
    limit: number,
    cursor: CursorShape | undefined,
  ): InspectionPage {
    const at = Date.now();
    const run = this.resolveRun(options.selector as string, options.project);
    const runId = run.id;

    const runRow = this.one<{
      id: string;
      name: string | null;
      project_id: string | null;
      project_dir: string | null;
      strategy: string;
      status: RunStatus;
      error: string | null;
      stopped: number;
      sealed: number;
      adapter: string;
      max_concurrent: number | null;
      predecessor_id: string | null;
      successor_id: string | null;
      plan_digest: string | null;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, name, project_id, project_dir, strategy, status, error, stopped, sealed,
              adapter, max_concurrent, predecessor_id, successor_id, plan_digest,
              created_at, updated_at
       FROM runs WHERE id = ?`,
      runId,
    );
    if (runRow === undefined) {
      throw new AgentFlowError("not_found", `no run ${runId}`);
    }

    const planMeta = this.hasTable("plan_meta")
      ? this.one<{ revision: number; meta_json: string }>(
          "SELECT revision, meta_json FROM plan_meta WHERE run_id = ? ORDER BY revision DESC LIMIT 1",
          runId,
        )
      : undefined;
    const plan = parseJson(planMeta?.meta_json) as RunPlanMetadata | undefined;
    const planSteps = new Map<string, PlanStepDescriptor>(
      (isPlainObject(plan) && Array.isArray(plan.steps) ? plan.steps : []).map(
        (step: PlanStepDescriptor) => [step.id, step] as const,
      ),
    );
    const planPhases = new Map<string, PlanPhaseDescriptor>(
      (isPlainObject(plan) && Array.isArray(plan.phases)
        ? plan.phases
        : []
      ).map((phase: PlanPhaseDescriptor) => [phase.id, phase] as const),
    );

    const waves = this.all<{
      id: string;
      idx: number;
      status: WaveStatus;
      phase_id: string | null;
      started_at: number | null;
      finished_at: number | null;
    }>(
      "SELECT id, idx, status, phase_id, started_at, finished_at FROM waves WHERE run_id = ? ORDER BY idx ASC",
      runId,
    );

    const agentRows = this.all<{
      id: string;
      wave_id: string;
      spec_json: string;
      profile_id: string;
      profile_json: string;
      adapter: string;
      status: string;
      session_id: string | null;
      turns: number;
      error: string | null;
      result_json: string | null;
      created_at: number;
      started_at: number | null;
      finished_at: number | null;
      step_key: string | null;
      step_kind: string | null;
      attempts: number | null;
      blocker: string | null;
      reused_from: string | null;
    }>(
      `SELECT id, wave_id, spec_json, profile_id, profile_json, adapter, status, session_id,
              turns, error, result_json, created_at, started_at, finished_at, step_key,
              step_kind, attempts, blocker, reused_from
       FROM agents WHERE run_id = ? ORDER BY wave_id ASC, created_at ASC, id ASC`,
      runId,
    );

    const turnCounts = emptyCounts([
      "admitted",
      "running",
      "succeeded",
      "failed",
      "interrupted",
      "rate_limited",
      "cancelled",
    ]);
    let turnTotal = 0;
    let activeTurns = 0;
    for (const row of this.all<{ state: string; count: number }>(
      "SELECT state, COUNT(*) AS count FROM turns WHERE run_id = ? GROUP BY state",
      runId,
    )) {
      turnCounts[row.state] = (turnCounts[row.state] ?? 0) + row.count;
      turnTotal += row.count;
      if (row.state === "admitted" || row.state === "running")
        activeTurns += row.count;
    }

    // Last-resort per-step reason from the step's own durable error/failure
    // events; the newest such event for an agent wins.
    const stepErrorReason = new Map<string, string>();
    for (const row of this.all<{ agent_id: string; data_json: string | null }>(
      `SELECT agent_id, data_json FROM events
       WHERE run_id = ? AND agent_id IS NOT NULL AND ${ERROR_EVENT_FILTER}
       ORDER BY seq ASC`,
      runId,
    )) {
      const data = parseJson(row.data_json);
      if (!isPlainObject(data)) continue;
      const text =
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : typeof data.reason === "string"
              ? data.reason
              : undefined;
      if (text !== undefined) stepErrorReason.set(row.agent_id, text);
    }

    const steps: StepSummary[] = agentRows.map((row) => {
      const waveIndex = waves.findIndex((wave) => wave.id === row.wave_id);
      const wave = waves[waveIndex];
      const spec = parseJson(row.spec_json);
      const profile = parseJson(row.profile_json);
      const result = parseJson(row.result_json);
      const model =
        isPlainObject(spec) && typeof spec.model === "string"
          ? spec.model
          : isPlainObject(profile) && typeof profile.model === "string"
            ? profile.model
            : planSteps.get(row.step_key ?? row.id)?.model;
      const quotaGroup =
        isPlainObject(profile) && typeof profile.quotaGroup === "string"
          ? profile.quotaGroup
          : "default";
      // The durable `agents` row is authoritative for why a step stopped: a
      // blocker, then the persisted result reason (how the engine records a
      // failure), then the row error. A step's own persisted error/failure
      // event is only consulted when the row itself carries no failure text.
      const reason =
        row.blocker ??
        (isPlainObject(result) && typeof result.reason === "string"
          ? result.reason
          : undefined) ??
        row.error ??
        stepErrorReason.get(row.id);
      const kind: StepKind =
        row.step_kind === "script" || row.step_kind === "gate"
          ? row.step_kind
          : "agent";
      return {
        id: row.step_key ?? row.id,
        agentId: row.id,
        waveId: row.wave_id,
        phaseId:
          wave?.phase_id ?? planSteps.get(row.id)?.phaseId ?? row.wave_id,
        kind,
        status: row.status,
        profileId: row.profile_id,
        adapter: row.adapter,
        ...(model === undefined ? {} : { model }),
        quotaGroup,
        attempts: row.attempts ?? 0,
        reason,
        ...(row.session_id === null ? {} : { session: row.session_id }),
        turns: row.turns,
        ...(row.reused_from === null ? {} : { reusedFrom: row.reused_from }),
        ...(row.started_at === null ? {} : { startedAt: row.started_at }),
        ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
        // One agent row is one persisted attempt. `attempts` is the retry count
        // AgentFlow stored, so it is never replaced by an invented id.
        counts: (() => {
          const counts = statusCounts(
            [{ status: row.status }],
            voiceKeys(kind),
          );
          return {
            total: counts.total,
            byStatus: counts.byStatus,
            completed: counts.completed,
            current: counts.current,
            breakdown: counts.breakdown,
          };
        })(),
      };
    });

    if (this.hasTable("plan_steps")) {
      const handled = this.all<{
        step_id: string;
        wave_id: string;
        kind: "script" | "gate";
        handler: string;
        handler_version: string;
        status: string;
        error: string | null;
        reason: string | null;
        attempt_id: string;
        started_at: number;
        finished_at: number | null;
      }>(
        "SELECT step_id,wave_id,kind,handler,handler_version,status,error,reason,attempt_id,started_at,finished_at FROM plan_steps WHERE run_id = ?",
        runId,
      );
      for (const step of handled) {
        const wave = waves.find((entry) => entry.id === step.wave_id);
        steps.push({
          id: step.step_id,
          agentId: `${step.wave_id}/${step.step_id}`,
          waveId: step.wave_id,
          phaseId:
            wave?.phase_id ?? planPhases.get(step.wave_id)?.id ?? step.wave_id,
          kind: step.kind,
          status: step.status,
          profileId: `${step.handler}@${step.handler_version}`,
          adapter: "local",
          quotaGroup: "",
          turns: 0,
          attempts: 1,
          attempt: step.attempt_id,
          reason: step.error ?? step.reason ?? undefined,
          startedAt: step.started_at,
          finishedAt: step.finished_at ?? undefined,
          counts: statusCounts([{ status: step.status }], voiceKeys(step.kind)),
        });
      }
    }

    const filteredSteps = steps.filter((step) => {
      if (options.failed === true && !isProblemStatus(step.status))
        return false;
      if (
        options.agent !== undefined &&
        step.agentId !== options.agent &&
        step.id !== options.agent
      ) {
        return false;
      }
      if (
        options.phase !== undefined &&
        step.phaseId !== options.phase &&
        step.waveId !== options.phase
      ) {
        return false;
      }
      if (options.round !== undefined) {
        const phase = planPhases.get(step.waveId);
        if (
          phase === undefined ||
          phase.waveIds.indexOf(step.waveId) !== options.round
        )
          return false;
      }
      return true;
    });
    filteredSteps.sort((a, b) => {
      const left = waves.find((wave) => wave.id === a.waveId)?.idx ?? 0;
      const right = waves.find((wave) => wave.id === b.waveId)?.idx ?? 0;
      if (left !== right) return left - right;
      return a.agentId.localeCompare(b.agentId);
    });

    const phases: PhaseSummary[] = waves
      .filter(
        (wave) =>
          options.phase === undefined ||
          wave.id === options.phase ||
          wave.phase_id === options.phase,
      )
      .map((wave) => {
        const phaseId = wave.phase_id ?? planPhases.get(wave.id)?.id ?? wave.id;
        const members = steps.filter((step) => step.waveId === wave.id);
        const counts = statusCounts(members, [
          "pending",
          "running",
          "succeeded",
          "failed",
          "interrupted",
          "cancelled",
          "paused",
          "blocked",
          "skipped",
        ]);
        return {
          waveId: wave.id,
          index: wave.idx,
          status: wave.status,
          phaseId,
          ...(wave.started_at === null ? {} : { startedAt: wave.started_at }),
          ...(wave.finished_at === null
            ? {}
            : { finishedAt: wave.finished_at }),
          counts: {
            total: counts.total,
            byStatus: counts.byStatus,
            completed: counts.completed,
            current: counts.current,
            breakdown: counts.breakdown,
          },
        };
      });

    const lastEvent = this.one<{
      seq: number;
      daemon: number | null;
      at: number;
    }>(
      "SELECT seq, daemon, at FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1",
      runId,
    );
    const eventCount =
      this.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM events WHERE run_id = ?",
        runId,
      )?.count ?? 0;

    const lifecycleReason =
      runRow.error ??
      (runRow.stopped === 1 ? "stopped by operator" : undefined);
    const summary: InspectionSummary = {
      status: runRow.status,
      run: {
        status: runRow.status,
        decided:
          runRow.status === "completed" ||
          runRow.status === "failed" ||
          runRow.status === "cancelled",
      },
      waves: (() => {
        const counts = statusCounts(waves, [
          "pending",
          "running",
          "paused",
          "completed",
          "failed",
          "blocked",
          "cancelled",
        ]);
        return counts;
      })(),
      agents: (() => {
        const counts = statusCounts(agentRows, [
          "pending",
          "running",
          "paused",
          "succeeded",
          "failed",
          "interrupted",
          "cancelled",
        ]);
        return counts;
      })(),
      steps: (() => {
        const counts = statusCounts(steps, [
          "pending",
          "running",
          "paused",
          "succeeded",
          "failed",
          "interrupted",
          "cancelled",
          "blocked",
          "skipped",
        ]);
        return {
          total: counts.total,
          byStatus: counts.byStatus,
          completed: counts.completed,
          current: counts.current,
          breakdown: counts.breakdown,
        };
      })(),
      byWaveStatus: statusCounts(waves, []).byStatus,
      byAgentStatus: statusCounts(agentRows, []).byStatus,
      events: eventCount,
      ...(lastEvent === undefined ? {} : { lastEventAt: lastEvent.at }),
      recovery: this.recoveryItems(runId),
      operations: this.operationReceipts(runId),
    };

    const startAfter = cursor;
    const stepsAfter =
      startAfter?.id === undefined || startAfter.createdAt === undefined
        ? filteredSteps
        : filteredSteps.filter((step) => {
            const waveIndex =
              waves.find((wave) => wave.id === step.waveId)?.idx ?? 0;
            const key = startAfter.createdAt as number;
            if (waveIndex !== key) return waveIndex > key;
            return step.agentId.localeCompare(startAfter.id as string) > 0;
          });
    const stepPage = this.boundRecords(stepsAfter, limit);
    const lastStep = stepPage.records[stepPage.records.length - 1];
    const moreSteps = stepPage.records.length < stepsAfter.length;

    const artifacts = this.all<{
      id: string;
      declaration_json: string;
      state: string;
    }>(
      "SELECT id, declaration_json, state FROM artifacts WHERE run_id = ? ORDER BY id ASC",
      runId,
    ).map((row) => {
      const declaration = parseJson(row.declaration_json);
      return {
        id: row.id,
        type:
          isPlainObject(declaration) && typeof declaration.type === "string"
            ? declaration.type
            : "text",
        state: row.state,
        required: isPlainObject(declaration) && declaration.required === true,
      };
    });

    const header: RunHeader = {
      id: runRow.id,
      ...(runRow.name === null ? {} : { name: runRow.name }),
      project: projectIdentity(runRow.project_id, runRow.project_dir),
      strategy: runRow.strategy,
      ...(runRow.plan_digest === null
        ? {}
        : { planDigest: runRow.plan_digest }),
      ...(planMeta === undefined ? {} : { revision: planMeta.revision }),
      ...(runRow.predecessor_id === null
        ? {}
        : { predecessorId: runRow.predecessor_id }),
      ...(runRow.successor_id === null
        ? {}
        : { successorId: runRow.successor_id }),
      ...(lifecycleReason === undefined ? {} : { lifecycleReason }),
      ...(lastEvent?.daemon === null || lastEvent === undefined
        ? {}
        : { activeDaemonGeneration: lastEvent.daemon }),
      adapter: runRow.adapter,
      sealed: runRow.sealed === 1,
      stopped: runRow.stopped === 1,
      ...(runRow.max_concurrent === null
        ? {}
        : { maxConcurrent: runRow.max_concurrent }),
      activeTurns,
      turnCounts: { ...turnCounts, total: turnTotal },
      createdAt: runRow.created_at,
      updatedAt: runRow.updated_at,
      elapsedMs: Math.max(0, runRow.updated_at - runRow.created_at),
      status: runRow.status,
    };

    const selectedAgent =
      options.agent === undefined
        ? undefined
        : agentRows.find(
            (agent) =>
              agent.id === options.agent || agent.step_key === options.agent,
          );
    const history = selectedAgent?.session_id
      ? this.providerHistory(
          selectedAgent.adapter,
          selectedAgent.session_id,
          limit,
        )
      : undefined;

    return {
      snapshotVersion: INSPECTION_SNAPSHOT_VERSION,
      readOnly: true,
      mode: "snapshot",
      at,
      limit,
      truncated: stepPage.truncated,
      nextCursor:
        moreSteps && lastStep !== undefined
          ? encodeCursor({
              k: "steps",
              id: lastStep.agentId,
              createdAt:
                waves.find((wave) => wave.id === lastStep.waveId)?.idx ?? 0,
            })
          : null,
      highWaterMark: lastEvent?.seq ?? 0,
      summary,
      header,
      phases,
      steps: stepPage.records,
      artifacts,
      ...(history === undefined ? {} : { history }),
      ...(this.hasTable("artifact_versions")
        ? { artifactVersions: listArtifactVersions(this.db, runId, { limit }) }
        : {}),
    };
  }

  private providerHistory(
    provider: string,
    sessionId: string,
    limit: number,
  ): InspectionPage["history"] {
    if (!this.hasTable("provider_history_sessions")) return undefined;
    const session = this.one<{ status: string; captured_at: number }>(
      "SELECT status, captured_at FROM provider_history_sessions WHERE provider = ? AND provider_session_id = ?",
      provider,
      sessionId,
    );
    if (!session) return undefined;
    const rows = this.all<{ seq: number; record_json: string }>(
      "SELECT seq, record_json FROM provider_history_records WHERE provider = ? AND provider_session_id = ? ORDER BY seq DESC LIMIT ?",
      provider,
      sessionId,
      Math.min(20, limit),
    );
    return {
      provider,
      sessionId,
      status: session.status,
      capturedAt: session.captured_at,
      records: rows.reverse().map(({ seq, record_json }) => ({
        seq,
        data: redactValue(parseJson(record_json)),
      })),
    };
  }

  private recoveryItems(runId: string): RecoveryItem[] {
    if (!this.hasTable("run_recovery")) return [];
    return this.all<{
      seq: number;
      wave_id: string | null;
      agent_id: string | null;
      attempt_id: string | null;
      daemon: number;
      action: RecoveryItem["action"];
      reason: string;
      blocker: string | null;
      at: number;
    }>(
      "SELECT seq, wave_id, agent_id, attempt_id, daemon, action, reason, blocker, at FROM run_recovery WHERE run_id = ? ORDER BY seq ASC",
      runId,
    ).map((row) => ({
      runId,
      seq: row.seq,
      ...(row.wave_id === null ? {} : { waveId: row.wave_id }),
      ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
      ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }),
      daemon: row.daemon,
      action: row.action,
      reason: row.reason,
      ...(row.blocker === null ? {} : { blocker: row.blocker }),
      at: row.at,
    }));
  }

  private operationReceipts(runId: string): OperationReceipt[] {
    if (!this.hasTable("operations")) return [];
    return this.all<{
      id: string;
      kind: string;
      actor: string;
      reason: string | null;
      old_json: string | null;
      new_json: string | null;
      at: number;
    }>(
      "SELECT id, kind, actor, reason, old_json, new_json, at FROM operations WHERE run_id = ? ORDER BY at ASC, id ASC",
      runId,
    ).map((row) => ({
      id: row.id,
      runId,
      kind: row.kind as OperationReceipt["kind"],
      actor: row.actor,
      ...(row.reason === null ? {} : { reason: row.reason }),
      at: row.at,
      ...(row.old_json === null
        ? {}
        : { oldValue: redactValue(parseJson(row.old_json)).value }),
      ...(row.new_json === null
        ? {}
        : { newValue: redactValue(parseJson(row.new_json)).value }),
      duplicate: false,
    }));
  }

  private boundRecords<T>(
    records: T[],
    limit: number,
  ): { records: T[]; truncated: boolean } {
    const out: T[] = [];
    let bytes = 0;
    let truncated = false;
    for (const record of records) {
      if (out.length >= limit) break;
      const size = byteLength(record);
      if (out.length > 0 && bytes + size > INSPECTION_PAGE_MAX_BYTES) {
        truncated = true;
        break;
      }
      out.push(record);
      bytes += size;
    }
    return { records: out, truncated };
  }

  // ------------------------------------------------------------------ logs

  /**
   * Bounded, redacted diagnostic records for one run, one script invocation or
   * one non-agent step attempt. `after` is an opaque cursor wrapping the stable
   * global event `seq`, so a truncated page always resumes from the last
   * delivered (or skipped) record without duplicates or gaps.
   *
   * Legacy resolution is unchanged: an exact run id wins, then a display name.
   * Only when neither matches does the reference resolve to a script invocation
   * (every run it started, ordered by the global event sequence) or to a
   * `plan_steps.attempt_id` (only events that carry that attempt identity).
   */
  readRunLogs(runRef: string, options: ReadLogsOptions = {}): LogsPage {
    const limit = boundedLimit(options.limit);
    const cursor = decodeCursor(options.after, "logs");
    const scope = this.resolveLogScope(runRef);
    return this.consistent(() =>
      this.readLogsPage(scope, options, limit, cursor),
    );
  }

  private resolveLogScope(selector: string): LogScope {
    if (typeof selector !== "string" || selector.trim() === "") {
      throw new AgentFlowError(
        "validation",
        "a run id, name, invocation id or step attempt id is required",
      );
    }
    const byId = this.one<{ id: string }>(
      "SELECT id FROM runs WHERE id = ?",
      selector,
    );
    if (byId !== undefined) {
      return { mode: "run", selector, runIds: [byId.id] };
    }
    if (this.hasColumn("runs", "name")) {
      const byName = this.one<{ id: string }>(
        "SELECT id FROM runs WHERE name = ? ORDER BY created_at DESC, id DESC LIMIT 1",
        selector,
      );
      if (byName !== undefined) {
        return { mode: "run", selector, runIds: [byName.id] };
      }
    }
    if (this.hasColumn("runs", "invocation_id")) {
      const runs = this.all<{ id: string }>(
        "SELECT id FROM runs WHERE invocation_id = ? ORDER BY created_at ASC, id ASC",
        selector,
      );
      if (runs.length > 0) {
        return {
          mode: "invocation",
          selector,
          runIds: runs.map((run) => run.id),
          invocationId: selector,
        };
      }
    }
    if (this.hasTable("plan_steps")) {
      const step = this.one<{
        run_id: string;
        wave_id: string;
        step_id: string;
        kind: StepKind;
        status: string;
        attempt_id: string;
      }>(
        "SELECT run_id, wave_id, step_id, kind, status, attempt_id FROM plan_steps WHERE attempt_id = ? LIMIT 1",
        selector,
      );
      if (step !== undefined) {
        return {
          mode: "step",
          selector,
          runIds: [step.run_id],
          step: {
            attemptId: step.attempt_id,
            waveId: step.wave_id,
            stepId: step.step_id,
            kind: step.kind,
            status: step.status,
          },
        };
      }
    }
    throw new AgentFlowError(
      "not_found",
      `no run, invocation or step attempt matches ${JSON.stringify(selector)}`,
      { selector },
    );
  }

  /** One SQL predicate for every run covered by the resolved scope. */
  private scopeFilter(scope: LogScope): {
    sql: string;
    params: SQLQueryBindings[];
  } {
    if (scope.mode === "invocation") {
      return {
        sql: "run_id IN (SELECT id FROM runs WHERE invocation_id = ?)",
        params: [scope.invocationId as string],
      };
    }
    return { sql: "run_id = ?", params: [scope.runIds[0] as string] };
  }

  private readLogsPage(
    scope: LogScope,
    options: ReadLogsOptions,
    limit: number,
    cursor: CursorShape | undefined,
  ): LogsPage {
    const filter = this.scopeFilter(scope);
    const highWater =
      this.one<{ seq: number | null }>(
        `SELECT MAX(seq) AS seq FROM events WHERE ${filter.sql}`,
        ...filter.params,
      )?.seq ?? 0;

    const stepMismatch =
      scope.mode === "step" &&
      scope.step !== undefined &&
      options.step !== undefined &&
      options.step !== scope.step.stepId;

    const params: SQLQueryBindings[] = [...filter.params, cursor?.seq ?? 0];
    let where = `${filter.sql} AND seq > ?`;
    if (scope.mode === "step" && scope.step !== undefined) {
      // The attempt's own wave bounds the scan; the payload then decides the
      // exact attempt identity.
      where += " AND wave_id = ?";
      params.push(scope.step.waveId);
    }
    if (options.agent !== undefined) {
      where +=
        " AND (agent_id = ? OR agent_id IN (SELECT id FROM agents WHERE " +
        `${filter.sql} AND step_key = ?))`;
      params.push(options.agent, ...filter.params, options.agent);
    }
    if (options.step !== undefined && scope.mode !== "step") {
      where +=
        " AND agent_id IN (SELECT id FROM agents WHERE " +
        `${filter.sql} AND (id = ? OR step_key = ?))`;
      params.push(...filter.params, options.step, options.step);
    }
    if (options.errorsOnly === true) where += ` AND ${ERROR_EVENT_FILTER}`;

    const rows = stepMismatch
      ? []
      : this.all<{
          run_id: string;
          seq: number;
          type: string;
          wave_id: string | null;
          agent_id: string | null;
          data_json: string | null;
          at: number;
        }>(
          `SELECT run_id, seq, type, wave_id, agent_id, data_json, at FROM events
           WHERE ${where} ORDER BY seq ASC LIMIT ?`,
          ...params,
          limit + 1,
        );

    const projectionErrors: string[] = [];
    const records: LogRecord[] = [];
    let bytes = 0;
    let capped: number | undefined;
    let lastSeen: number | undefined;
    let consumed = 0;
    let moreRows = false;
    // Rows are read in ascending `seq`. A row is either delivered, explicitly
    // skipped (another attempt or a level below the filter) or ends the page.
    // The cursor always advances past every inspected row, so an attempt page
    // with sparse matching events cannot rescan the same prefix forever.
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as (typeof rows)[number];
      lastSeen = row.seq;
      if (records.length >= limit) {
        moreRows = true;
        break;
      }
      if (
        scope.mode === "step" &&
        scope.step !== undefined &&
        !attemptEventMatches(row, scope.step)
      ) {
        consumed = index + 1;
        continue;
      }
      const record = this.logRecord(row, projectionErrors);
      if (scope.mode === "step" && scope.step !== undefined) {
        record.waveId ??= scope.step.waveId;
        record.stepId ??= scope.step.stepId;
        record.attemptId ??= scope.step.attemptId;
      }
      if (
        options.level !== undefined &&
        !levelMatches(record.level, options.level)
      ) {
        consumed = index + 1;
        continue;
      }
      const size = byteLength(record);
      if (records.length > 0 && bytes + size > INSPECTION_PAGE_MAX_BYTES) {
        capped = row.seq;
        moreRows = true;
        break;
      }
      records.push(record);
      bytes += size;
      consumed = index + 1;
    }
    const delivered = records[records.length - 1];
    const nextSeq = delivered?.seq ?? lastSeen ?? cursor?.seq ?? 0;
    const more = moreRows || rows.length > limit;
    return {
      snapshotVersion: INSPECTION_SNAPSHOT_VERSION,
      readOnly: true,
      scope: scope.mode,
      runId: scope.runIds[0] ?? scope.selector,
      runIds: [...scope.runIds],
      ...(scope.invocationId === undefined
        ? {}
        : { invocationId: scope.invocationId }),
      ...(scope.step === undefined ? {} : { step: scope.step }),
      limit,
      // `truncated` keeps its meaning: the byte cap ended a page that had a
      // deliverable record. A page that only skipped rows is not truncated.
      truncated: delivered !== undefined && capped !== undefined,
      nextCursor:
        delivered !== undefined || more
          ? encodeCursor({ k: "logs", seq: nextSeq })
          : null,
      highWaterMark: highWater,
      atEnd: !more,
      records,
      projectionErrors,
    };
  }

  private logRecord(
    row: {
      run_id: string;
      seq: number;
      type: string;
      wave_id: string | null;
      agent_id: string | null;
      data_json: string | null;
      at: number;
    },
    projectionErrors: string[],
  ): LogRecord {
    const level = levelOf(row.type);
    const record: LogRecord = {
      seq: row.seq,
      runId: row.run_id,
      at: row.at,
      level,
      type: row.type,
      ...(row.wave_id === null ? {} : { waveId: row.wave_id }),
      ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
      state: "omitted",
    };
    if (row.data_json === null) {
      record.state = "omitted";
      record.omitted = "no payload";
      return record;
    }
    const data = parseJson(row.data_json);
    if (data === undefined) {
      projectionErrors.push(`event ${row.seq}: undecodable payload`);
      record.state = "omitted";
      record.omitted = "undecodable payload";
      return record;
    }
    if (isPlainObject(data)) {
      if (typeof data.stepId === "string") record.stepId = data.stepId;
      if (typeof data.attemptId === "string") record.attemptId = data.attemptId;
    }
    const redacted = redactValue(data);
    record.data = redacted.value;
    record.state = redacted.state;
    if (redacted.state === "truncated") record.omitted = "payload truncated";
    if (redacted.state === "redacted")
      record.omitted = "secret fields redacted";
    if (isErrorType(row.type)) {
      const summary = isPlainObject(data)
        ? typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : typeof data.reason === "string"
              ? data.reason
              : undefined
        : undefined;
      const code =
        isPlainObject(data) && typeof data.code === "string"
          ? data.code
          : isPlainObject(data) && typeof data.reason === "string"
            ? data.reason
            : levelOf(row.type) === "error"
              ? row.type
              : undefined;
      if (code !== undefined) record.code = code;
      if (summary !== undefined)
        record.summary = redactValue(summary).value as string;
    }
    return record;
  }
}

// Additive optional members stay declared on LogRecord itself.

function voiceKeys(kind: StepKind): readonly string[] {
  // Agent, script and gate steps share the persisted step-status vocabulary.
  return [
    "pending",
    "running",
    "paused",
    "succeeded",
    "failed",
    "interrupted",
    "cancelled",
    "blocked",
    "skipped",
  ];
}

function isProblemStatus(status: string): boolean {
  return (
    status === "failed" || status === "blocked" || status === "interrupted"
  );
}

function isErrorType(type: string): boolean {
  return (
    type.endsWith(".error") ||
    type.endsWith(".failed") ||
    type.endsWith(".failure") ||
    type === "error" ||
    type === "failed" ||
    type === "quota.exhausted"
  );
}

/** Derive a level from the persisted event type only; no payload guessing. */
export function levelOf(type: string): string {
  if (
    type === "quota.exhausted" ||
    type.endsWith(".error") ||
    type.endsWith(".failed") ||
    type.endsWith(".failure") ||
    type === "error" ||
    type === "failed"
  ) {
    return "error";
  }
  if (
    type.endsWith(".warn") ||
    type.endsWith(".warning") ||
    type.endsWith(".rate_limit") ||
    type.endsWith(".rate_limited")
  ) {
    return "warn";
  }
  if (type.endsWith(".debug") || type.endsWith(".trace")) return "debug";
  return "info";
}

const LEVEL_RANK: Record<string, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
};

/** `--level error` shows errors only; `--level debug` shows everything. */
function levelMatches(level: string, filter: string): boolean {
  const wanted = LEVEL_RANK[filter.toLowerCase()];
  if (wanted === undefined) return level === filter;
  return (LEVEL_RANK[level] ?? 2) >= wanted;
}
