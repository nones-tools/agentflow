import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * One-way legacy state import (`agentflow state import --from <dir|db>`).
 *
 * Copies the records of an existing AgentFlow SQLite state database into a new
 * target root in one write transaction, keeping run, wave, agent, turn, message
 * and operation IDs, provider sessions, receipts, artifact values and terminal
 * outcomes. The helper is deliberately self-contained: it never opens the core
 * `Store` (so no scheduler starts), never writes to the source, and is exposed
 * through one small surface for the CLI router:
 *
 *   planStateImport({ from, to })  -> dry-run report, writes nothing
 *   applyStateImport({ from, to }) -> transactional apply, returns the report
 *
 * Safety rules:
 * - the source is opened read-only, and its bytes plus `-wal`/`-shm` sidecars
 *   are hashed and re-checked before commit so a concurrent writer aborts the
 *   import instead of producing a torn copy;
 * - the target must be an explicit new root inside an existing owner-only
 *   directory, distinct from the source, with no symlinked root or database;
 * - a target root holding a `state.db` or `daemon.lock` belongs to another
 *   writer and is refused, including idempotent re-runs;
 * - an ID conflict is reported and the whole transaction rolls back, so the
 *   target is never half-imported;
 * - active execution is never imported as `pending`: a run that was executing
 *   becomes `paused` (recoverable with `continue`), and its unfinished steps
 *   are listed under `notStarted` for an explicit operator decision.
 */

/** Highest source/target schema this build imports or writes (`Store` v2). */
export const STATE_IMPORT_SCHEMA_VERSION = 2;
/** Canonical database filename inside a state root. */
export const STATE_DB_FILE = "state.db";
/** Tables the import understands, in dependency order. */
export const STATE_IMPORT_TABLES = [
  "meta",
  "runs",
  "waves",
  "agents",
  "turns",
  "artifacts",
  "events",
  "messages",
  "quota_groups",
  "operations",
  "plan_meta",
  "run_recovery",
  "provider_history_sessions",
  "provider_history_records",
] as const;

export type ImportTable = (typeof STATE_IMPORT_TABLES)[number];

/** Schema executed in the target so it opens without a further migration. */
const TARGET_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, strategy TEXT NOT NULL, request_json TEXT NOT NULL,
  profile_id TEXT, profile_json TEXT, adapter TEXT NOT NULL,
  sealed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  name TEXT, project_id TEXT, project_dir TEXT,
  stopped INTEGER NOT NULL DEFAULT 0, max_concurrent INTEGER,
  predecessor_id TEXT, successor_id TEXT, plan_digest TEXT, created_by TEXT
);
CREATE INDEX IF NOT EXISTS runs_name_idx ON runs (name, created_at);
CREATE INDEX IF NOT EXISTS runs_project_idx ON runs (project_id, created_at);
CREATE TABLE IF NOT EXISTS waves (
  run_id TEXT NOT NULL, id TEXT NOT NULL, idx INTEGER NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL,
  started_at INTEGER, finished_at INTEGER, phase_id TEXT,
  PRIMARY KEY (run_id, id), UNIQUE (run_id, idx)
);
CREATE TABLE IF NOT EXISTS agents (
  run_id TEXT NOT NULL, id TEXT NOT NULL, wave_id TEXT NOT NULL,
  spec_json TEXT NOT NULL, profile_id TEXT NOT NULL, profile_json TEXT NOT NULL,
  adapter TEXT NOT NULL, strategy TEXT NOT NULL, strategy_input_json TEXT,
  status TEXT NOT NULL, session_id TEXT, turns INTEGER NOT NULL DEFAULT 0,
  next_prompt TEXT, result_json TEXT, error TEXT, created_at INTEGER NOT NULL,
  started_at INTEGER, finished_at INTEGER,
  step_key TEXT, step_kind TEXT, semantics_digest TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, blocker TEXT,
  reused_from TEXT, reused_revision INTEGER,
  PRIMARY KEY (run_id, id)
);
CREATE INDEX IF NOT EXISTS agents_wave_idx ON agents (run_id, wave_id);
CREATE INDEX IF NOT EXISTS agents_step_idx ON agents (run_id, step_key);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, wave_id TEXT NOT NULL,
  agent_id TEXT NOT NULL, number INTEGER NOT NULL, state TEXT NOT NULL,
  prompt TEXT NOT NULL, session_id TEXT, receipt TEXT, result_json TEXT,
  error TEXT, created_at INTEGER NOT NULL, started_at INTEGER,
  finished_at INTEGER, attempt_id TEXT, revision INTEGER
);
CREATE INDEX IF NOT EXISTS turns_agent_idx ON turns (run_id, agent_id, number);
CREATE INDEX IF NOT EXISTS turns_state_idx ON turns (state);
CREATE INDEX IF NOT EXISTS turns_attempt_idx ON turns (attempt_id);
CREATE TABLE IF NOT EXISTS artifacts (
  run_id TEXT NOT NULL, id TEXT NOT NULL, declaration_json TEXT NOT NULL,
  agent_id TEXT, wave_id TEXT, state TEXT NOT NULL, value_json TEXT,
  path TEXT, error TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, id)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
  type TEXT NOT NULL, wave_id TEXT, agent_id TEXT, data_json TEXT,
  at INTEGER NOT NULL, daemon INTEGER, action_id TEXT, revision INTEGER
);
CREATE INDEX IF NOT EXISTS events_run_seq_idx ON events (run_id, seq);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  from_run TEXT, prompt TEXT NOT NULL, delivery TEXT NOT NULL,
  state TEXT NOT NULL, receipt TEXT, error TEXT, session_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_run_idx ON messages (run_id, created_at);
CREATE TABLE IF NOT EXISTS quota_groups (
  name TEXT PRIMARY KEY, initial_cap INTEGER NOT NULL, cap INTEGER NOT NULL,
  min_cap INTEGER NOT NULL DEFAULT 1, max_cap INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER,
  next_start_at INTEGER, starts_per_second REAL NOT NULL DEFAULT 0,
  success_streak INTEGER NOT NULL DEFAULT 0,
  rate_limit_streak INTEGER NOT NULL DEFAULT 0,
  exhausted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
  actor TEXT NOT NULL, reason TEXT, old_json TEXT, new_json TEXT,
  state TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS operations_run_idx ON operations (run_id, at, id);
CREATE TABLE IF NOT EXISTS plan_meta (
  run_id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
  source_run_id TEXT, meta_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, revision)
);
CREATE TABLE IF NOT EXISTS run_recovery (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, wave_id TEXT, agent_id TEXT,
  attempt_id TEXT, daemon INTEGER NOT NULL, action TEXT NOT NULL,
  reason TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, seq)
);
CREATE TABLE IF NOT EXISTS provider_history_sessions (
  provider TEXT NOT NULL, provider_session_id TEXT NOT NULL, cursor TEXT,
  captured_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_session_id)
);
CREATE TABLE IF NOT EXISTS provider_history_records (
  provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL, seq INTEGER NOT NULL,
  record_json TEXT NOT NULL, usage_input INTEGER, usage_output INTEGER,
  usage_cached_input INTEGER, usage_cache_write INTEGER,
  usage_reasoning INTEGER, usage_state TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_session_id, provider_message_id)
);
CREATE INDEX IF NOT EXISTS provider_history_records_page_idx
  ON provider_history_records (provider, provider_session_id, seq);
`;

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);
const KNOWN_RUN_STATUSES: ReadonlySet<string> = new Set([
  ...TERMINAL_RUN_STATUSES,
  "idle",
  "paused",
  "running",
]);

/**
 * `current`: schema v2. `pre_v1`: pre-versioned baseline (v0). `active`: a run
 * was executing. `legacy`: a status value this build does not know.
 * `terminal`: an already-finished outcome is present. `partial`: some data
 * cannot be imported or narrowed by this build.
 */
export type LegacyVariant =
  "current" | "pre_v1" | "active" | "legacy" | "terminal" | "partial";

export type ImportConflictKind =
  | "run"
  | "wave"
  | "agent"
  | "turn"
  | "artifact"
  | "message"
  | "operation"
  | "plan_meta"
  | "run_recovery"
  | "provider_history_session"
  | "provider_history_record";

export interface ImportConflict {
  kind: ImportConflictKind;
  /** Source primary key; `a/b` for composite keys, `a#n` for revisions. */
  id: string;
  runId?: string;
}

export interface ImportRunAdjustment {
  runId: string;
  from: string;
  to: string;
  reason: string;
}

export interface ImportNotStarted {
  runId: string;
  kind: "agent" | "turn";
  id: string;
  status: string;
}

export interface StateImportReport {
  /** `dry_run` wrote nothing; `applied` committed and was verified. */
  mode: "dry_run" | "applied";
  ok: boolean;
  source: {
    path: string;
    /** Same-directory databases considered for discovery. */
    candidates: string[];
    schemaVersion: number;
    /** True for a pre-versioned baseline without `user_version`. */
    baseline: boolean;
    /** Known source tables this build does not import. */
    unknownTables: string[];
    legacyVariants: LegacyVariant[];
    runs: { total: number; byStatus: Record<string, number> };
    /** SHA-256 over the source file and any present WAL sidecars. */
    digest: string;
  };
  target: { path: string; existed: boolean };
  /** Source rows per table (copied rows for `applied`). */
  records: Record<ImportTable, number>;
  counts: {
    runs: number;
    waves: number;
    agents: number;
    turns: number;
    artifacts: number;
    events: number;
    messages: number;
    operations: number;
    providerHistorySessions: number;
    providerHistoryRecords: number;
  };
  /** IDs the source has and an import keeps unchanged. */
  preserved: {
    runIds: string[];
    /** Agent rows carrying a provider session link. */
    sessionLinks: number;
    /** Turn and message rows carrying an operation receipt. */
    receipts: number;
  };
  /** Status rewrites so active execution never resumes as pending. */
  adjustments: ImportRunAdjustment[];
  /** Unfinished steps that stay paused until an operator resumes the run. */
  notStarted: ImportNotStarted[];
  conflicts: ImportConflict[];
  /** Media this helper does not copy: reported, never guessed. */
  artifacts: {
    total: number;
    staged: number;
    files: number;
    /** Recorded artifact paths outside the source root. */
    externalPaths: string[];
  };
  /** Source variants or failures that narrow the claim; empty means exact. */
  failures: string[];
}

export interface StateImportOptions {
  /** State root directory or a `state.db` file to read. */
  from: string;
  /** New state root that receives `state.db`. Never the source. */
  to: string;
}

export class StateImportError extends Error {
  readonly code: "validation" | "conflict" | "locked" | "not_found" | "failed";

  constructor(code: StateImportError["code"], message: string) {
    super(message);
    this.name = "StateImportError";
    this.code = code;
  }
}

/** `<root>/daemon.lock`, written by a daemon that owns the state root. */
export function stateImportLockPath(root: string): string {
  return join(resolve(root), "daemon.lock");
}

/** Dry run: read the legacy source and plan the copy without writing. */
export function planStateImport(
  options: StateImportOptions,
): StateImportReport {
  const source = resolveSource(options.from);
  const targetRoot = resolveTarget(options.to, source);
  const db = openSourceDatabase(source);
  try {
    const plan = buildPlan(source, targetRoot, db);
    plan.report.mode = "dry_run";
    return plan.report;
  } finally {
    db.close();
  }
}

/**
 * Apply: create the target root and copy every record in one immediate
 * transaction. The source stays read-only; a conflict or any failure rolls the
 * whole transaction back and leaves only the empty root behind.
 */
export function applyStateImport(
  options: StateImportOptions,
): StateImportReport {
  const source = resolveSource(options.from);
  const targetRoot = resolveTarget(options.to, source);
  const db = openSourceDatabase(source);
  try {
    const plan = buildPlan(source, targetRoot, db);
    plan.report.mode = "applied";
    copyInto(plan);
    plan.report.ok =
      plan.report.failures.length === 0 && plan.report.conflicts.length === 0;
    return plan.report;
  } finally {
    db.close();
  }
}

/** Deterministic one-line summary for CLI output; no timestamps. */
export function formatStateImportSummary(report: StateImportReport): string {
  const verb = report.mode === "applied" ? "imported" : "would import";
  const parts = [
    `${verb} ${report.counts.runs} run(s), ${report.counts.waves} wave(s), ${report.counts.agents} step(s), ${report.counts.turns} turn(s), ${report.counts.artifacts} artifact(s), ${report.counts.providerHistorySessions} provider session(s)`,
    `source schema v${report.source.schemaVersion}`,
    `variants: ${report.source.legacyVariants.join(",") || "none"}`,
  ];
  if (report.adjustments.length > 0) {
    parts.push(
      `${report.adjustments.length} active run(s) paused, never imported as pending`,
    );
  }
  if (report.conflicts.length > 0)
    parts.push(`${report.conflicts.length} conflict(s)`);
  if (report.failures.length > 0)
    parts.push(`${report.failures.length} failure(s)`);
  if (!report.ok) parts.push("nothing committed");
  return parts.join("; ");
}

// --- source -----------------------------------------------------------------

interface WatchedFile {
  path: string;
  size: number;
  digest: string;
}

interface SourceSnapshot {
  path: string;
  root: string;
  candidates: string[];
  baseline: boolean;
  schemaVersion: number;
  unknownTables: string[];
  failures: string[];
  watched: WatchedFile[];
}

function resolveSource(from: string): SourceSnapshot {
  if (typeof from !== "string" || from.trim() === "") {
    throw new StateImportError(
      "validation",
      "--from needs a legacy state directory or database",
    );
  }
  const resolved = resolve(from);
  const info = lstatQuiet(resolved);
  if (info === undefined) {
    throw new StateImportError("not_found", `no legacy state at ${resolved}`);
  }
  if (info.isDirectory()) {
    const inner = join(resolved, STATE_DB_FILE);
    let discovered: string[] = [];
    try {
      discovered = readdirSync(resolved)
        .filter((name) => name.endsWith(".db"))
        .sort()
        .map((name) => join(resolved, name));
    } catch (error) {
      throw new StateImportError(
        "validation",
        `cannot read the legacy state directory ${resolved}: ${errorMessage(error)}`,
      );
    }
    const candidates = discovered.includes(inner)
      ? [inner, ...discovered.filter((entry) => entry !== inner)]
      : discovered;
    if (candidates.length === 0) {
      throw new StateImportError(
        "not_found",
        `no ${STATE_DB_FILE} or legacy *.db inside ${resolved}`,
      );
    }
    const files = candidates.filter((entry) => lstatQuiet(entry)?.isFile());
    if (files.length === 0) {
      throw new StateImportError(
        "not_found",
        `the legacy state directory ${resolved} has no readable database file`,
      );
    }
    if (files.length > 1) {
      throw new StateImportError(
        "validation",
        `the legacy state directory ${resolved} holds more than one database (${files.map((entry) => basename(entry)).join(", ")}); pass the database explicitly`,
      );
    }
    return probeSource(
      realpathSync(files[0] as string),
      realpathSync(resolved),
      candidates,
    );
  }
  if (!info.isFile()) {
    throw new StateImportError(
      "validation",
      `the legacy state path is not a file or directory: ${resolved}`,
    );
  }
  const path = realpathSync(resolved);
  return probeSource(path, dirname(path), [resolved]);
}

function probeSource(
  path: string,
  root: string,
  candidates: string[],
): SourceSnapshot {
  assertOwnerOnly(path, "legacy state database");
  if (!hasSqliteMagic(path)) {
    throw new StateImportError(
      "validation",
      `${path} is not a SQLite database; the legacy state must be AgentFlow's state.db`,
    );
  }
  const watched = watchSource(path);
  const db = new Database(path, { readonly: true });
  try {
    const tables = new Set(
      db
        .query<{ name: string }, SQLQueryBindings[]>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )
        .all()
        .map((row) => row.name),
    );
    if (!tables.has("runs")) {
      throw new StateImportError(
        "validation",
        `${path} has no runs table; it is not an AgentFlow state database`,
      );
    }
    const runColumns = new Set(
      db
        .query<{ name: string }, SQLQueryBindings[]>("PRAGMA table_info(runs)")
        .all()
        .map((row) => row.name),
    );
    for (const required of ["id", "status", "created_at"]) {
      if (!runColumns.has(required)) {
        throw new StateImportError(
          "validation",
          `${path} has a runs table without the required "${required}" column; it is not an intact AgentFlow state database`,
        );
      }
    }
    const integrity = db
      .query<{ integrity_check: string }, SQLQueryBindings[]>(
        "PRAGMA integrity_check",
      )
      .get();
    if (integrity?.integrity_check !== "ok") {
      throw new StateImportError(
        "validation",
        `the legacy source failed PRAGMA integrity_check: ${integrity?.integrity_check ?? "no result"}`,
      );
    }
    const schemaVersion =
      db
        .query<{ user_version: number }, SQLQueryBindings[]>(
          "PRAGMA user_version",
        )
        .get()?.user_version ?? 0;
    if (schemaVersion > STATE_IMPORT_SCHEMA_VERSION) {
      throw new StateImportError(
        "validation",
        `legacy source schema version ${schemaVersion} is newer than supported version ${STATE_IMPORT_SCHEMA_VERSION}; use the newer AgentFlow build to import it`,
      );
    }
    const unknownTables = [...tables]
      .filter(
        (name) =>
          !(STATE_IMPORT_TABLES as readonly string[]).includes(name) &&
          !name.startsWith("sqlite_"),
      )
      .sort();
    const failures: string[] = [];
    if (unknownTables.length > 0) {
      failures.push(
        `source tables not imported by this build: ${unknownTables.join(", ")}`,
      );
    }
    return {
      path,
      root,
      candidates,
      baseline: schemaVersion === 0,
      schemaVersion,
      unknownTables,
      failures,
      watched,
    };
  } finally {
    db.close();
  }
}

/**
 * Open the source read-only. `query_only` is belt and braces: the handle can
 * only ever read, so the original file is never modified by an import.
 */
function openSourceDatabase(source: SourceSnapshot): Database {
  // Plain read-only handle: `PRAGMA query_only = ON` would itself write the
  // database header on some builds. Read-only is the only guarantee needed.
  return new Database(source.path, { readonly: true });
}

function watchSource(path: string): WatchedFile[] {
  const watched: WatchedFile[] = [];
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    const info = lstatQuiet(candidate);
    if (info === undefined || !info.isFile()) continue;
    watched.push({
      path: candidate,
      size: info.size,
      digest: sha256File(candidate),
    });
  }
  return watched;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function hasSqliteMagic(path: string): boolean {
  const size = statSync(path).size;
  if (size < 16) return false;
  const fd = openSync(path, "r");
  try {
    const buffer = new Uint8Array(16);
    if (readSync(fd, buffer, 0, 16, 0) !== 16) return false;
    return new TextDecoder().decode(buffer) === "SQLite format 3\u0000";
  } finally {
    closeSync(fd);
  }
}

// --- target -----------------------------------------------------------------

function resolveTarget(to: string, source: SourceSnapshot): string {
  if (typeof to !== "string" || to.trim() === "") {
    throw new StateImportError("validation", "--to needs the new state root");
  }
  const root = resolve(to);
  if (root === source.root || root === source.path) {
    throw new StateImportError(
      "validation",
      `the import target is the legacy source (${root}); import into a new root and keep the original`,
    );
  }

  const parent = dirname(root);
  const parentInfo = lstatQuiet(parent);
  if (parentInfo === undefined || !parentInfo.isDirectory()) {
    throw new StateImportError(
      "validation",
      `the parent of the import target must be an existing directory: ${parent}`,
    );
  }
  assertOwnerOnly(parent, "target parent");
  const parentReal = realpathSync(parent);
  // A target beside the source root is fine. A target that would sit inside
  // the source root, be created as its parent, or contain the source path is
  // never allowed, so the original can never be overwritten or swallowed.
  if (
    isInside(parentReal, source.root) || // target is at or below the source root
    (isInside(source.root, parentReal) &&
      parentReal !== dirname(source.root)) ||
    isInside(root, source.path) || // target root equals or contains source.db
    isInside(source.path, root) // target would replace source.db
  ) {
    throw new StateImportError(
      "validation",
      `the import target must not overlap the legacy source (${source.root}); choose a new root`,
    );
  }

  const rootInfo = lstatQuiet(root);
  if (rootInfo !== undefined) {
    if (rootInfo.isSymbolicLink()) {
      throw new StateImportError(
        "validation",
        `refusing a symlinked import target root: ${root}`,
      );
    }
    if (!rootInfo.isDirectory()) {
      throw new StateImportError(
        "validation",
        `the import target root exists and is not a directory: ${root}`,
      );
    }
    assertOwnerOnly(root, "target root");
  }

  const dbPath = join(root, STATE_DB_FILE);
  const dbInfo = lstatQuiet(dbPath);
  if (dbInfo !== undefined) {
    if (dbInfo.isSymbolicLink()) {
      throw new StateImportError(
        "validation",
        `refusing a symlinked target database: ${dbPath}`,
      );
    }
    // Any existing database means another writer owns this root. Refused even
    // for a re-run so import can never merge into live state.
    throw new StateImportError(
      "conflict",
      `the target root already holds ${STATE_DB_FILE} (${dbPath}); import needs an empty, new root`,
    );
  }
  assertNoWriter(root);
  return root;
}

/**
 * An existing root must be empty: any other file means another tool or a
 * half-finished import owns it. `daemon.lock` is reported as a live writer.
 */
function assertEmptyTarget(root: string): void {
  const info = lstatQuiet(root);
  if (info === undefined) return;
  const entries = readdirSync(root);
  if (entries.includes("daemon.lock")) {
    throw new StateImportError(
      "locked",
      `a daemon owns ${root} (${stateImportLockPath(root)}); shut it down before importing`,
    );
  }
  if (entries.length > 0) {
    throw new StateImportError(
      "conflict",
      `the target root is not empty (${entries.slice(0, 5).join(", ")}${entries.length > 5 ? ", …" : ""}); import needs an empty, new root`,
    );
  }
}

function assertNoWriter(root: string): void {
  const lock = stateImportLockPath(root);
  if (existsSync(lock)) {
    throw new StateImportError(
      "locked",
      `a daemon owns ${root} (${lock}); shut it down before importing`,
    );
  }
}

function assertOwnerOnly(path: string, label: string): void {
  if (typeof process.getuid !== "function") return;
  const info = statSync(path);
  const mode = info.mode & 0o777;
  if (info.uid !== process.getuid() || (mode & 0o077) !== 0) {
    throw new StateImportError(
      "validation",
      `refusing ${label} ${path}: it is not owner-only (mode ${mode.toString(8)})`,
    );
  }
}

/** True when `child` is `parent` or lies below it after normalisation. */
function isInside(child: string, parent: string): boolean {
  const normalChild = resolve(child);
  const normalParent = resolve(parent);
  return (
    normalChild === normalParent || normalChild.startsWith(`${normalParent}/`)
  );
}

// --- plan -------------------------------------------------------------------

interface Plan {
  source: SourceSnapshot;
  targetRoot: string;
  report: StateImportReport;
  /** Source tables present. */
  tables: Set<string>;
  /** Column names per imported table. */
  columns: Map<ImportTable, string[]>;
}

function buildPlan(
  source: SourceSnapshot,
  targetRoot: string,
  db: Database,
): Plan {
  const tables = new Set(
    db
      .query<{ name: string }, SQLQueryBindings[]>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((row) => row.name),
  );
  const columns = new Map<ImportTable, string[]>();
  const records = Object.fromEntries(
    STATE_IMPORT_TABLES.map((table) => [table, 0]),
  ) as Record<ImportTable, number>;
  for (const table of STATE_IMPORT_TABLES) {
    if (table === "meta" || !tables.has(table)) continue;
    columns.set(
      table,
      db
        .query<{ name: string }, SQLQueryBindings[]>(
          `PRAGMA table_info("${table}")`,
        )
        .all()
        .map((row) => row.name),
    );
    records[table] = countRows(db, table);
  }

  const runRows = db
    .query<{ id: string; status: string }, SQLQueryBindings[]>(
      "SELECT id, status FROM runs ORDER BY created_at, id",
    )
    .all();
  const byStatus: Record<string, number> = {};
  for (const row of runRows)
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;

  const adjustments: ImportRunAdjustment[] = [];
  const notStarted: ImportNotStarted[] = [];
  for (const row of runRows) {
    if (row.status === "running") {
      adjustments.push({
        runId: row.id,
        from: row.status,
        to: "paused",
        reason:
          "active execution is never imported as pending; resume with continue",
      });
      notStarted.push(
        ...unfinishedSteps(db, tables, row.id, ["pending", "running"]),
      );
    } else if (row.status !== "completed" && row.status !== "cancelled") {
      notStarted.push(
        ...unfinishedSteps(db, tables, row.id, ["pending", "running"]),
      );
    }
  }

  const artifactRows = tables.has("artifacts")
    ? db
        .query<
          { state: string; path: string | null; value_json: string | null },
          SQLQueryBindings[]
        >("SELECT state, path, value_json FROM artifacts")
        .all()
    : [];
  const externalPaths = new Set<string>();
  let staged = 0;
  let files = 0;
  for (const row of artifactRows) {
    if (row.state === "staged") staged += 1;
    const path = row.path ?? artifactPathFromValue(row.value_json);
    if (path === undefined || !path.startsWith("/")) continue;
    files += 1;
    if (!isInside(path, source.root)) externalPaths.add(path);
  }

  const sessionLinks = tables.has("agents")
    ? numberOf(
        db,
        "SELECT COUNT(*) AS n FROM agents WHERE session_id IS NOT NULL",
      )
    : 0;
  const receipts =
    (tables.has("turns")
      ? numberOf(
          db,
          "SELECT COUNT(*) AS n FROM turns WHERE receipt IS NOT NULL",
        )
      : 0) +
    (tables.has("messages")
      ? numberOf(
          db,
          "SELECT COUNT(*) AS n FROM messages WHERE receipt IS NOT NULL",
        )
      : 0);

  const variants = legacyVariants(source, byStatus, adjustments.length > 0);
  const report: StateImportReport = {
    mode: "dry_run",
    ok: true,
    source: {
      path: source.path,
      candidates: source.candidates,
      schemaVersion: source.schemaVersion,
      baseline: source.baseline,
      unknownTables: source.unknownTables,
      legacyVariants: variants,
      runs: { total: runRows.length, byStatus },
      digest: createHash("sha256")
        .update(source.watched.map((entry) => entry.digest).join(":"))
        .digest("hex"),
    },
    target: { path: targetRoot, existed: existsSync(targetRoot) },
    records,
    counts: {
      runs: records.runs,
      waves: records.waves,
      agents: records.agents,
      turns: records.turns,
      artifacts: records.artifacts,
      events: records.events,
      messages: records.messages,
      operations: records.operations,
      providerHistorySessions: records.provider_history_sessions,
      providerHistoryRecords: records.provider_history_records,
    },
    preserved: { runIds: runRows.map((row) => row.id), sessionLinks, receipts },
    adjustments,
    notStarted,
    conflicts: [],
    artifacts: {
      total: records.artifacts,
      staged,
      files,
      externalPaths: [...externalPaths].sort(),
    },
    failures: [...source.failures],
  };
  return { source, targetRoot, report, tables, columns };
}

function countRows(db: Database, table: string): number {
  return numberOf(db, `SELECT COUNT(*) AS n FROM "${table}"`);
}

function numberOf(db: Database, sql: string): number {
  return db.query<{ n: number }, SQLQueryBindings[]>(sql).get()?.n ?? 0;
}

function unfinishedSteps(
  db: Database,
  tables: Set<string>,
  runId: string,
  statuses: string[],
): ImportNotStarted[] {
  const found: ImportNotStarted[] = [];
  const marks = statuses.map(() => "?").join(", ");
  if (tables.has("agents")) {
    for (const row of db
      .query<{ id: string; status: string }, SQLQueryBindings[]>(
        `SELECT id, status FROM agents WHERE run_id = ? AND status IN (${marks}) ORDER BY created_at, id`,
      )
      .all(runId, ...statuses)) {
      found.push({ runId, kind: "agent", id: row.id, status: row.status });
    }
  }
  if (tables.has("turns")) {
    for (const row of db
      .query<{ id: string; state: string }, SQLQueryBindings[]>(
        `SELECT id, state FROM turns WHERE run_id = ? AND state IN (${marks}) ORDER BY created_at, id`,
      )
      .all(runId, ...statuses)) {
      found.push({ runId, kind: "turn", id: row.id, status: row.state });
    }
  }
  return found;
}

function legacyVariants(
  source: SourceSnapshot,
  byStatus: Record<string, number>,
  adjusted: boolean,
): LegacyVariant[] {
  const variants = new Set<LegacyVariant>();
  if (source.schemaVersion >= STATE_IMPORT_SCHEMA_VERSION)
    variants.add("current");
  if (source.schemaVersion === 0) variants.add("pre_v1");
  if ((byStatus.running ?? 0) > 0 || adjusted) variants.add("active");
  if (Object.keys(byStatus).some((status) => !KNOWN_RUN_STATUSES.has(status))) {
    variants.add("legacy");
  }
  if (source.failures.length > 0) variants.add("partial");
  if (
    Object.keys(byStatus).some((status) => TERMINAL_RUN_STATUSES.has(status))
  ) {
    variants.add("terminal");
  }
  const order: LegacyVariant[] = [
    "current",
    "pre_v1",
    "active",
    "legacy",
    "terminal",
    "partial",
  ];
  return order.filter((variant) => variants.has(variant));
}

function artifactPathFromValue(value: string | null): string | undefined {
  if (value === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "string") return parsed;
    if (isRecord(parsed) && typeof parsed.path === "string") return parsed.path;
  } catch {
    // A non-JSON artifact value carries no path.
  }
  return undefined;
}

// --- copy -------------------------------------------------------------------

interface ConflictProbe {
  kind: ImportConflictKind;
  sql: string;
  params: (row: Record<string, SQLQueryBindings>) => SQLQueryBindings[];
}

function conflictProbe(table: ImportTable): ConflictProbe | undefined {
  const single = {
    runs: "run",
    turns: "turn",
    messages: "message",
    operations: "operation",
  } as const;
  if (table in single) {
    return {
      kind: single[table as keyof typeof single],
      sql: `SELECT 1 FROM "${table}" WHERE id = ?`,
      params: (row) => [row.id as string],
    };
  }
  switch (table) {
    case "waves":
    case "agents":
    case "artifacts": {
      const kind =
        table === "waves" ? "wave" : table === "agents" ? "agent" : "artifact";
      return {
        kind,
        sql: `SELECT 1 FROM "${table}" WHERE run_id = ? AND id = ?`,
        params: (row) => [row.run_id as string, row.id as string],
      };
    }
    case "plan_meta":
      return {
        kind: "plan_meta",
        sql: "SELECT 1 FROM plan_meta WHERE run_id = ? AND revision = ?",
        params: (row) => [row.run_id as string, row.revision as number],
      };
    case "run_recovery":
      return {
        kind: "run_recovery",
        sql: "SELECT 1 FROM run_recovery WHERE run_id = ? AND seq = ?",
        params: (row) => [row.run_id as string, row.seq as number],
      };
    case "provider_history_sessions":
      return {
        kind: "provider_history_session",
        sql: "SELECT 1 FROM provider_history_sessions WHERE provider = ? AND provider_session_id = ?",
        params: (row) => [
          row.provider as string,
          row.provider_session_id as string,
        ],
      };
    case "provider_history_records":
      return {
        kind: "provider_history_record",
        sql: "SELECT 1 FROM provider_history_records WHERE provider = ? AND provider_session_id = ? AND provider_message_id = ?",
        params: (row) => [
          row.provider as string,
          row.provider_session_id as string,
          row.provider_message_id as string,
        ],
      };
    default:
      return undefined;
  }
}

function conflictId(
  kind: ImportConflictKind,
  row: Record<string, SQLQueryBindings>,
): string {
  switch (kind) {
    case "run":
    case "turn":
    case "message":
    case "operation":
      return String(row.id);
    case "provider_history_session":
      return `${String(row.provider)}/${String(row.provider_session_id)}`;
    case "provider_history_record":
      return `${String(row.provider)}/${String(row.provider_session_id)}/${String(row.provider_message_id)}`;
    case "plan_meta":
    case "run_recovery":
      return `${String(row.run_id)}#${String(kind === "plan_meta" ? row.revision : row.seq)}`;
    default:
      return `${String(row.run_id)}/${String(row.id)}`;
  }
}

/** Table a conflict kind belongs to, for post-copy count checks. */
const KIND_TABLE: Record<ImportConflictKind, ImportTable> = {
  run: "runs",
  wave: "waves",
  agent: "agents",
  turn: "turns",
  artifact: "artifacts",
  message: "messages",
  operation: "operations",
  plan_meta: "plan_meta",
  run_recovery: "run_recovery",
  provider_history_session: "provider_history_sessions",
  provider_history_record: "provider_history_records",
};

function copyInto(plan: Plan): void {
  const { source, targetRoot, report } = plan;
  mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  // Re-check under the caller's control just before the database exists.
  assertEmptyTarget(targetRoot);
  const targetPath = join(targetRoot, STATE_DB_FILE);
  let target: Database | undefined;
  let committed = false;
  try {
    // A source opened under `query_only` is re-read inside the transaction; the
    // plan's counts and adjustments stay authoritative for the report.
    const sourceDb = openSourceDatabase(source);
    try {
      target = new Database(targetPath, { create: true, strict: true });
      target.exec("PRAGMA journal_mode = DELETE");
      target.exec("PRAGMA synchronous = FULL");
      target
        .transaction(() => {
          assertSourceUnchanged(source);
          target?.exec(TARGET_SCHEMA);
          copyTables(plan, sourceDb, target as Database);
          failOnConflicts(plan);
          applyAdjustments(plan, target as Database);
          (target as Database).exec(
            `PRAGMA user_version = ${STATE_IMPORT_SCHEMA_VERSION}`,
          );
          (target as Database).exec("PRAGMA integrity_check");
          verifyTarget(plan, target as Database);
          assertSourceUnchanged(source);
        })
        .immediate();
      committed = true;
    } finally {
      target?.close();
      sourceDb.close();
    }
    const fd = openSync(targetPath, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    report.ok = false;
    report.failures.push(errorMessage(error));
    // Leave no half-created database; only the empty root may remain.
    try {
      if (existsSync(targetPath)) unlinkSync(targetPath);
      for (const sidecar of ["-wal", "-shm", "-journal"]) {
        if (existsSync(`${targetPath}${sidecar}`))
          unlinkSync(`${targetPath}${sidecar}`);
      }
      if (!committed && readdirSync(targetRoot).length === 0)
        rmdirSync(targetRoot);
    } catch {
      // Best effort: the report already states that nothing was committed.
    }
  }
}

function copyTables(plan: Plan, sourceDb: Database, targetDb: Database): void {
  const { report, columns } = plan;
  const inserts = new Map<string, Statement>();
  for (const table of STATE_IMPORT_TABLES) {
    if (!plan.tables.has(table) || table === "meta") continue;
    const names = columns.get(table);
    if (names === undefined || names.length === 0) continue;
    const selection = names.join(", ");
    const order = names.includes("created_at")
      ? " ORDER BY created_at"
      : names.includes("at")
        ? " ORDER BY at"
        : "";
    const rows = sourceDb
      .query<Record<string, SQLQueryBindings>, SQLQueryBindings[]>(
        `SELECT ${selection} FROM "${table}"${order}`,
      )
      .all();
    if (rows.length === 0) continue;
    const probe = conflictProbe(table);
    const insertSql = `INSERT INTO "${table}" (${selection}) VALUES (${names
      .map(() => "?")
      .join(", ")})`;
    for (const row of rows) {
      if (probe !== undefined) {
        // `get()` yields `null` (not `undefined`) when no row matches.
        if (targetDb.query(probe.sql).get(...probe.params(row)) != null) {
          report.conflicts.push({
            kind: probe.kind,
            id: conflictId(probe.kind, row),
            ...(typeof row.run_id === "string" ? { runId: row.run_id } : {}),
          });
          continue;
        }
      }
      let insert = inserts.get(insertSql);
      if (insert === undefined) {
        insert = targetDb.prepare(insertSql);
        inserts.set(insertSql, insert);
      }
      insert.run(...names.map((name) => row[name] ?? null));
    }
  }
}

/**
 * Recorded conflicts abort the transaction before it commits: preserving IDs is
 * not negotiable, so the target is either a complete copy or untouched.
 */
function failOnConflicts(plan: Plan): void {
  const conflicts = plan.report.conflicts;
  if (conflicts.length === 0) return;
  const sample = conflicts
    .slice(0, 5)
    .map((entry) => `${entry.kind} ${entry.id}`)
    .join(", ");
  throw new StateImportError(
    "conflict",
    `${conflicts.length} ID conflict(s) with the target (${sample}${conflicts.length > 5 ? ", …" : ""}); nothing was imported`,
  );
}

/**
 * A run imported while executing must not resume as pending. `paused` keeps it
 * recoverable with `continue`; finished and cancelled runs keep their status.
 */
function applyAdjustments(plan: Plan, targetDb: Database): void {
  if (plan.report.adjustments.length === 0) return;
  const update = targetDb.prepare("UPDATE runs SET status = ? WHERE id = ?");
  for (const adjustment of plan.report.adjustments) {
    update.run(adjustment.to, adjustment.runId);
  }
}

function verifyTarget(plan: Plan, targetDb: Database): void {
  const { report, columns } = plan;
  const conflictCount = new Map<ImportTable, number>();
  for (const conflict of report.conflicts) {
    const table = KIND_TABLE[conflict.kind];
    conflictCount.set(table, (conflictCount.get(table) ?? 0) + 1);
  }
  for (const table of STATE_IMPORT_TABLES) {
    if (table === "meta" || !plan.tables.has(table)) continue;
    const present = columns.get(table)?.length ?? 0;
    if (present === 0) continue;
    const expected = report.records[table] - (conflictCount.get(table) ?? 0);
    const actual = countRows(targetDb, table);
    if (actual !== expected) {
      throw new StateImportError(
        "failed",
        `post-import check failed: ${table} holds ${actual} row(s), expected ${expected}`,
      );
    }
  }
  const version = targetDb
    .query<{ user_version: number }, SQLQueryBindings[]>("PRAGMA user_version")
    .get()?.user_version;
  if (version !== STATE_IMPORT_SCHEMA_VERSION) {
    throw new StateImportError(
      "failed",
      `post-import check failed: target schema version is ${version}`,
    );
  }
  const conflicts = new Set(report.conflicts.map((entry) => entry.id));
  const missingRun = report.preserved.runIds.find((id) => {
    if (conflicts.has(id)) return false;
    return (
      targetDb
        .query<{ id: string }, SQLQueryBindings[]>(
          "SELECT id FROM runs WHERE id = ?",
        )
        .get(id) === null
    );
  });
  if (missingRun !== undefined) {
    throw new StateImportError(
      "failed",
      `post-import check failed: run ID ${missingRun} did not reach the target`,
    );
  }
  for (const adjustment of report.adjustments) {
    if (conflicts.has(adjustment.runId)) continue;
    const row = targetDb
      .query<{ status: string }, SQLQueryBindings[]>(
        "SELECT status FROM runs WHERE id = ?",
      )
      .get(adjustment.runId);
    if (row?.status !== adjustment.to) {
      throw new StateImportError(
        "failed",
        `post-import check failed: run ${adjustment.runId} is ${row?.status ?? "missing"}, expected ${adjustment.to}`,
      );
    }
  }
}

function assertSourceUnchanged(source: SourceSnapshot): void {
  for (const watched of source.watched) {
    if (!existsSync(watched.path)) {
      throw new StateImportError(
        "conflict",
        `the legacy source changed while importing (${basename(watched.path)} disappeared); nothing was imported`,
      );
    }
    if (sha256File(watched.path) !== watched.digest) {
      throw new StateImportError(
        "conflict",
        `the legacy source changed while importing (${basename(watched.path)}); nothing was imported`,
      );
    }
  }
  const walPath = `${source.path}-wal`;
  if (
    !source.watched.some((entry) => entry.path === walPath) &&
    existsSync(walPath)
  ) {
    throw new StateImportError(
      "conflict",
      "a write-ahead log appeared for the legacy source while importing; another writer opened it",
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lstatQuiet(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}
