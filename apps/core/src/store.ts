import { Database, type SQLQueryBindings } from "bun:sqlite";
import { AgentFlowError } from "./errors";
import { stageArtifactVersion } from "./artifact-history";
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
  EventOrigin,
  MessageSnapshot,
  MessageState,
  OperationReceipt,
  OperatorActionKind,
  PlanStepRef,
  PlanStepResult,
  PlanStepStatus,
  QuotaGroupSnapshot,
  RateLimitInfo,
  RecoveryItem,
  RunPlanMetadata,
  RunSnapshot,
  RunStatus,
  WaveSnapshot,
  WaveStatus,
} from "./types";

/** Step kinds persisted with a durable plan. */
export type AgentStepKind = "agent" | "script" | "gate";

interface RunRow {
  id: string;
  name: string | null;
  project_id: string | null;
  project_dir: string | null;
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
  /** Operator stop persisted across generations (schema v2). */
  stopped: number;
  /** Per-run admission ceiling (schema v2). */
  max_concurrent: number | null;
  predecessor_id: string | null;
  successor_id: string | null;
  /** Digest of the plan the run is executing (schema v2). */
  plan_digest: string | null;
  created_by: string | null;
  /** SHA-256 of the exact script entry that issued the start (schema v4). */
  script_digest: string | null;
  /** Script invocation that created this run (schema v4). */
  invocation_id: string | null;
}

interface WaveRow {
  run_id: string;
  id: string;
  idx: number;
  status: WaveStatus;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  phase_id: string | null;
  /** 1 while the wave is a reserved hole (schema v6). */
  hole: number;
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
  /** Stable step key inside its phase (schema v2). */
  step_key: string | null;
  step_kind: string | null;
  /** Digest of the step's semantics used to decide result reuse. */
  semantics_digest: string | null;
  attempts: number;
  /** Clarification surfaced for an unknown side effect. */
  blocker: string | null;
  /** Source run of a reused retained result. */
  reused_from: string | null;
  reused_revision: number | null;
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
  /** Immutable attempt id; one per native submission (schema v2). */
  attempt_id: string | null;
  revision: number | null;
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
  daemon: number | null;
  action_id: string | null;
  revision: number | null;
}

interface OperationRow {
  id: string;
  run_id: string;
  kind: string;
  actor: string;
  reason: string | null;
  old_json: string | null;
  new_json: string | null;
  state: string;
  at: number;
}

interface PlanMetaRow {
  run_id: string;
  revision: number;
  digest: string;
  source_run_id: string | null;
  meta_json: string;
  createdAt: number;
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

export interface PlanStepRow {
  run_id: string;
  wave_id: string;
  step_id: string;
  kind: "script" | "gate";
  handler: string;
  handler_version: string;
  cwd: string | null;
  depends_json: string | null;
  status: PlanStepStatus;
  passed: number | null;
  data_json: string | null;
  reason: string | null;
  error: string | null;
  attempt_id: string;
  started_at: number;
  finished_at: number | null;
  reused_from: string | null;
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
  /** Durable provenance (daemon generation, operator action, revision). */
  origin?: EventOrigin;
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
  /** Optional mutable display name. Names may repeat across runs. */
  name?: string;
  /** Canonical project identity (see `canonicalProjectId`). */
  projectId?: string;
  /** Canonical absolute project directory. */
  projectDir?: string;
  /** Per-run admission ceiling. */
  maxConcurrent?: number;
  predecessorId?: string;
  planDigest?: string;
  createdBy?: string;
  /**
   * SHA-256 of the script entry that issued the start. A client-supplied
   * value, never derived by reading the script file.
   */
  scriptDigest?: string;
  /** Script invocation that started this run; shared across its runs. */
  invocationId?: string;
}

type RunPatch = Patch &
  Partial<
    Record<
      | "name"
      | "project_id"
      | "project_dir"
      | "predecessor_id"
      | "successor_id"
      | "plan_digest"
      | "created_by",
      string | null
    >
  >;

export interface WaveInsert {
  id: string;
  index: number;
  status: WaveStatus;
  createdAt: number;
  phaseId?: string;
  hole?: boolean;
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
  stepKey?: string;
  stepKind?: AgentStepKind;
  semanticsDigest?: string;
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
  attemptId?: string;
  revision?: number;
}

export interface OperationInsert {
  id: string;
  runId: string;
  kind: OperatorActionKind;
  actor: string;
  reason?: string;
  oldValue?: unknown;
  newValue?: unknown;
  at: number;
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

/**
 * Highest schema version this build understands. Bump it and append a step to
 * `MIGRATIONS` for every schema change; never edit a released step in place.
 */
export const SCHEMA_VERSION = 6;

/**
 * Frozen version-0 schema: the exact shape released before `user_version`
 * existed. Never edit it. Every schema change goes into `MIGRATIONS`, so a
 * brand-new database and a migrated pre-versioned database reach an identical
 * current schema by the same path.
 */
const SCHEMA_V0 = `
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

const RUN_PATCH_KEYS = [
  "status",
  "sealed",
  "error",
  "updated_at",
  "name",
  "project_id",
  "project_dir",
  "stopped",
  "max_concurrent",
  "predecessor_id",
  "successor_id",
  "plan_digest",
  "created_by",
] as const;
const WAVE_PATCH_KEYS = [
  "status",
  "started_at",
  "finished_at",
  "phase_id",
  "hole",
] as const;
const AGENT_PATCH_KEYS = [
  "status",
  "session_id",
  "turns",
  "next_prompt",
  "result_json",
  "error",
  "started_at",
  "finished_at",
  "step_key",
  "step_kind",
  "semantics_digest",
  "attempts",
  "blocker",
  "reused_from",
  "reused_revision",
] as const;
const TURN_PATCH_KEYS = [
  "state",
  "session_id",
  "receipt",
  "result_json",
  "error",
  "started_at",
  "finished_at",
  "attempt_id",
  "revision",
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

interface MigrationStep {
  /** Version the database has after the step commits. Strictly increasing. */
  version: number;
  /** Idempotent DDL. Runs inside the migration transaction. */
  up: (db: Database) => void;
}

/** `true` when the table already exists in this database. */
function tableExists(db: Database, table: string): boolean {
  return (
    db
      .query<{ name: string }, SQLQueryBindings[]>(
        `PRAGMA table_info("${table}")`,
      )
      .all().length > 0
  );
}

function addColumnIfMissing(
  db: Database,
  table: string,
  column: string,
  definition: string,
): void {
  // Idempotent so a partially-applied add (crash before the version bump) never
  // fails a retry.
  const columns = db
    .query<{ name: string }, SQLQueryBindings[]>(
      `PRAGMA table_info("${table}")`,
    )
    .all();
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

const MIGRATIONS: readonly MigrationStep[] = [
  {
    version: 1,
    // Named-run metadata. All nullable, so every legacy row stays readable and
    // the pre-versioned baseline keeps its IDs and history unchanged.
    up(db) {
      // A brand-new database has no `runs` yet; the baseline schema that is
      // created before the migration already carries these columns and indexes.
      if (!tableExists(db, "runs")) return;
      addColumnIfMissing(db, "runs", "name", "TEXT");
      addColumnIfMissing(db, "runs", "project_id", "TEXT");
      addColumnIfMissing(db, "runs", "project_dir", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS runs_name_idx ON runs (name, created_at)",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS runs_project_idx ON runs (project_id, created_at)",
      );
    },
  },
  {
    version: 2,
    // Durable operator state, operation receipts, plan metadata, immutable
    // attempt identity and event provenance. Lifecycle columns are nullable or
    // have a constant default, so every legacy row stays valid and behaves like
    // 0.1.1 (no stop, no ceiling, no lineage, no plan metadata).
    up(db) {
      if (tableExists(db, "runs")) {
        addColumnIfMissing(db, "runs", "stopped", "INTEGER NOT NULL DEFAULT 0");
        addColumnIfMissing(db, "runs", "max_concurrent", "INTEGER");
        addColumnIfMissing(db, "runs", "predecessor_id", "TEXT");
        addColumnIfMissing(db, "runs", "successor_id", "TEXT");
        addColumnIfMissing(db, "runs", "plan_digest", "TEXT");
        addColumnIfMissing(db, "runs", "created_by", "TEXT");
      }
      if (tableExists(db, "waves")) {
        addColumnIfMissing(db, "waves", "phase_id", "TEXT");
      }
      if (tableExists(db, "agents")) {
        addColumnIfMissing(db, "agents", "step_key", "TEXT");
        addColumnIfMissing(db, "agents", "step_kind", "TEXT");
        addColumnIfMissing(db, "agents", "semantics_digest", "TEXT");
        addColumnIfMissing(
          db,
          "agents",
          "attempts",
          "INTEGER NOT NULL DEFAULT 0",
        );
        addColumnIfMissing(db, "agents", "blocker", "TEXT");
        addColumnIfMissing(db, "agents", "reused_from", "TEXT");
        addColumnIfMissing(db, "agents", "reused_revision", "INTEGER");
        db.exec(
          "CREATE INDEX IF NOT EXISTS agents_step_idx ON agents (run_id, step_key)",
        );
      }
      if (tableExists(db, "turns")) {
        addColumnIfMissing(db, "turns", "attempt_id", "TEXT");
        addColumnIfMissing(db, "turns", "revision", "INTEGER");
        db.exec(
          "CREATE INDEX IF NOT EXISTS turns_attempt_idx ON turns (attempt_id)",
        );
      }
      if (tableExists(db, "events")) {
        addColumnIfMissing(db, "events", "daemon", "INTEGER");
        addColumnIfMissing(db, "events", "action_id", "TEXT");
        addColumnIfMissing(db, "events", "revision", "INTEGER");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS operations (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          actor TEXT NOT NULL,
          reason TEXT,
          old_json TEXT,
          new_json TEXT,
          state TEXT NOT NULL,
          at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS operations_run_idx ON operations (run_id, at, id);
        CREATE TABLE IF NOT EXISTS plan_meta (
          run_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          digest TEXT NOT NULL,
          source_run_id TEXT,
          meta_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, revision)
        );
        CREATE TABLE IF NOT EXISTS run_recovery (
          run_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          wave_id TEXT,
          agent_id TEXT,
          attempt_id TEXT,
          daemon INTEGER NOT NULL,
          action TEXT NOT NULL,
          reason TEXT NOT NULL,
          blocker TEXT,
          at INTEGER NOT NULL,
          PRIMARY KEY (run_id, seq)
        );
      `);
    },
  },
  {
    version: 3,
    // Recovery evidence for a turn whose native effect is unknown must survive
    // as a durable blocker. Additive and nullable so every older recovery row
    // (and every database created at v2) keeps its contents unchanged.
    up(db) {
      if (!tableExists(db, "run_recovery")) return;
      addColumnIfMissing(db, "run_recovery", "blocker", "TEXT");
    },
  },
  {
    version: 4,
    // Script provenance on the run. Both columns are nullable, so every legacy
    // run keeps its rows and simply reports no script digest, and a database
    // that never received a script start stays byte-compatible with v3 data.
    up(db) {
      if (!tableExists(db, "runs")) return;
      addColumnIfMissing(db, "runs", "script_digest", "TEXT");
      addColumnIfMissing(db, "runs", "invocation_id", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS runs_invocation_idx ON runs (invocation_id, created_at)",
      );
    },
  },
  {
    version: 5,
    // Durable script and gate rows. A run that declares no non-agent step gets
    // no rows, so its data is unchanged. A `running` row without `finished_at`
    // is an unknown effect on restart and is never replayed automatically.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS plan_steps (
          run_id TEXT NOT NULL,
          wave_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          handler TEXT NOT NULL,
          handler_version TEXT NOT NULL,
          cwd TEXT,
          depends_json TEXT,
          status TEXT NOT NULL,
          passed INTEGER,
          data_json TEXT,
          reason TEXT,
          error TEXT,
          attempt_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          reused_from TEXT,
          PRIMARY KEY (run_id, wave_id, step_id)
        );
        CREATE INDEX IF NOT EXISTS plan_steps_run_idx ON plan_steps (run_id, started_at);
        CREATE INDEX IF NOT EXISTS plan_steps_status_idx ON plan_steps (status);
      `);
      if (tableExists(db, "run_recovery")) {
        addColumnIfMissing(db, "run_recovery", "step_id", "TEXT");
      }
    },
  },
  {
    version: 6,
    // Reserved wave positions. A legacy wave has no hole, so every existing
    // plan keeps its order and behaves exactly as before.
    up(db) {
      if (!tableExists(db, "waves")) return;
      addColumnIfMissing(db, "waves", "hole", "INTEGER NOT NULL DEFAULT 0");
    },
  },
];

interface VersionRow {
  user_version: number;
}

function readSchemaVersion(db: Database): number {
  const row = db
    .query<VersionRow, SQLQueryBindings[]>("PRAGMA user_version")
    .get();
  return row?.user_version ?? 0;
}

function newerSchemaError(version: number): AgentFlowError {
  return new AgentFlowError(
    "conflict",
    `state database schema version ${version} is newer than the supported version ${SCHEMA_VERSION}; this build cannot open it — use a compatible newer AgentFlow build`,
    { stateSchemaVersion: version, supportedSchemaVersion: SCHEMA_VERSION },
  );
}

/**
 * Bring the database to `SCHEMA_VERSION` in a single write transaction that
 * also carries the bootstrap DDL. Does nothing when the database is already at
 * the current version, so reopening a migrated file mutates nothing.
 *
 * Compatibility is checked outside the transaction so no persistent change
 * happens first, then re-read under the write lock to avoid a race with another
 * process. The version advances with each step inside the same transaction, so
 * a crash leaves the database at the last complete version.
 */
function migrate(db: Database): void {
  const current = readSchemaVersion(db);
  if (current > SCHEMA_VERSION) throw newerSchemaError(current);
  if (current === SCHEMA_VERSION) return;
  db.transaction(() => {
    const version = readSchemaVersion(db);
    if (version > SCHEMA_VERSION) throw newerSchemaError(version);
    db.exec(SCHEMA_V0);
    for (const step of MIGRATIONS) {
      if (step.version <= version) continue;
      step.up(db);
      // `PRAGMA user_version` does not accept bind parameters.
      db.exec(`PRAGMA user_version = ${step.version}`);
    }
  }).immediate();
}

/**
 * Connection-level PRAGMAs that do not persist data (`journal_mode = WAL`
 * persists, so it is applied separately). Safe to run before the version check.
 */
function configureConnection(db: Database): void {
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

/**
 * Switch to WAL only if the file is not at a newer, unsupported version.
 * `journal_mode = WAL` writes the header, so it must never run before the
 * compatibility guard on a database this build cannot understand.
 */
function enableWal(db: Database): void {
  const current = readSchemaVersion(db);
  if (current > SCHEMA_VERSION) throw newerSchemaError(current);
  db.exec("PRAGMA journal_mode = WAL");
}

export class Store {
  private readonly db: Database;
  /**
   * Daemon generation stamped into durable event provenance. The engine sets
   * this to its own instance identity so log readers can tell generations apart.
   */
  generation = 0;
  /** Receipt id of the operator action currently being applied, if any. */
  private receiptOrigin?: { actionId: string };

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    try {
      // Non-persistent connection setup first, then the compatibility guard
      // before anything that could rewrite the file.
      configureConnection(this.db);
      enableWal(this.db);
      migrate(this.db);
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Ignore a failed close; report the original error.
      }
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  schemaVersion(): number {
    return readSchemaVersion(this.db);
  }

  tx<T>(fn: () => T): T {
    const transaction = this.db.transaction(fn);
    return (transaction as () => T)();
  }

  /** Bind all events emitted inside `fn` to one operator receipt id. */
  withReceipt<T>(actionId: string, fn: () => T): T {
    const previous = this.receiptOrigin;
    this.receiptOrigin = { actionId };
    try {
      return fn();
    } finally {
      this.receiptOrigin = previous;
    }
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
          (id, name, project_id, project_dir, strategy, request_json, profile_id,
           profile_json, adapter, sealed, status, created_at, updated_at,
           max_concurrent, predecessor_id, plan_digest, created_by,
           script_digest, invocation_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.name ?? null,
        run.projectId ?? null,
        run.projectDir ?? null,
        run.strategy,
        run.requestJson,
        run.profileId ?? null,
        run.profileJson ?? null,
        run.adapter,
        run.sealed ? 1 : 0,
        run.status,
        run.createdAt,
        run.createdAt,
        run.maxConcurrent ?? null,
        run.predecessorId ?? null,
        run.planDigest ?? null,
        run.createdBy ?? null,
        run.scriptDigest ?? null,
        run.invocationId ?? null,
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

  updateRun(id: string, patch: RunPatch): void {
    this.update("runs", "id = ?", [id], patch, RUN_PATCH_KEYS);
  }

  // --------------------------------------------------------------- waves

  insertWave(runId: string, wave: WaveInsert): void {
    this.db
      .query(
        `INSERT INTO waves (run_id, id, idx, status, created_at, phase_id, hole)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        wave.id,
        wave.index,
        wave.status,
        wave.createdAt,
        wave.phaseId ?? null,
        wave.hole === true ? 1 : 0,
      );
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
           strategy_input_json, status, created_at, step_key, step_kind, semantics_digest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        agent.stepKey ?? null,
        agent.stepKind ?? null,
        agent.semanticsDigest ?? null,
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
          (id, run_id, wave_id, agent_id, number, state, prompt, session_id,
           created_at, attempt_id, revision)
         VALUES (?, ?, ?, ?, ?, 'admitted', ?, ?, ?, ?, ?)`,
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
        turn.attemptId ?? turn.id,
        turn.revision ?? null,
      );
  }

  countActiveTurns(runId: string): number {
    const row = this.db
      .query<{ count: number }, SQLQueryBindings[]>(
        "SELECT COUNT(*) AS count FROM turns WHERE run_id = ? AND state IN ('admitted', 'running')",
      )
      .get(runId);
    return row?.count ?? 0;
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

  listDrainInterruptedTurnRows(reason: string): TurnRow[] {
    return this.db
      .query<TurnRow, [string]>(
        "SELECT * FROM turns WHERE state = 'interrupted' AND receipt IS NOT NULL AND error = ? ORDER BY created_at ASC",
      )
      .all(reason);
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

  recordArtifactVersion(
    input: Omit<Parameters<typeof stageArtifactVersion>[0], "db">,
  ) {
    return stageArtifactVersion({ ...input, db: this.db });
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
    // Any event written by this engine carries its generation; events inside an
    // operator action also carry that action's receipt id.
    const origin: EventOrigin = {
      daemon: this.generation === 0 ? at : this.generation,
      ...this.receiptOrigin,
      ...input.origin,
    };
    const result = this.db
      .query(
        `INSERT INTO events
          (run_id, type, wave_id, agent_id, data_json, at, daemon, action_id, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.type,
        input.waveId ?? null,
        input.agentId ?? null,
        input.data === undefined ? null : toJson(input.data),
        at,
        origin.daemon,
        origin.actionId ?? null,
        origin.revision ?? null,
      );
    return {
      seq: Number(result.lastInsertRowid),
      runId: input.runId,
      type: input.type,
      at,
      ...(input.waveId === undefined ? {} : { waveId: input.waveId }),
      ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
      ...(input.data === undefined ? {} : { data: input.data }),
      origin,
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
      ...(row.daemon === null
        ? {}
        : {
            origin: {
              daemon: row.daemon,
              ...(row.action_id === null ? {} : { actionId: row.action_id }),
              ...(row.revision === null ? {} : { revision: row.revision }),
            } satisfies EventOrigin,
          }),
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

  // ----------------------------------------------------------- operations

  getOperationRow(id: string): OperationRow | undefined {
    return (
      (this.db
        .query<OperationRow, SQLQueryBindings[]>(
          "SELECT * FROM operations WHERE id = ?",
        )
        .get(id) as OperationRow | null) ?? undefined
    );
  }

  listOperationRows(runId: string): OperationRow[] {
    return this.db
      .query<OperationRow, SQLQueryBindings[]>(
        "SELECT * FROM operations WHERE run_id = ? ORDER BY at ASC, id ASC",
      )
      .all(runId);
  }

  insertOperation(operation: OperationInsert): void {
    this.db
      .query(
        `INSERT INTO operations (id, run_id, kind, actor, reason, old_json, new_json, state, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', ?)`,
      )
      .run(
        operation.id,
        operation.runId,
        operation.kind,
        operation.actor,
        operation.reason ?? null,
        operation.oldValue === undefined ? null : toJson(operation.oldValue),
        operation.newValue === undefined ? null : toJson(operation.newValue),
        operation.at,
      );
  }

  // ---------------------------------------------------------- plan metadata

  insertPlanMeta(
    runId: string,
    entry: {
      revision: number;
      digest: string;
      sourceRunId?: string;
      meta: RunPlanMetadata;
      at: number;
    },
  ): void {
    this.db
      .query(
        `INSERT INTO plan_meta (run_id, revision, digest, source_run_id, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        entry.revision,
        entry.digest,
        entry.sourceRunId ?? null,
        toJson(entry.meta),
        entry.at,
      );
  }

  listPlanMetaRows(runId: string): PlanMetaRow[] {
    return this.db
      .query<PlanMetaRow, SQLQueryBindings[]>(
        "SELECT * FROM plan_meta WHERE run_id = ? ORDER BY revision ASC",
      )
      .all(runId);
  }

  getPlanMetaRow(runId: string, revision: number): PlanMetaRow | undefined {
    return (
      (this.db
        .query<PlanMetaRow, SQLQueryBindings[]>(
          "SELECT * FROM plan_meta WHERE run_id = ? AND revision = ?",
        )
        .get(runId, revision) as PlanMetaRow | null) ?? undefined
    );
  }

  // ------------------------------------------------------------- plan steps

  /**
   * Insert the declared non-agent steps of a run. Every row starts `pending`
   * with an attempt identity that is never reused, so a crash before the
   * handler settles is distinguishable from a scheduled step.
   */
  insertPlanStep(
    runId: string,
    step: {
      waveId: string;
      stepId: string;
      kind: "script" | "gate";
      handler: string;
      handlerVersion: string;
      cwd?: string;
      dependsOn?: PlanStepRef[];
      status?: PlanStepStatus;
      attemptId: string;
      startedAt: number;
      reusedFrom?: string;
    },
  ): void {
    this.db
      .query(
        `INSERT INTO plan_steps
          (run_id, wave_id, step_id, kind, handler, handler_version, cwd, depends_json,
           status, passed, data_json, reason, error, attempt_id, started_at, finished_at, reused_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, ?)`,
      )
      .run(
        runId,
        step.waveId,
        step.stepId,
        step.kind,
        step.handler,
        step.handlerVersion,
        step.cwd ?? null,
        step.dependsOn === undefined ? null : toJson(step.dependsOn),
        step.status ?? "pending",
        step.attemptId,
        step.startedAt,
        step.reusedFrom ?? null,
      );
  }

  getPlanStepRows(runId: string): PlanStepRow[] {
    return this.db
      .query<PlanStepRow, SQLQueryBindings[]>(
        "SELECT * FROM plan_steps WHERE run_id = ? ORDER BY started_at ASC, wave_id ASC, step_id ASC",
      )
      .all(runId);
  }

  /** Durable results of every declared step, in declaration order. */
  listPlanStepRowsForRun(runId: string): PlanStepResult[] {
    return this.getPlanStepRows(runId).map(planStepRowToResult);
  }

  getPlanStepRow(
    runId: string,
    waveId: string,
    stepId: string,
  ): PlanStepRow | undefined {
    return (
      (this.db
        .query<PlanStepRow, SQLQueryBindings[]>(
          "SELECT * FROM plan_steps WHERE run_id = ? AND wave_id = ? AND step_id = ?",
        )
        .get(runId, waveId, stepId) as PlanStepRow | null) ?? undefined
    );
  }

  /** Rows left `running` by a previous daemon: their effect is unknown. */
  listRunningPlanStepRows(runId?: string): PlanStepRow[] {
    if (runId === undefined) {
      return this.db
        .query<PlanStepRow, SQLQueryBindings[]>(
          "SELECT * FROM plan_steps WHERE status = 'running' ORDER BY run_id ASC, started_at ASC",
        )
        .all();
    }
    return this.db
      .query<PlanStepRow, SQLQueryBindings[]>(
        "SELECT * FROM plan_steps WHERE run_id = ? AND status = 'running' ORDER BY started_at ASC",
      )
      .all(runId);
  }

  updatePlanStep(
    runId: string,
    waveId: string,
    stepId: string,
    patch: Record<string, string | number | null | undefined>,
  ): void {
    const allowed = new Set([
      "status",
      "passed",
      "data_json",
      "reason",
      "error",
      "finished_at",
    ]);
    const keys = Object.keys(patch);
    if (keys.length === 0) return;
    for (const key of keys) {
      if (!allowed.has(key)) {
        throw new AgentFlowError(
          "internal",
          `plan step column ${key} is not patchable`,
        );
      }
    }
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values: SQLQueryBindings[] = keys.map((key) => {
      const value = patch[key];
      return value === undefined ? null : value;
    });
    this.db
      .query(
        `UPDATE plan_steps SET ${assignments} WHERE run_id = ? AND wave_id = ? AND step_id = ?`,
      )
      .run(...values, runId, waveId, stepId);
  }

  previousPlanStepResult(
    runId: string,
    waveId: string,
    stepId: string,
    attemptId: string,
  ): PlanStepResult | undefined {
    const row = this.db
      .query<PlanStepRow, SQLQueryBindings[]>(
        `SELECT * FROM plan_steps
         WHERE run_id = ? AND wave_id = ? AND step_id = ? AND attempt_id <> ?
           AND status IN ('succeeded', 'failed')
         ORDER BY finished_at DESC LIMIT 1`,
      )
      .get(runId, waveId, stepId, attemptId);
    return row === null ? undefined : planStepRowToResult(row);
  }

  // ------------------------------------------------------------- recovery

  /** Append one durable recovery item and return its stable sequence. */
  appendRecovery(
    runId: string,
    item: {
      daemon: number;
      action: RecoveryItem["action"];
      reason: string;
      waveId?: string;
      agentId?: string;
      stepId?: string;
      attemptId?: string;
      blocker?: string;
      at: number;
    },
  ): number {
    const row = this.db
      .query<{ seq: number }, SQLQueryBindings[]>(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM run_recovery WHERE run_id = ?",
      )
      .get(runId);
    const seq = row?.seq ?? 1;
    this.db
      .query(
        `INSERT INTO run_recovery
          (run_id, seq, wave_id, agent_id, step_id, attempt_id, daemon, action, reason, blocker, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        seq,
        item.waveId ?? null,
        item.agentId ?? null,
        item.stepId ?? null,
        item.attemptId ?? null,
        item.daemon,
        item.action,
        item.reason,
        item.blocker ?? null,
        item.at,
      );
    return seq;
  }

  listRecoveryItems(runId: string): RecoveryItem[] {
    const rows = this.db
      .query<
        {
          seq: number;
          wave_id: string | null;
          agent_id: string | null;
          step_id: string | null;
          attempt_id: string | null;
          daemon: number;
          action: RecoveryItem["action"];
          reason: string;
          blocker: string | null;
          at: number;
        },
        SQLQueryBindings[]
      >(
        "SELECT seq, wave_id, agent_id, step_id, attempt_id, daemon, action, reason, blocker, at FROM run_recovery WHERE run_id = ? ORDER BY seq ASC",
      )
      .all(runId);
    return rows.map((row) => ({
      runId,
      seq: row.seq,
      ...(row.wave_id === null ? {} : { waveId: row.wave_id }),
      ...(row.agent_id === null ? {} : { agentId: row.agent_id }),
      ...(row.step_id === null ? {} : { stepId: row.step_id }),
      ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }),
      daemon: row.daemon,
      action: row.action,
      reason: row.reason,
      ...(row.blocker === null ? {} : { blocker: row.blocker }),
      at: row.at,
    }));
  }

  // ------------------------------------------------------------- snapshots

  getRunSnapshot(id: string): RunSnapshot | undefined {
    const run = this.getRunRow(id);
    if (run === undefined) return undefined;
    const waves = this.getWaveRows(id);
    const agents = this.getAgentRows(id);
    const artifacts = this.getArtifactRows(id);
    const agentSnapshots = agents.map(agentRowToSnapshot);
    const stepResults = this.getPlanStepRows(id).map(planStepRowToResult);
    const waveSnapshots: WaveSnapshot[] = waves.map((wave) => {
      const steps = stepResults.filter((step) => step.waveId === wave.id);
      return {
        id: wave.id,
        index: wave.idx,
        status: wave.status,
        agents: agentSnapshots.filter((agent) => agent.waveId === wave.id),
        ...(wave.hole === 1 ? { hole: true } : {}),
        ...(steps.length === 0 ? {} : { steps }),
      };
    });
    return {
      id: run.id,
      status: run.status,
      strategy: run.strategy,
      ...(run.name === null ? {} : { name: run.name }),
      ...(run.stopped === 1 ? { stopped: true } : {}),
      ...(run.max_concurrent === null
        ? {}
        : { maxConcurrent: run.max_concurrent }),
      ...(run.predecessor_id === null
        ? {}
        : { predecessorId: run.predecessor_id }),
      ...(run.successor_id === null ? {} : { successorId: run.successor_id }),
      ...(() => {
        const revision = this.listPlanMetaRows(id).length;
        return revision === 0 ? {} : { revision };
      })(),
      activeTurns: this.countActiveTurns(id),
      ...(run.profile_id === null ? {} : { profile: run.profile_id }),
      ...(run.project_id === null ? {} : { projectId: run.project_id }),
      ...(run.project_dir === null ? {} : { projectDir: run.project_dir }),
      ...(run.script_digest === null
        ? {}
        : { scriptDigest: run.script_digest }),
      ...(run.invocation_id === null
        ? {}
        : { invocationId: run.invocation_id }),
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

/**
 * Stable project identity for a working directory.
 *
 * The directory is normalized to an absolute POSIX path: redundant separators,
 * `.` and `..` segments are folded lexically. Trailing separators are dropped so
 * the same project never produces two IDs. This is deliberately lexical rather
 * than filesystem-resolving so callers can compute identity for synthetic or
 * not-yet-created directories; the result is therefore `project_id`, and the
 * caller persists the normalized path separately as `project_dir`.
 */
export function canonicalProjectId(directory: string): string {
  if (typeof directory !== "string" || directory.trim() === "") {
    throw new AgentFlowError(
      "validation",
      "project directory must be a non-empty string",
    );
  }
  const unified = directory.replace(/\\/g, "/");
  const absolute = unified.startsWith("/");
  const segments: string[] = [];
  for (const segment of unified.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  const body = segments.join("/");
  if (absolute) return `/${body}`;
  return body === "" ? "." : body;
}

export function planStepRowToResult(row: PlanStepRow): PlanStepResult {
  const depends = fromJson<PlanStepRef[] | null>(row.depends_json, null);
  return {
    runId: row.run_id,
    waveId: row.wave_id,
    stepId: row.step_id,
    kind: row.kind,
    handler: row.handler,
    handlerVersion: row.handler_version,
    status: row.status,
    ...(row.passed === null ? {} : { passed: row.passed === 1 }),
    ...(row.data_json === null
      ? {}
      : { data: fromJson<unknown>(row.data_json, undefined) }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(depends === null ? {} : { dependsOn: depends }),
    attemptId: row.attempt_id,
    startedAt: row.started_at,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.reused_from === null ? {} : { reusedFrom: row.reused_from }),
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
