import { Database, type SQLQueryBindings } from "bun:sqlite";
import {
  AgentFlowError,
  canonicalProjectId,
  InspectionReader,
  INSPECTION_DEFAULT_LIMIT,
  INSPECTION_MAX_LIMIT,
  redactValue,
  type InspectionSummary,
  type LogsPage,
  type ReadLogsOptions,
  type RunHeader,
  type RunStatus,
  type StepSummary,
} from "@nones/agentflow-core";
import type { PresentationConfiguration } from "@nones/agentflow-core";
import { resolvePresentation } from "./presentation";
import { redactStringSecrets, safeError, scrubValue } from "./security";
import type {
  WebUiGoal,
  WebUiHistory,
  WebUiHistoryMessage,
  WebUiHistoryPart,
  WebUiRunConfig,
  WebUiRunDetail,
  WebUiRunSummary,
} from "./types";

/**
 * Read-only persisted views. The durable SQLite file is opened with
 * `readonly: true`, so inspection works while the daemon runs, after it stops,
 * and never migrates or writes. Every list is bounded and every configuration
 * projection is redacted.
 */

export interface ListRunsResult {
  runs: WebUiRunSummary[];
  truncated: boolean;
  limit: number;
}

export interface ReadRunOptions {
  limit?: number;
  /**
   * Additive run-list filter. The default list keeps its creation-order
   * contract; a status filter is applied inside the project scope before the
   * cap so an old running run cannot be hidden by newer history.
   */
  status?: RunStatus;
}

export interface ReadActivityOptions extends ReadLogsOptions {}

export interface ReadHistoryOptions {
  limit?: number;
  after?: number;
}

export async function listRuns(
  databasePath: string,
  projectDir: string,
  options: ReadRunOptions = {},
): Promise<ListRunsResult> {
  const limit = clampLimit(options.limit, 100, 200);
  if (options.status !== undefined) {
    return listRunsByStatus(databasePath, projectDir, limit, options.status);
  }
  let reader: InspectionReader | undefined;
  try {
    reader = new InspectionReader(databasePath);
    const page = reader.inspect({
      projectOnly: projectDir,
      limit,
    });
    const items = page.runs ?? [];
    const adapters = adapterMap(
      databasePath,
      items.map((item) => item.id),
    );
    return {
      limit,
      truncated: page.truncated || page.nextCursor !== null,
      runs: items.map((item) => ({
        id: item.id,
        ...(item.name === undefined ? {} : { name: item.name }),
        status: item.status,
        strategy: item.strategy,
        adapter: adapters.get(item.id) ?? "unknown",
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        ...(item.project.dir === undefined && item.project.id === undefined
          ? {}
          : { project: item.project }),
      })),
    };
  } finally {
    reader?.close();
  }
}

function listRunsByStatus(
  databasePath: string,
  projectDir: string,
  limit: number,
  status: RunStatus,
): ListRunsResult {
  // Keep the owner-only and schema checks of the shared inspection reader, then
  // run one bounded project-scoped query with the additive status predicate
  // before LIMIT. A run older than the newest 100 history rows is still found.
  let reader: InspectionReader | undefined;
  try {
    reader = new InspectionReader(databasePath);
  } finally {
    reader?.close();
  }
  const projectId = canonicalProjectId(projectDir);
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    const rows = db
      .query<
        {
          id: string;
          name: string | null;
          status: RunStatus;
          project_id: string | null;
          project_dir: string | null;
          strategy: string;
          created_at: number;
          updated_at: number;
        },
        SQLQueryBindings[]
      >(
        `SELECT id, name, status, project_id, project_dir, strategy, created_at, updated_at
         FROM runs
         WHERE (project_id = ? OR project_dir = ?) AND status = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(projectId, projectId, status, limit + 1);
    const visible = rows.slice(0, limit);
    const adapters = adapterMap(
      databasePath,
      visible.map((row) => row.id),
    );
    return {
      limit,
      truncated: rows.length > limit,
      runs: visible.map((row) => ({
        id: row.id,
        ...(row.name === null ? {} : { name: row.name }),
        status: row.status,
        strategy: row.strategy,
        adapter: adapters.get(row.id) ?? "unknown",
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        project: projectRecord(row.project_id, row.project_dir),
      })),
    };
  } finally {
    db?.close();
  }
}

function projectRecord(
  projectId: string | null,
  projectDir: string | null,
): { id?: string; dir?: string } {
  const result: { id?: string; dir?: string } = {};
  if (projectDir !== null) {
    try {
      result.dir = canonicalProjectId(projectDir);
    } catch {
      result.dir = projectDir;
    }
  }
  if (projectId !== null) result.id = projectId;
  return result;
}

/**
 * Resolve a run inside the fixed project scope and, when an agent is named,
 * verify that it belongs to that run. Board task reads call this before the
 * linked board projection so a browser cannot select another workspace.
 */
export async function resolveRunScope(
  databasePath: string,
  projectDir: string,
  runRef: string,
  agentRef?: string,
): Promise<{ runId: string; agentId?: string }> {
  let reader: InspectionReader | undefined;
  try {
    reader = new InspectionReader(databasePath);
    const page = reader.inspect({
      selector: runRef,
      project: projectDir,
      ...(agentRef === undefined ? {} : { agent: agentRef }),
      limit: 10,
    });
    const runId = page.header?.id;
    if (runId === undefined)
      throw new AgentFlowError(
        "not_found",
        `no run matches ${JSON.stringify(runRef)}`,
      );
    if (agentRef === undefined) return { runId };
    const step = (page.steps ?? []).find(
      (entry) => entry.agentId === agentRef || entry.id === agentRef,
    );
    if (step === undefined) {
      throw new AgentFlowError(
        "not_found",
        `no agent ${JSON.stringify(agentRef)} in run ${runId}`,
      );
    }
    return { runId, agentId: step.agentId };
  } finally {
    reader?.close();
  }
}

export async function readRun(
  databasePath: string,
  projectDir: string,
  runRef: string,
  presentation: Record<string, PresentationConfiguration>,
  options: ReadRunOptions = {},
): Promise<WebUiRunDetail> {
  const limit = clampLimit(
    options.limit,
    INSPECTION_DEFAULT_LIMIT,
    INSPECTION_MAX_LIMIT,
  );
  let reader: InspectionReader | undefined;
  try {
    reader = new InspectionReader(databasePath);
    const page = reader.inspect({
      selector: runRef,
      project: projectDir,
      limit,
    });
    const header = page.header;
    if (header === undefined) {
      throw new Error(`no run matches ${JSON.stringify(runRef)}`);
    }
    const config = runConfig(databasePath, header.id, header);
    return {
      id: header.id,
      ...(header.name === undefined ? {} : { name: header.name }),
      status: header.status,
      strategy: header.strategy,
      adapter: header.adapter,
      createdAt: header.createdAt,
      updatedAt: header.updatedAt,
      sealed: header.sealed,
      stopped: header.stopped,
      source: "persisted",
      project: header.project,
      header,
      summary: page.summary ?? emptySummary(),
      waves: page.phases ?? [],
      agents: page.steps ?? [],
      goals: runGoals(databasePath, header.id, page.steps ?? []),
      artifacts: page.artifacts ?? [],
      config,
      presentation: resolvePresentation(presentation, header.strategy),
    };
  } finally {
    reader?.close();
  }
}

export async function readActivity(
  databasePath: string,
  projectDir: string,
  runRef: string,
  options: ReadActivityOptions = {},
): Promise<LogsPage> {
  let reader: InspectionReader | undefined;
  try {
    reader = new InspectionReader(databasePath);
    // Resolve the run through the project-scoped snapshot first; `readRunLogs`
    // itself accepts a name, so passing the resolved id closes that scope.
    const page = reader.inspect({
      selector: runRef,
      project: projectDir,
      limit: 1,
    });
    const runId = page.header?.id;
    if (runId === undefined)
      throw new Error(`no run matches ${JSON.stringify(runRef)}`);
    return reader.readRunLogs(runId, options);
  } finally {
    reader?.close();
  }
}

export async function readHistory(
  databasePath: string,
  projectDir: string,
  runRef: string,
  agentRef: string,
  options: ReadHistoryOptions = {},
): Promise<WebUiHistory> {
  const limit = clampLimit(options.limit, 100, 500);
  const after = Math.max(0, Math.floor(options.after ?? 0));
  let reader: InspectionReader | undefined;
  let session: { provider: string; sessionId: string } | undefined;
  try {
    reader = new InspectionReader(databasePath);
    const page = reader.inspect({
      selector: runRef,
      project: projectDir,
      agent: agentRef,
      limit: 10,
    });
    const step = (page.steps ?? []).find(
      (entry) => entry.agentId === agentRef || entry.id === agentRef,
    );
    if (step === undefined) {
      throw new Error(
        `no agent ${JSON.stringify(agentRef)} in run ${page.header?.id ?? runRef}`,
      );
    }
    if (step.session === undefined) {
      return emptyHistory(
        page.header?.id ?? runRef,
        step.agentId,
        "unavailable",
        "agent has no provider session yet",
        { provider: step.adapter },
      );
    }
    session = { provider: step.adapter, sessionId: step.session };
    const runId = page.header?.id ?? runRef;
    return readPersistedHistory(
      databasePath,
      runId,
      step.agentId,
      session.provider,
      session.sessionId,
      limit,
      after,
    );
  } finally {
    reader?.close();
  }
}

function readPersistedHistory(
  databasePath: string,
  runId: string,
  agentId: string,
  provider: string,
  sessionId: string,
  limit: number,
  after: number,
): WebUiHistory {
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    if (!hasTable(db, "provider_history_sessions")) {
      return emptyHistory(
        runId,
        agentId,
        "unavailable",
        "provider history was not persisted",
        { provider, sessionId },
      );
    }
    const session = db
      .query<
        {
          status: "ok" | "empty" | "error";
          error: string | null;
          captured_at: number;
          truncated: number;
        },
        SQLQueryBindings[]
      >(
        `SELECT status, error, captured_at, truncated
         FROM provider_history_sessions
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .get(provider, sessionId);
    if (session === undefined || session === null) {
      return emptyHistory(runId, agentId, "empty", "no messages recorded yet", {
        provider,
        sessionId,
      });
    }
    const total =
      db
        .query<{ count: number }, SQLQueryBindings[]>(
          "SELECT COUNT(*) AS count FROM provider_history_records WHERE provider = ? AND provider_session_id = ?",
        )
        .get(provider, sessionId)?.count ?? 0;
    const rows = db
      .query<{ seq: number; record_json: string }, SQLQueryBindings[]>(
        `SELECT seq, record_json FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(provider, sessionId, after, limit + 1);
    const visible = rows.slice(0, limit);
    const messages = visible
      .map((row) => historyMessage(row.record_json))
      .filter((entry): entry is WebUiHistoryMessage => entry !== undefined);
    const reasoning = reasoningSummary(messages);
    const usage = db
      .query<
        {
          input: number | null;
          output: number | null;
          cached: number | null;
          cache_write: number | null;
          reasoning: number | null;
        },
        SQLQueryBindings[]
      >(
        `SELECT
           SUM(usage_input) AS input,
           SUM(usage_output) AS output,
           SUM(usage_cached_input) AS cached,
           SUM(usage_cache_write) AS cache_write,
           SUM(usage_reasoning) AS reasoning
         FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .get(provider, sessionId);
    const totals: Record<string, number> = {};
    if (typeof usage?.input === "number") totals.input = usage.input;
    if (typeof usage?.output === "number") totals.output = usage.output;
    if (typeof usage?.cached === "number") totals.cachedInput = usage.cached;
    if (typeof usage?.cache_write === "number")
      totals.cacheWrite = usage.cache_write;
    if (typeof usage?.reasoning === "number")
      totals.reasoning = usage.reasoning;

    const hasOmissions =
      session.truncated === 1 ||
      rows.length > limit ||
      messages.some(
        (message) =>
          message.textState !== "complete" ||
          message.omissions.length > 0 ||
          message.parts.some(
            (part) =>
              part.state === "truncated" ||
              part.state === "redacted" ||
              part.state === "unsupported",
          ),
      );
    const state: WebUiHistory["state"] =
      session.status === "error"
        ? "error"
        : total === 0
          ? "empty"
          : hasOmissions
            ? "truncated"
            : "ok";
    const next =
      rows.length > limit ? visible[visible.length - 1]?.seq : undefined;
    return {
      state,
      runId,
      agentId,
      provider,
      sessionId,
      capturedAt: session.captured_at,
      messages,
      ...(Object.keys(totals).length === 0 ? {} : { usage: totals }),
      reasoning,
      truncated: hasOmissions,
      total,
      hasOmissions,
      ...(next === undefined ? {} : { nextCursor: next }),
      ...(session.error === null ? {} : { error: safeError(session.error) }),
    };
  } finally {
    db?.close();
  }
}

function historyMessage(json: string): WebUiHistoryMessage | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  const record = redactedRecord(raw);
  if (record === undefined) return undefined;
  const id = stringField(record, "providerMessageId");
  if (id === undefined) return undefined;
  const role =
    record.role === "assistant" || record.role === "user"
      ? record.role
      : "unknown";
  const parts: WebUiHistoryPart[] = [];
  if (Array.isArray(record.parts)) {
    for (const entry of record.parts) {
      const part = safePart(entry);
      if (part !== undefined) parts.push(part);
    }
  }
  const text = typeof record.text === "string" ? record.text : "";
  return {
    id,
    role,
    text,
    textState:
      typeof record.textState === "string" ? record.textState : "unknown",
    ...(numberField(record, "createdAt") === undefined
      ? {}
      : { createdAt: numberField(record, "createdAt") }),
    ...(numberField(record, "completedAt") === undefined
      ? {}
      : { completedAt: numberField(record, "completedAt") }),
    ...(modelField(record.model) === undefined
      ? {}
      : { model: modelField(record.model) }),
    ...(usageField(record.usage) === undefined
      ? {}
      : { usage: usageField(record.usage) }),
    usageState:
      typeof record.usageState === "string" ? record.usageState : "unknown",
    unmappedCounters: stringArray(record.unmappedCounters),
    parts,
    omissions: stringArray(record.omissions),
  };
}

function safePart(value: unknown): WebUiHistoryPart | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const part = value as Record<string, unknown>;
  const id = stringField(part, "id");
  if (id === undefined) return undefined;
  const kind =
    part.kind === "text" ||
    part.kind === "tool" ||
    part.kind === "reasoning" ||
    part.kind === "unknown"
      ? part.kind
      : "unknown";
  // Raw reasoning text is never returned. Even a malformed stored record that
  // carries text on a reasoning part is reduced to a counter-only summary.
  const text =
    kind === "text" && typeof part.text === "string" ? part.text : undefined;
  const state =
    kind === "reasoning"
      ? "redacted"
      : (stringField(part, "state") ?? "unknown");
  return {
    id,
    kind,
    state,
    ...(stringField(part, "type") === undefined
      ? {}
      : { type: stringField(part, "type") }),
    ...(stringField(part, "name") === undefined
      ? {}
      : { name: stringField(part, "name") }),
    ...(stringField(part, "status") === undefined
      ? {}
      : { status: stringField(part, "status") }),
    ...(text === undefined ? {} : { text }),
    ...(numberField(part, "length") === undefined
      ? {}
      : { length: numberField(part, "length") }),
    ...(numberField(part, "timeStart") === undefined
      ? {}
      : { timeStart: numberField(part, "timeStart") }),
    ...(numberField(part, "timeEnd") === undefined
      ? {}
      : { timeEnd: numberField(part, "timeEnd") }),
  };
}

function reasoningSummary(
  messages: readonly WebUiHistoryMessage[],
): WebUiHistory["reasoning"] {
  let parts = 0;
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.kind === "reasoning") parts += 1;
    }
  }
  const reported = messages.find(
    (message) => message.usage?.reasoning !== undefined,
  );
  return {
    present: parts > 0 || reported?.usage?.reasoning !== undefined,
    parts,
    ...(reported?.usage?.reasoning === undefined
      ? {}
      : { reportedTokens: reported.usage.reasoning }),
  };
}

function emptyHistory(
  runId: string,
  agentId: string,
  state: "empty" | "unavailable",
  reason: string,
  extras: { provider?: string; sessionId?: string } = {},
): WebUiHistory {
  return {
    state,
    runId,
    agentId,
    ...extras,
    messages: [],
    reasoning: { present: false, parts: 0 },
    truncated: false,
    total: 0,
    hasOmissions: false,
    reason,
  };
}

function runConfig(
  databasePath: string,
  runId: string,
  header: RunHeader,
): WebUiRunConfig {
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    const row = db
      .query<
        {
          profile_id: string | null;
          profile_json: string | null;
          adapter: string;
          strategy: string;
          plan_digest: string | null;
          max_concurrent: number | null;
        },
        SQLQueryBindings[]
      >(
        `SELECT profile_id, profile_json, adapter, strategy, plan_digest, max_concurrent
         FROM runs WHERE id = ?`,
      )
      .get(runId);
    if (row === undefined || row === null) {
      return { adapter: header.adapter, strategy: header.strategy };
    }
    const profile = parseObject(row.profile_json);
    const settings = profile?.settings;
    const redacted = settings === undefined ? undefined : redactValue(settings);
    return {
      ...(row.profile_id === null ? {} : { profileId: row.profile_id }),
      ...(typeof profile?.model === "string" ? { model: profile.model } : {}),
      adapter: row.adapter,
      strategy: row.strategy,
      ...(row.plan_digest === null ? {} : { planDigest: row.plan_digest }),
      ...(row.max_concurrent === null
        ? {}
        : { maxConcurrent: row.max_concurrent }),
      ...(redacted === undefined
        ? {}
        : { settings: asRecord(scrubValue(redacted.value)) }),
    };
  } finally {
    db?.close();
  }
}

function runGoals(
  databasePath: string,
  runId: string,
  steps: readonly StepSummary[],
): WebUiGoal[] {
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    const rows = db
      .query<
        {
          id: string;
          step_key: string | null;
          spec_json: string;
          strategy_input_json: string | null;
          status: string;
          turns: number;
          error: string | null;
          result_json: string | null;
          blocker: string | null;
        },
        SQLQueryBindings[]
      >(
        `SELECT id, step_key, spec_json, strategy_input_json, status, turns,
                error, result_json, blocker
         FROM agents WHERE run_id = ?
         ORDER BY wave_id ASC, created_at ASC, id ASC`,
      )
      .all(runId);
    const goals: WebUiGoal[] = [];
    for (const row of rows) {
      const spec = parseObject(row.spec_json);
      if (spec?.strategy !== "goal") continue;
      const input = parseObject(row.strategy_input_json);
      const step = steps.find((entry) => entry.agentId === row.id);
      const result = parseObject(row.result_json);
      const reason =
        step?.reason ??
        row.blocker ??
        (typeof result?.reason === "string" ? result.reason : undefined) ??
        row.error;
      goals.push({
        id: row.step_key ?? row.id,
        agentId: row.id,
        title: goalTitle(input?.goal),
        ...(typeof input?.maxTurns === "number" &&
        Number.isSafeInteger(input.maxTurns) &&
        input.maxTurns >= 0
          ? { maxTurns: input.maxTurns }
          : {}),
        turns: Number.isFinite(row.turns) ? row.turns : 0,
        status: row.status,
        ...(reason === undefined || reason === null
          ? {}
          : { reason: safeError(reason) }),
      });
      if (goals.length >= 100) break;
    }
    return goals;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function goalTitle(value: unknown): string {
  if (typeof value === "string") {
    const redacted = redactValue(value, 4096).value;
    const text =
      typeof redacted === "string" ? redactStringSecrets(redacted).trim() : "";
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  }
  if (value === undefined || value === null) return "Goal";
  try {
    const redacted = scrubValue(redactValue(value, 4096).value);
    const text = redactStringSecrets(JSON.stringify(redacted) ?? "");
    return text.length > 240 ? `${text.slice(0, 240)}…` : text;
  } catch {
    return "Goal";
  }
}

function adapterMap(
  databasePath: string,
  ids: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (ids.length === 0) return result;
  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db
      .query<{ id: string; adapter: string }, SQLQueryBindings[]>(
        `SELECT id, adapter FROM runs WHERE id IN (${placeholders})`,
      )
      .all(...ids);
    for (const row of rows) result.set(row.id, row.adapter);
  } catch {
    // The adapter is display metadata; a supplemental read must never turn an
    // otherwise readable run list into an error.
  } finally {
    db?.close();
  }
  return result;
}

function hasTable(db: Database, table: string): boolean {
  return (
    db
      .query<{ ok: number }, SQLQueryBindings[]>(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(table) !== null
  );
}

function parseObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function numberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .slice(0, 64);
}

function modelField(
  value: unknown,
): { providerID: string; id: string } | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const providerID = stringField(record, "providerID");
  const id = stringField(record, "id");
  return providerID === undefined || id === undefined
    ? undefined
    : { providerID, id };
}

function usageField(value: unknown): Record<string, number> | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const result: Record<string, number> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0)
      result[key] = entry;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function redactedRecord(value: unknown): Record<string, unknown> | undefined {
  return asRecord(redactValue(value, 64 * 1024).value);
}

function clampLimit(
  value: number | undefined,
  defaultValue: number,
  max: number,
): number {
  if (value === undefined) return defaultValue;
  return Math.min(Math.max(1, Math.floor(value)), max);
}

/** Bounded run helper used by the API to turn a run list page into counts. */
export function stepCounts(
  steps: readonly StepSummary[],
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const step of steps) {
    result[step.status] = (result[step.status] ?? 0) + 1;
  }
  return result;
}

/** Kept local so an absent summary cannot crash a legacy database. */
function emptySummary(): InspectionSummary {
  const zero = () => ({
    total: 0,
    byStatus: {},
    completed: 0,
    current: 0,
    breakdown: { succeeded: 0, failed: 0, blocked: 0 },
  });
  return {
    status: "idle",
    run: { status: "idle", decided: false },
    waves: zero(),
    agents: zero(),
    steps: zero(),
    byWaveStatus: {},
    byAgentStatus: {},
    events: 0,
    recovery: [],
    operations: [],
  };
}
