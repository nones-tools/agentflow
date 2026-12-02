import { Database, type SQLQueryBindings } from "bun:sqlite";
import { fromJson, toJson } from "./json";
import type {
  AgentResultSnapshot,
  AgentSnapshot,
  AgentStatus,
  ArtifactDeclaration,
  ArtifactSnapshot,
  ArtifactState,
  ArtifactType,
  EngineEvent,
  EventOptions,
  MessageSnapshot,
  MessageState,
  QuotaGroupSnapshot,
  RateLimitInfo,
  RunSnapshot,
  RunStatus,
  WaveSnapshot,
  WaveStatus,
} from "./types";

interface RunRow {
  id: string;
  strategy: string;
  request_json: string;
  profile_id: string | null;
  profile_json: string | null;
  adapter: string;
  sealed: number;
  status: RunStatus;
  error: string | null;
  created_at: number;
  updated_at: number;
}

interface WaveRow {
  run_id: string;
  id: string;
  idx: number;
  status: WaveStatus;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface AgentRow {
  run_id: string;
  id: string;
  wave_id: string;
  spec_json: string;
  profile_id: string;
  profile_json: string;
  adapter: string;
  strategy: string;
  strategy_input_json: string | null;
  status: AgentStatus;
  session_id: string | null;
  turns: number;
  next_prompt: string | null;
  result_json: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface TurnRow {
  id: string;
  run_id: string;
  wave_id: string;
  agent_id: string;
  number: number;
  state: string;
  prompt: string;
  session_id: string | null;
  receipt: string | null;
  result_json: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface ArtifactRow {
  run_id: string;
  id: string;
  declaration_json: string;
  agent_id: string | null;
  wave_id: string | null;
  state: ArtifactState;
  value_json: string | null;
  path: string | null;
  error: string | null;
  updated_at: number;
}

interface EventRow {
  seq: number;
  run_id: string;
  type: string;
  wave_id: string | null;
  agent_id: string | null;
  data_json: string | null;
  at: number;
}

interface MessageRow {
  id: string;
  run_id: string;
  agent_id: string;
  from_run: string | null;
  prompt: string;
  delivery: "steer" | "queue";
  state: MessageState;
  receipt: string | null;
  error: string | null;
  session_id: string | null;
  created_at: number;
  updated_at: number;
}

interface QuotaRow {
  name: string;
  initial_cap: number;
  cap: number;
  min_cap: number;
  max_cap: number;
  active: number;
  cooldown_until: number | null;
  next_start_at: number | null;
  starts_per_second: number;
  success_streak: number;
  rate_limit_streak: number;
  exhausted: number;
  updated_at: number;
}

export interface EventInput {
  runId: string;
  type: string;
  waveId?: string;
  agentId?: string;
  data?: unknown;
  at?: number;
}

export interface RunInsert {
  id: string;
  strategy: string;
  requestJson: string;
  profileId?: string;
  profileJson?: string;
  adapter: string;
  sealed: boolean;
  status: RunStatus;
  createdAt: number;
}

export interface WaveInsert {
  id: string;
  index: number;
  status: WaveStatus;
  createdAt: number;
}

export interface AgentInsert {
  id: string;
  waveId: string;
  specJson: string;
  profileId: string;
  profileJson: string;
  adapter: string;
  strategy: string;
  strategyInputJson?: string;
  status: AgentStatus;
  createdAt: number;
}

export interface MessageInsert {
  id: string;
  runId: string;
  agentId: string;
  fromRun?: string;
  prompt: string;
  delivery: "steer" | "queue";
  state: MessageState;
  sessionId?: string;
  createdAt: number;
}

export interface TurnInsert {
  id: string;
  runId: string;
  waveId: string;
  agentId: string;
  number: number;
  prompt: string;
  sessionId: string;
  createdAt: number;
}

export interface QuotaAcquireResult {
  ok: boolean;
  reason?: "cooldown" | "cap" | "pacing" | "exhausted" | "missing";
  waitMs?: number;
}

export interface QuotaRateLimitResult {
  group: QuotaGroupSnapshot;
  cooldownMs: number;
  terminal: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  strategy TEXT NOT NULL,
  request_json TEXT NOT NULL,
  profile_id TEXT,
  profile_json TEXT,
  adapter TEXT NOT NULL,
  sealed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS waves (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  PRIMARY KEY (run_id, id),
  UNIQUE (run_id, idx)
);
CREATE TABLE IF NOT EXISTS agents (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  wave_id TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_json TEXT NOT NULL,
  adapter TEXT NOT NULL,
  strategy TEXT NOT NULL,
  strategy_input_json TEXT,
  status TEXT NOT NULL,
  session_id TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  next_prompt TEXT,
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  PRIMARY KEY (run_id, id)
);
CREATE INDEX IF NOT EXISTS agents_wave_idx ON agents (run_id, wave_id);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  wave_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  state TEXT NOT NULL,
  prompt TEXT NOT NULL,
  session_id TEXT,
  receipt TEXT,
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS turns_agent_idx ON turns (run_id, agent_id, number);
CREATE INDEX IF NOT EXISTS turns_state_idx ON turns (state);
CREATE TABLE IF NOT EXISTS artifacts (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  declaration_json TEXT NOT NULL,
  agent_id TEXT,
  wave_id TEXT,
  state TEXT NOT NULL,
  value_json TEXT,
  path TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, id)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  wave_id TEXT,
  agent_id TEXT,
  data_json TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run_seq_idx ON events (run_id, seq);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  from_run TEXT,
  prompt TEXT NOT NULL,
  delivery TEXT NOT NULL,
  state TEXT NOT NULL,
  receipt TEXT,
  error TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_run_idx ON messages (run_id, created_at);
CREATE TABLE IF NOT EXISTS quota_groups (
  name TEXT PRIMARY KEY,
  initial_cap INTEGER NOT NULL,
  cap INTEGER NOT NULL,
  min_cap INTEGER NOT NULL DEFAULT 1,
  max_cap INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER,
  next_start_at INTEGER,
  starts_per_second REAL NOT NULL DEFAULT 0,
  success_streak INTEGER NOT NULL DEFAULT 0,
  rate_limit_streak INTEGER NOT NULL DEFAULT 0,
  exhausted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const RUN_PATCH_KEYS = ["status", "sealed", "error", "updated_at"] as const;
const WAVE_PATCH_KEYS = ["status", "started_at", "finished_at"] as const;
const AGENT_PATCH_KEYS = [
  "status",
  "session_id",
  "turns",
  "next_prompt",
  "result_json",
  "error",
  "started_at",
  "finished_at",
] as const;
const TURN_PATCH_KEYS = [
  "state",
  "session_id",
  "receipt",
  "result_json",
  "error",
  "started_at",
  "finished_at",
] as const;
const ARTIFACT_PATCH_KEYS = [
  "state",
  "value_json",
  "path",
  "error",
  "agent_id",
  "wave_id",
  "updated_at",
] as const;
const MESSAGE_PATCH_KEYS = [
  "state",
  "receipt",
  "error",
  "session_id",
  "updated_at",
] as const;

type Patch = Record<string, string | number | null | undefined>;

export class Store {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    const transaction = this.db.transaction(fn);
    return (transaction as () => T)();
  }

  private update(
    table: string,
    where: string,
    whereParams: SQLQueryBindings[],
    patch: Patch,
    allowed: readonly string[],
  ): void {
    const entries = Object.entries(patch).filter(
      (entry): entry is [string, Exclude<Patch[string], undefined>] =>
        entry[1] !== undefined && allowed.includes(entry[0]),
    );
    if (entries.length === 0) return;
    const clause = entries.map(([key]) => `${key} = ?`).join(", ");
    this.db
      .query(`UPDATE ${table} SET ${clause} WHERE ${where}`)
      .run(...entries.map(([, value]) => value), ...whereParams);
  }

  // ---------------------------------------------------------------- runs

  hasRun(id: string): boolean {
    return (
      this.db.query("SELECT 1 AS ok FROM runs WHERE id = ?").get(id) !== null
    );
  }

  insertRun(run: RunInsert): void {
    this.db
      .query(
        `INSERT INTO runs
          (id, strategy, request_json, profile_id, profile_json, adapter, sealed, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.strategy,
        run.requestJson,
        run.profileId ?? null,
        run.profileJson ?? null,
        run.adapter,
        run.sealed ? 1 : 0,
        run.status,
        run.createdAt,
        run.createdAt,
      );
  }

  getRunRow(id: string): RunRow | undefined {
    return (
      (this.db
        .query<RunRow, SQLQueryBindings[]>("SELECT * FROM runs WHERE id = ?")
        .get(id) as RunRow | null) ?? undefined
    );
  }

  listRunRows(): RunRow[] {
    return this.db
      .query<RunRow, SQLQueryBindings[]>(
        "SELECT * FROM runs ORDER BY created_at DESC, id DESC",
      )
      .all();
  }

  listOpenRunRows(): RunRow[] {
    return this.db
      .query<RunRow, SQLQueryBindings[]>(
        "SELECT * FROM runs WHERE status IN ('idle', 'running', 'paused') ORDER BY created_at ASC",
      )
      .all();
  }

  updateRun(id: string, patch: Patch): void {
    this.update("runs", "id = ?", [id], patch, RUN_PATCH_KEYS);
  }

  // --------------------------------------------------------------- waves

  insertWave(runId: string, wave: WaveInsert): void {
    this.db
      .query(
        `INSERT INTO waves (run_id, id, idx, status, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, wave.id, wave.index, wave.status, wave.createdAt);
  }

  getWaveRows(runId: string): WaveRow[] {
    return this.db
      .query<WaveRow, SQLQueryBindings[]>(
        "SELECT * FROM waves WHERE run_id = ? ORDER BY idx ASC",
      )
      .all(runId);
  }

  getWaveRow(runId: string, waveId: string): WaveRow | undefined {
    return (
      (this.db
        .query<WaveRow, SQLQueryBindings[]>(
          "SELECT * FROM waves WHERE run_id = ? AND id = ?",
        )
        .get(runId, waveId) as WaveRow | null) ?? undefined
    );
  }

  updateWave(runId: string, waveId: string, patch: Patch): void {
    this.update(
      "waves",
      "run_id = ? AND id = ?",
      [runId, waveId],
      patch,
      WAVE_PATCH_KEYS,
    );
  }

  // -------------------------------------------------------------- agents

  insertAgent(runId: string, agent: AgentInsert): void {
    this.db
      .query(
        `INSERT INTO agents
          (run_id, id, wave_id, spec_json, profile_id, profile_json, adapter, strategy,
           strategy_input_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        agent.id,
        agent.waveId,
        agent.specJson,
        agent.profileId,
        agent.profileJson,
        agent.adapter,
        agent.strategy,
        agent.strategyInputJson ?? null,
        agent.status,
        agent.createdAt,
      );
  }

  getAgentRows(runId: string): AgentRow[] {
    return this.db
      .query<AgentRow, SQLQueryBindings[]>(
        `SELECT a.* FROM agents a
         JOIN waves w ON w.run_id = a.run_id AND w.id = a.wave_id
         WHERE a.run_id = ? ORDER BY w.idx ASC, a.created_at ASC, a.id ASC`,
      )
      .all(runId);
  }

  getAgentRow(runId: string, agentId: string): AgentRow | undefined {
    return (
      (this.db
        .query<AgentRow, SQLQueryBindings[]>(
          "SELECT * FROM agents WHERE run_id = ? AND id = ?",
        )
        .get(runId, agentId) as AgentRow | null) ?? undefined
    );
  }

  updateAgent(runId: string, agentId: string, patch: Patch): void {
    this.update(
      "agents",
      "run_id = ? AND id = ?",
      [runId, agentId],
      patch,
      AGENT_PATCH_KEYS,
    );
  }

  listRunningAgentRows(): AgentRow[] {
    return this.db
      .query<AgentRow, SQLQueryBindings[]>(
        "SELECT * FROM agents WHERE status = 'running' ORDER BY created_at ASC",
      )
      .all();
  }

  // --------------------------------------------------------------- turns

  insertTurn(turn: TurnInsert): void {
    this.db
      .query(
        `INSERT INTO turns
          (id, run_id, wave_id, agent_id, number, state, prompt, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, 'admitted', ?, ?, ?)`,
      )
      .run(
        turn.id,
        turn.runId,
        turn.waveId,
        turn.agentId,
        turn.number,
        turn.prompt,
        turn.sessionId,
        turn.createdAt,
      );
  }

  getTurnRow(turnId: string): TurnRow | undefined {
    return (
      (this.db
        .query<TurnRow, SQLQueryBindings[]>("SELECT * FROM turns WHERE id = ?")
        .get(turnId) as TurnRow | null) ?? undefined
    );
  }

  getTurnRows(runId: string, agentId?: string): TurnRow[] {
    if (agentId === undefined) {
      return this.db
        .query<TurnRow, SQLQueryBindings[]>(
          "SELECT * FROM turns WHERE run_id = ? ORDER BY created_at ASC",
        )
        .all(runId);
    }
    return this.db
      .query<TurnRow, SQLQueryBindings[]>(
        "SELECT * FROM turns WHERE run_id = ? AND agent_id = ? ORDER BY number ASC",
      )
      .all(runId, agentId);
  }

  listInflightTurnRows(runId?: string): TurnRow[] {
    if (runId === undefined) {
      return this.db
        .query<TurnRow, SQLQueryBindings[]>(
          "SELECT * FROM turns WHERE state IN ('admitted', 'running') ORDER BY created_at ASC",
        )
        .all();
    }
    return this.db
      .query<TurnRow, SQLQueryBindings[]>(
        "SELECT * FROM turns WHERE run_id = ? AND state IN ('admitted', 'running') ORDER BY created_at ASC",
      )
      .all(runId);
  }

  updateTurn(turnId: string, patch: Patch): void {
    this.update("turns", "id = ?", [turnId], patch, TURN_PATCH_KEYS);
  }

  // ------------------------------------------------------------ artifacts

  insertArtifact(
    runId: string,
    declaration: ArtifactDeclaration,
    at: number,
  ): void {
    this.db
      .query(
        `INSERT INTO artifacts (run_id, id, declaration_json, state, updated_at)
         VALUES (?, ?, ?, 'declared', ?)`,
      )
      .run(runId, declaration.id, toJson(declaration), at);
  }

  getArtifactRows(runId: string): ArtifactRow[] {
    return this.db
      .query<ArtifactRow, SQLQueryBindings[]>(
        "SELECT * FROM artifacts WHERE run_id = ? ORDER BY id ASC",
      )
      .all(runId);
  }

  getArtifactRow(runId: string, artifactId: string): ArtifactRow | undefined {
    return (
      (this.db
        .query<ArtifactRow, SQLQueryBindings[]>(
          "SELECT * FROM artifacts WHERE run_id = ? AND id = ?",
        )
        .get(runId, artifactId) as ArtifactRow | null) ?? undefined
    );
  }

  updateArtifact(runId: string, artifactId: string, patch: Patch): void {
    this.update(
      "artifacts",
      "run_id = ? AND id = ?",
      [runId, artifactId],
      patch,
      ARTIFACT_PATCH_KEYS,
    );
  }

  // --------------------------------------------------------------- events

  countAgentEvents(runId: string, agentId: string, type: string): number {
    const row = this.db
      .query<{ count: number }, SQLQueryBindings[]>(
        "SELECT COUNT(*) AS count FROM events WHERE run_id = ? AND agent_id = ? AND type = ?",
      )
      .get(runId, agentId, type);
    return row?.count ?? 0;
  }

  emit(input: EventInput): EngineEvent {
    const at = input.at ?? Date.now();
    const result = this.db
      .query(
        `INSERT INTO events (run_id, type, wave_id, agent_id, data_json, at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.type,
        input.waveId ?? null,
        input.agentId ?? null,
        input.data === undefined ? null : toJson(input.data),
        at,
      );
    return {
      seq: Number(result.lastInsertRowid),
      runId: input.runId,
      type: input.type,
      at,
      ...(input.waveId === undefined ? {} : { waveId: input.waveId }),
      ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
      ...(input.data === undefined ? {} : { data: input.data }),
    };
  }

  listEvents(runId: string, options: EventOptions = {}): EngineEvent[] {
    const after = options.after ?? 0;
    const rows =
      options.agentId === undefined
        ? this.db
            .query<EventRow, SQLQueryBindings[]>(
              "SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC",
            )
            .all(runId, after)
        : this.db
            .query<EventRow, SQLQueryBindings[]>(
              `SELECT * FROM events
               WHERE run_id = ? AND seq > ? AND agent_id = ? ORDER BY seq ASC`,
            )
            .all(runId, after, options.agentId);
    return rows.map((row) => ({
      seq: row.seq,
      runId: row.run_id,
      type: row.type,
      at: row.at,
      ...(row.wave_id === null ? {} : { waveId: row.wave_id }),
      ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
      ...(row.data_json === null
        ? {}
        : { data: fromJson(row.data_json, null) }),
    }));
  }

  // ------------------------------------------------------------- messages

  insertMessage(message: MessageInsert): void {
    this.db
      .query(
        `INSERT INTO messages
          (id, run_id, agent_id, from_run, prompt, delivery, state, session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.runId,
        message.agentId,
        message.fromRun ?? null,
        message.prompt,
        message.delivery,
        message.state,
        message.sessionId ?? null,
        message.createdAt,
        message.createdAt,
      );
  }

  getMessageRow(id: string): MessageRow | undefined {
    return (
      (this.db
        .query<MessageRow, SQLQueryBindings[]>(
          "SELECT * FROM messages WHERE id = ?",
        )
        .get(id) as MessageRow | null) ?? undefined
    );
  }

  listMessageRows(runId: string): MessageRow[] {
    return this.db
      .query<MessageRow, SQLQueryBindings[]>(
        "SELECT * FROM messages WHERE run_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(runId);
  }

  listQueuedMessageRows(runId: string): MessageRow[] {
    return this.db
      .query<MessageRow, SQLQueryBindings[]>(
        "SELECT * FROM messages WHERE run_id = ? AND state = 'queued' ORDER BY created_at ASC",
      )
      .all(runId);
  }

  listDeliveringMessageRows(): MessageRow[] {
    return this.db
      .query<MessageRow, SQLQueryBindings[]>(
        "SELECT * FROM messages WHERE state = 'delivering' ORDER BY created_at ASC",
      )
      .all();
  }

  updateMessage(id: string, patch: Patch): void {
    this.update("messages", "id = ?", [id], patch, MESSAGE_PATCH_KEYS);
  }

  // --------------------------------------------------------------- quotas

  ensureQuota(
    name: string,
    initialCap: number,
    maxCap: number,
    startsPerSecond: number,
    now: number,
  ): QuotaRow {
    const existing = this.getQuotaRow(name);
    if (existing !== undefined) {
      const mergedMax = Math.max(existing.max_cap, maxCap);
      const mergedRate = Math.max(existing.starts_per_second, startsPerSecond);
      if (
        mergedMax !== existing.max_cap ||
        mergedRate !== existing.starts_per_second
      ) {
        this.update(
          "quota_groups",
          "name = ?",
          [name],
          {
            max_cap: mergedMax,
            starts_per_second: mergedRate,
            updated_at: now,
          },
          ["max_cap", "starts_per_second", "updated_at"],
        );
      }
      return this.getQuotaRow(name) as QuotaRow;
    }
    const cap = Math.max(1, Math.min(initialCap, maxCap));
    this.db
      .query(
        `INSERT INTO quota_groups
          (name, initial_cap, cap, min_cap, max_cap, active, starts_per_second, updated_at)
         VALUES (?, ?, ?, 1, ?, 0, ?, ?)`,
      )
      .run(name, cap, cap, Math.max(1, maxCap), startsPerSecond, now);
    return this.getQuotaRow(name) as QuotaRow;
  }

  getQuotaRow(name: string): QuotaRow | undefined {
    return (
      (this.db
        .query<QuotaRow, SQLQueryBindings[]>(
          "SELECT * FROM quota_groups WHERE name = ?",
        )
        .get(name) as QuotaRow | null) ?? undefined
    );
  }

  listQuotaRows(): QuotaRow[] {
    return this.db
      .query<QuotaRow, SQLQueryBindings[]>(
        "SELECT * FROM quota_groups ORDER BY name ASC",
      )
      .all();
  }

  tryAcquireQuota(name: string, now: number): QuotaAcquireResult {
    return this.tx(() => {
      const row = this.getQuotaRow(name);
      if (row === undefined) return { ok: false, reason: "missing" as const };
      if (row.exhausted === 1) {
        return { ok: false, reason: "exhausted" as const };
      }
      if (row.cooldown_until !== null && row.cooldown_until > now) {
        return {
          ok: false,
          reason: "cooldown" as const,
          waitMs: row.cooldown_until - now,
        };
      }
      if (row.active >= row.cap) {
        return { ok: false, reason: "cap" as const, waitMs: 50 };
      }
      if (row.next_start_at !== null && row.next_start_at > now) {
        return {
          ok: false,
          reason: "pacing" as const,
          waitMs: row.next_start_at - now,
        };
      }
      const interval =
        row.starts_per_second > 0 ? 1000 / row.starts_per_second : 0;
      const startAt = Math.max(now, row.next_start_at ?? now);
      this.db
        .query(
          `UPDATE quota_groups
           SET active = active + 1, next_start_at = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(startAt + interval, now, name);
      return { ok: true };
    });
  }

  releaseQuota(name: string, count = 1): void {
    if (count <= 0) return;
    this.db
      .query(
        "UPDATE quota_groups SET active = MAX(0, active - ?), updated_at = ? WHERE name = ?",
      )
      .run(count, Date.now(), name);
  }

  resetQuotaActive(): void {
    this.db.query("UPDATE quota_groups SET active = 0").run();
  }

  clearQuotaExhausted(name: string): void {
    this.db
      .query(
        "UPDATE quota_groups SET exhausted = 0, cooldown_until = NULL, rate_limit_streak = 0, updated_at = ? WHERE name = ?",
      )
      .run(Date.now(), name);
  }

  recordQuotaSuccess(
    name: string,
    rampAfterSuccesses: number,
    now: number,
  ): QuotaGroupSnapshot | undefined {
    return this.tx(() => {
      const row = this.getQuotaRow(name);
      if (row === undefined) return undefined;
      const streak = row.success_streak + 1;
      const threshold = Math.max(1, rampAfterSuccesses);
      let cap = row.cap;
      let successStreak = streak;
      if (cap < row.max_cap && streak >= threshold) {
        cap = Math.min(row.max_cap, cap + 1);
        successStreak = 0;
      }
      this.db
        .query(
          `UPDATE quota_groups
           SET cap = ?, success_streak = ?, rate_limit_streak = 0, exhausted = 0, updated_at = ?
           WHERE name = ?`,
        )
        .run(cap, successStreak, now, name);
      return quotaRowToSnapshot(this.getQuotaRow(name) as QuotaRow);
    });
  }

  recordQuotaRateLimit(
    name: string,
    info: RateLimitInfo,
    options: {
      now: number;
      cooldownMinMs: number;
      cooldownMaxMs: number;
      random?: () => number;
    },
  ): QuotaRateLimitResult | undefined {
    return this.tx(() => {
      const row = this.getQuotaRow(name);
      if (row === undefined) return undefined;
      const minMs = Math.max(1, options.cooldownMinMs);
      const maxMs = Math.max(minMs, options.cooldownMaxMs);
      const streak = row.rate_limit_streak + 1;
      const baseBackoff = Math.min(
        maxMs,
        minMs * 2 ** Math.min(streak - 1, 10),
      );
      const requested =
        typeof info.retryAfterMs === "number" &&
        Number.isFinite(info.retryAfterMs)
          ? info.retryAfterMs
          : baseBackoff;
      const random = options.random ?? Math.random;
      const jitter = 0.8 + random() * 0.4;
      const cooldownMs = Math.max(
        minMs,
        Math.min(maxMs, Math.round(requested * jitter)),
      );
      let cap = row.cap;
      let exhausted = row.exhausted;
      if (info.reason === "quota") {
        exhausted = 1;
      } else if (info.reason === "concurrency" || info.reason === "rate") {
        cap = Math.max(1, Math.floor(cap / 2));
      } else if (streak >= 2) {
        cap = Math.max(1, cap - 1);
      }
      this.db
        .query(
          `UPDATE quota_groups
           SET cap = ?, exhausted = ?, cooldown_until = ?, rate_limit_streak = ?,
               success_streak = 0, updated_at = ?
           WHERE name = ?`,
        )
        .run(
          cap,
          exhausted,
          options.now + cooldownMs,
          streak,
          options.now,
          name,
        );
      return {
        group: quotaRowToSnapshot(this.getQuotaRow(name) as QuotaRow),
        cooldownMs,
        terminal: info.reason === "quota",
      };
    });
  }

  // ------------------------------------------------------------- snapshots

  getRunSnapshot(id: string): RunSnapshot | undefined {
    const run = this.getRunRow(id);
    if (run === undefined) return undefined;
    const waves = this.getWaveRows(id);
    const agents = this.getAgentRows(id);
    const artifacts = this.getArtifactRows(id);
    const agentSnapshots = agents.map(agentRowToSnapshot);
    const waveSnapshots: WaveSnapshot[] = waves.map((wave) => ({
      id: wave.id,
      index: wave.idx,
      status: wave.status,
      agents: agentSnapshots.filter((agent) => agent.waveId === wave.id),
    }));
    return {
      id: run.id,
      status: run.status,
      strategy: run.strategy,
      ...(run.profile_id === null ? {} : { profile: run.profile_id }),
      adapter: run.adapter,
      sealed: run.sealed === 1,
      waves: waveSnapshots,
      agents: agentSnapshots,
      artifacts: artifacts.map(artifactRowToSnapshot),
      createdAt: run.created_at,
      updatedAt: run.updated_at,
      ...(run.error === null ? {} : { error: run.error }),
    };
  }

  listRunSnapshots(): RunSnapshot[] {
    return this.listRunRows().map(
      (row) => this.getRunSnapshot(row.id) as RunSnapshot,
    );
  }

  messageSnapshot(id: string): MessageSnapshot | undefined {
    const row = this.getMessageRow(id);
    return row === undefined ? undefined : messageRowToSnapshot(row);
  }

  listMessageSnapshots(runId: string): MessageSnapshot[] {
    return this.listMessageRows(runId).map(messageRowToSnapshot);
  }
}

function agentRowToSnapshot(row: AgentRow): AgentSnapshot {
  const spec = fromJson<{ prompt?: unknown }>(row.spec_json, {});
  const result = fromJson<AgentResultSnapshot | null>(row.result_json, null);
  return {
    id: row.id,
    waveId: row.wave_id,
    status: row.status,
    ...(row.session_id === null ? {} : { session: row.session_id }),
    turns: row.turns,
    strategy: row.strategy,
    profile: row.profile_id,
    adapter: row.adapter,
    prompt: typeof spec.prompt === "string" ? spec.prompt : "",
    ...(result === null ? {} : { result }),
  };
}

function artifactRowToSnapshot(row: ArtifactRow): ArtifactSnapshot {
  const declaration = fromJson<ArtifactDeclaration>(row.declaration_json, {
    id: row.id,
    type: "text",
  });
  return {
    id: row.id,
    type: declaration.type as ArtifactType,
    required: declaration.required === true,
    state: row.state,
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export function quotaRowToSnapshot(row: QuotaRow): QuotaGroupSnapshot {
  return {
    name: row.name,
    initialCap: row.initial_cap,
    cap: row.cap,
    maxCap: row.max_cap,
    active: row.active,
    ...(row.cooldown_until === null
      ? {}
      : { cooldownUntil: row.cooldown_until }),
    ...(row.next_start_at === null ? {} : { nextStartAt: row.next_start_at }),
    successStreak: row.success_streak,
    rateLimitStreak: row.rate_limit_streak,
    exhausted: row.exhausted === 1,
  };
}

function messageRowToSnapshot(row: MessageRow): MessageSnapshot {
  return {
    id: row.id,
    runId: row.run_id,
    agentId: row.agent_id,
    ...(row.from_run === null ? {} : { fromRun: row.from_run }),
    delivery: row.delivery,
    state: row.state,
    ...(row.receipt === null ? {} : { receipt: row.receipt }),
    ...(row.error === null ? {} : { error: row.error }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
