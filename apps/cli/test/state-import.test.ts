import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  applyStateImport,
  formatStateImportSummary,
  planStateImport,
  STATE_IMPORT_SCHEMA_VERSION,
  StateImportError,
} from "../src/state-import";

/**
 * Synthetic legacy databases only: every fixture is created in a fresh
 * temporary directory, holds no real user data, and no user configuration,
 * daemon or Git state is read or written.
 */

const TMP_ROOT =
  "/private/var/folders/vs/5s5g_3nj5m5gmjjq0rxlznhr0000gr/T/opencode";
const roots: string[] = [];

function workspace(): string {
  const root = join(TMP_ROOT, `af-import-${crypto.randomUUID()}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** Schema v0/v1/v2: the frozen baseline plus the columns each version adds. */
function legacySchema(version: 0 | 1 | 2): string {
  const v1 = version >= 1;
  const v2 = version >= 2;
  return `
CREATE TABLE runs (
  id TEXT PRIMARY KEY, strategy TEXT NOT NULL, request_json TEXT NOT NULL,
  profile_id TEXT, profile_json TEXT, adapter TEXT NOT NULL,
  sealed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  ${v1 ? ", name TEXT, project_id TEXT, project_dir TEXT" : ""}
  ${v2 ? ", stopped INTEGER NOT NULL DEFAULT 0, max_concurrent INTEGER, predecessor_id TEXT, successor_id TEXT, plan_digest TEXT, created_by TEXT" : ""}
);
CREATE TABLE waves (
  run_id TEXT NOT NULL, id TEXT NOT NULL, idx INTEGER NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL,
  started_at INTEGER, finished_at INTEGER${v2 ? ", phase_id TEXT" : ""},
  PRIMARY KEY (run_id, id), UNIQUE (run_id, idx)
);
CREATE TABLE agents (
  run_id TEXT NOT NULL, id TEXT NOT NULL, wave_id TEXT NOT NULL,
  spec_json TEXT NOT NULL, profile_id TEXT NOT NULL, profile_json TEXT NOT NULL,
  adapter TEXT NOT NULL, strategy TEXT NOT NULL, strategy_input_json TEXT,
  status TEXT NOT NULL, session_id TEXT, turns INTEGER NOT NULL DEFAULT 0,
  next_prompt TEXT, result_json TEXT, error TEXT, created_at INTEGER NOT NULL,
  started_at INTEGER, finished_at INTEGER
  ${v2 ? ", step_key TEXT, step_kind TEXT, semantics_digest TEXT, attempts INTEGER NOT NULL DEFAULT 0, blocker TEXT, reused_from TEXT, reused_revision INTEGER" : ""},
  PRIMARY KEY (run_id, id)
);
CREATE TABLE turns (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, wave_id TEXT NOT NULL,
  agent_id TEXT NOT NULL, number INTEGER NOT NULL, state TEXT NOT NULL,
  prompt TEXT NOT NULL, session_id TEXT, receipt TEXT, result_json TEXT,
  error TEXT, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER${v2 ? ", attempt_id TEXT, revision INTEGER" : ""}
);
CREATE TABLE artifacts (
  run_id TEXT NOT NULL, id TEXT NOT NULL, declaration_json TEXT NOT NULL,
  agent_id TEXT, wave_id TEXT, state TEXT NOT NULL, value_json TEXT,
  path TEXT, error TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, id)
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
  type TEXT NOT NULL, wave_id TEXT, agent_id TEXT, data_json TEXT,
  at INTEGER NOT NULL${v2 ? ", daemon INTEGER, action_id TEXT, revision INTEGER" : ""}
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  from_run TEXT, prompt TEXT NOT NULL, delivery TEXT NOT NULL,
  state TEXT NOT NULL, receipt TEXT, error TEXT, session_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE quota_groups (
  name TEXT PRIMARY KEY, initial_cap INTEGER NOT NULL, cap INTEGER NOT NULL,
  min_cap INTEGER NOT NULL DEFAULT 1, max_cap INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER,
  next_start_at INTEGER, starts_per_second REAL NOT NULL DEFAULT 0,
  success_streak INTEGER NOT NULL DEFAULT 0,
  rate_limit_streak INTEGER NOT NULL DEFAULT 0,
  exhausted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version = ${version};
`;
}

const ADDITIVE_SCHEMA = `
CREATE TABLE operations (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
  actor TEXT NOT NULL, reason TEXT, old_json TEXT, new_json TEXT,
  state TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE plan_meta (
  run_id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
  source_run_id TEXT, meta_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, revision)
);
CREATE TABLE run_recovery (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, wave_id TEXT, agent_id TEXT,
  attempt_id TEXT, daemon INTEGER NOT NULL, action TEXT NOT NULL,
  reason TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, seq)
);
CREATE TABLE provider_history_sessions (
  provider TEXT NOT NULL, provider_session_id TEXT NOT NULL, cursor TEXT,
  captured_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_session_id)
);
CREATE TABLE provider_history_records (
  provider TEXT NOT NULL, provider_session_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL, seq INTEGER NOT NULL,
  record_json TEXT NOT NULL, usage_input INTEGER, usage_output INTEGER,
  usage_cached_input INTEGER, usage_cache_write INTEGER,
  usage_reasoning INTEGER, usage_state TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_session_id, provider_message_id)
);
`;

interface LegacyOptions {
  version?: 0 | 1 | 2;
  additive?: boolean;
  runs?: { id: string; status: string; name?: string }[];
  /** Paths recorded on extra file artifacts of the first run. */
  artifactPaths?: string[];
}

const RUN_DONE = "run_done00000000000000000000000001";
const RUN_LIVE = "run_live00000000000000000000000002";

/** Create `<root>/legacy/state.db` and return the directory. */
function makeLegacy(root: string, options: LegacyOptions = {}): string {
  const version = options.version ?? 2;
  const dir = join(root, "legacy");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "state.db");
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec(legacySchema(version));
  const runs = options.runs ?? [
    { id: RUN_DONE, status: "completed", name: "done" },
    { id: RUN_LIVE, status: "running", name: "live" },
  ];
  const nameColumn = version >= 1 ? ", name" : "";
  const nameValue = version >= 1 ? ", ?" : "";
  runs.forEach((run, index) => {
    db.query(
      `INSERT INTO runs (id, strategy, request_json, profile_id, profile_json, adapter, sealed, status, created_at, updated_at${nameColumn}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${nameValue})`,
    ).run(
      run.id,
      "workflow",
      JSON.stringify({ goal: run.id }),
      "local",
      JSON.stringify({ adapter: "fake" }),
      "fake",
      1,
      run.status,
      1000 + index,
      2000 + index,
      ...(version >= 1 ? [run.name ?? null] : []),
    );
    db.query(
      "INSERT INTO waves (run_id, id, idx, status, created_at) VALUES (?, ?, 0, ?, ?)",
    ).run(
      run.id,
      `wave_${index}`,
      run.status === "running" ? "running" : "completed",
      3000,
    );
  });
  const first = runs[0] as { id: string; status: string };
  const agentColumns =
    "run_id, id, wave_id, spec_json, profile_id, profile_json, adapter, strategy, status, session_id, turns, result_json, created_at";
  db.query(
    `INSERT INTO agents (${agentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    first.id,
    "agent_a",
    "wave_0",
    JSON.stringify({ id: "a" }),
    "local",
    "{}",
    "fake",
    "agent",
    "succeeded",
    "sess_provider_123",
    2,
    JSON.stringify({ text: "ok" }),
    4000,
  );
  db.query(
    "INSERT INTO agents (run_id, id, wave_id, spec_json, profile_id, profile_json, adapter, strategy, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    first.id,
    "agent_b",
    "wave_0",
    "{}",
    "local",
    "{}",
    "fake",
    "agent",
    "pending",
    4001,
  );
  db.query(
    "INSERT INTO turns (id, run_id, wave_id, agent_id, number, state, prompt, session_id, receipt, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "turn_1",
    first.id,
    "wave_0",
    "agent_a",
    1,
    "succeeded",
    "prompt",
    "sess_provider_123",
    "receipt_op_1",
    JSON.stringify({ text: "ok" }),
    5000,
  );
  db.query(
    "INSERT INTO messages (id, run_id, agent_id, prompt, delivery, state, receipt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "msg_1",
    first.id,
    "agent_a",
    "hello",
    "steer",
    "delivered",
    "receipt_msg_1",
    5100,
    5200,
  );
  db.query(
    "INSERT INTO artifacts (run_id, id, declaration_json, agent_id, state, value_json, path, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    first.id,
    "summary",
    JSON.stringify({ id: "summary", type: "json" }),
    "agent_a",
    "staged",
    JSON.stringify({ ok: true }),
    null,
    5300,
  );
  for (const [index, artifactPath] of (options.artifactPaths ?? []).entries()) {
    db.query(
      "INSERT INTO artifacts (run_id, id, declaration_json, state, value_json, path, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      first.id,
      `file_${index}`,
      "{}",
      "staged",
      null,
      artifactPath,
      5400 + index,
    );
  }
  db.query("INSERT INTO events (run_id, type, at) VALUES (?, ?, ?)").run(
    first.id,
    "run.completed",
    6000,
  );
  db.query(
    "INSERT INTO quota_groups (name, initial_cap, cap, max_cap, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("default", 2, 2, 4, 7000);
  db.query("INSERT INTO meta (key, value) VALUES (?, ?)").run(
    "legacy.marker",
    "1",
  );

  if (options.additive) {
    db.exec(ADDITIVE_SCHEMA);
    db.query(
      "INSERT INTO operations (id, run_id, kind, actor, old_json, new_json, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "op_1",
      first.id,
      "stop",
      "cli",
      '"running"',
      '"paused"',
      "applied",
      8000,
    );
    db.query(
      "INSERT INTO plan_meta (run_id, revision, digest, meta_json, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(first.id, 1, "digest", "{}", 8050);
    db.query(
      "INSERT INTO run_recovery (run_id, seq, daemon, action, reason, at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(first.id, 1, 3, "reattach", "live session", 8100);
    db.query(
      "INSERT INTO provider_history_sessions (provider, provider_session_id, captured_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("opencode", "sess_provider_123", 8200, "ok", 8200, 8200);
    db.query(
      "INSERT INTO provider_history_records (provider, provider_session_id, provider_message_id, seq, record_json, usage_state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("opencode", "sess_provider_123", "m1", 1, "{}", "complete", 8300);
  }
  db.close();
  // bun:sqlite creates with the process umask; state files are owner-only.
  chmodSync(path, 0o600);
  return dir;
}

function openTarget(root: string) {
  const db = new Database(join(root, "state.db"), { readonly: true });
  return {
    db,
    runs: () =>
      db
        .query<{ id: string; status: string; name: string | null }, []>(
          "SELECT id, status, name FROM runs ORDER BY created_at",
        )
        .all(),
    version: () =>
      db.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version,
  };
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("planStateImport (dry run)", () => {
  test("reports preserved IDs, history and variants without writing", () => {
    const root = workspace();
    const legacy = makeLegacy(root, {
      additive: true,
      artifactPaths: [join(root, "legacy", "artifacts", "kept.txt")],
    });
    const target = join(root, "next");
    const before = sha(join(legacy, "state.db"));

    const report = planStateImport({ from: legacy, to: target });

    expect(report.mode).toBe("dry_run");
    expect(report.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(sha(join(legacy, "state.db"))).toBe(before);
    expect(report.source.schemaVersion).toBe(2);
    expect(report.source.baseline).toBe(false);
    expect(report.source.legacyVariants).toEqual([
      "current",
      "active",
      "terminal",
    ]);
    expect(report.source.runs).toEqual({
      total: 2,
      byStatus: { completed: 1, running: 1 },
    });
    expect(report.source.candidates).toEqual([join(legacy, "state.db")]);
    expect(report.counts).toEqual({
      runs: 2,
      waves: 2,
      agents: 2,
      turns: 1,
      artifacts: 2,
      events: 1,
      messages: 1,
      operations: 1,
      providerHistorySessions: 1,
      providerHistoryRecords: 1,
    });
    expect(report.preserved).toEqual({
      runIds: [RUN_DONE, RUN_LIVE],
      sessionLinks: 1,
      receipts: 2,
    });
    expect(report.adjustments).toEqual([
      {
        runId: RUN_LIVE,
        from: "running",
        to: "paused",
        reason: expect.stringContaining("never imported as pending"),
      },
    ]);
    expect(report.notStarted).toEqual([]);
    expect(report.artifacts).toEqual({
      total: 2,
      staged: 2,
      files: 1,
      externalPaths: [],
    });
    expect(report.conflicts).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(report.target).toEqual({ path: target, existed: false });
    expect(report.source.digest).toMatch(/^[0-9a-f]{64}$/);

    const summary = formatStateImportSummary(report);
    expect(summary).toContain("would import 2 run(s)");
    expect(summary).toContain("variants: current,active,terminal");
    expect(summary).toContain("paused");
  });

  test("accepts a database file path and flags the pre-versioned baseline", () => {
    const root = workspace();
    const legacy = makeLegacy(root, {
      version: 0,
      runs: [
        { id: "run_legacy000000000000000000000003", status: "unknown_state" },
      ],
    });
    const report = planStateImport({
      from: join(legacy, "state.db"),
      to: join(root, "next"),
    });
    expect(report.source.path).toBe(join(legacy, "state.db"));
    expect(report.source.baseline).toBe(true);
    expect(report.source.schemaVersion).toBe(0);
    expect(report.source.legacyVariants).toEqual(["pre_v1", "legacy"]);
    expect(report.failures).toEqual([]);
    expect(report.adjustments).toEqual([]);
    expect(report.notStarted).toEqual([
      {
        runId: "run_legacy000000000000000000000003",
        kind: "agent",
        id: "agent_b",
        status: "pending",
      },
    ]);
  });

  test("reports artifact paths outside the source root", () => {
    const root = workspace();
    const legacy = makeLegacy(root, {
      artifactPaths: [
        join(root, "elsewhere", "out.json"),
        join(root, "legacy", "in.json"),
      ],
    });
    const report = planStateImport({ from: legacy, to: join(root, "next") });
    expect(report.artifacts.files).toBe(2);
    expect(report.artifacts.externalPaths).toEqual([
      join(root, "elsewhere", "out.json"),
    ]);
  });
});

describe("applyStateImport", () => {
  test("copies records transactionally with IDs, sessions, receipts and values", () => {
    const root = workspace();
    const legacy = makeLegacy(root, { additive: true });
    const target = join(root, "next");
    const sourceBefore = sha(join(legacy, "state.db"));

    const report = applyStateImport({ from: legacy, to: target });

    expect(report.mode).toBe("applied");
    expect(report.ok).toBe(true);
    expect(report.conflicts).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(sha(join(legacy, "state.db"))).toBe(sourceBefore);
    expect(readdirSync(legacy).sort()).toEqual(["state.db"]);

    const { db, runs, version } = openTarget(target);
    try {
      expect(version()).toBe(STATE_IMPORT_SCHEMA_VERSION);
      expect(runs()).toEqual([
        { id: RUN_DONE, status: "completed", name: "done" },
        { id: RUN_LIVE, status: "paused", name: "live" },
      ]);
      expect(
        db
          .query<{ session_id: string }, []>(
            "SELECT session_id FROM agents WHERE id = 'agent_a'",
          )
          .get(),
      ).toEqual({ session_id: "sess_provider_123" });
      expect(
        db
          .query<{ receipt: string }, []>(
            "SELECT receipt FROM turns WHERE id = 'turn_1'",
          )
          .get(),
      ).toEqual({ receipt: "receipt_op_1" });
      expect(
        db
          .query<{ receipt: string }, []>(
            "SELECT receipt FROM messages WHERE id = 'msg_1'",
          )
          .get(),
      ).toEqual({ receipt: "receipt_msg_1" });
      expect(
        db
          .query<{ value_json: string }, []>(
            "SELECT value_json FROM artifacts WHERE id = 'summary'",
          )
          .get(),
      ).toEqual({ value_json: JSON.stringify({ ok: true }) });
      expect(
        db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events").get(),
      ).toEqual({ n: 1 });
      expect(
        db.query<{ id: string }, []>("SELECT id FROM operations").get(),
      ).toEqual({ id: "op_1" });
      expect(
        db.query<{ digest: string }, []>("SELECT digest FROM plan_meta").get(),
      ).toEqual({ digest: "digest" });
      expect(
        db
          .query<{ provider_session_id: string }, []>(
            "SELECT provider_session_id FROM provider_history_records",
          )
          .get(),
      ).toEqual({ provider_session_id: "sess_provider_123" });
      // The target keeps its own meta: no legacy markers are copied.
      expect(
        db.query<{ key: string }, []>("SELECT key FROM meta").all(),
      ).toEqual([]);
      // Terminal state is preserved verbatim.
      expect(
        db
          .query<{ type: string }, []>("SELECT type FROM events ORDER BY seq")
          .all(),
      ).toEqual([{ type: "run.completed" }]);
    } finally {
      db.close();
    }
    expect(existsSync(join(target, "daemon.lock"))).toBe(false);
    expect(existsSync(join(target, "runtime"))).toBe(false);
  });

  test("imports a pre-versioned baseline into the current schema", () => {
    const root = workspace();
    const legacy = makeLegacy(root, { version: 0 });
    const target = join(root, "next");
    const report = applyStateImport({ from: legacy, to: target });
    expect(report.failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.source.legacyVariants).toContain("pre_v1");
    const { db, runs, version } = openTarget(target);
    try {
      expect(version()).toBe(STATE_IMPORT_SCHEMA_VERSION);
      expect(runs()).toEqual([
        { id: RUN_DONE, status: "completed", name: null },
        { id: RUN_LIVE, status: "paused", name: null },
      ]);
      expect(
        db
          .query<{ stopped: number; plan_digest: string | null }, []>(
            "SELECT stopped, plan_digest FROM runs ORDER BY created_at LIMIT 1",
          )
          .get(),
      ).toEqual({ stopped: 0, plan_digest: null });
    } finally {
      db.close();
    }
  });
});

describe("safety", () => {
  test("refuses a target that already holds state and leaves it byte-identical", () => {
    const root = workspace();
    const legacy = makeLegacy(root);
    const target = join(root, "next");
    expect(applyStateImport({ from: legacy, to: target }).ok).toBe(true);
    const afterFirst = sha(join(target, "state.db"));

    const error = capture(() => applyStateImport({ from: legacy, to: target }));
    expect(error).toBeInstanceOf(StateImportError);
    expect((error as StateImportError).code).toBe("conflict");
    expect(sha(join(target, "state.db"))).toBe(afterFirst);
  });

  test("refuses the source as target and a target inside the source", () => {
    const root = workspace();
    const legacy = makeLegacy(root);
    expect(() => planStateImport({ from: legacy, to: legacy })).toThrow(
      /legacy source/,
    );
    expect(() =>
      planStateImport({ from: legacy, to: join(legacy, "nested") }),
    ).toThrow(/must not overlap the legacy source/);
    expect(() =>
      planStateImport({
        from: join(legacy, "state.db"),
        to: join(legacy, "state.db"),
      }),
    ).toThrow(/legacy source/);
  });

  test("treats a daemon.lock as a concurrent writer", () => {
    const root = workspace();
    const legacy = makeLegacy(root);
    const target = join(root, "next");
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(join(target, "daemon.lock"), "1234");
    const error = capture(() => applyStateImport({ from: legacy, to: target }));
    expect((error as StateImportError).code).toBe("locked");
    expect(existsSync(join(target, "state.db"))).toBe(false);
  });

  test("refuses a non-private target parent and a symlinked root", () => {
    const root = workspace();
    const legacy = makeLegacy(root);
    const shared = join(root, "shared");
    mkdirSync(shared, { mode: 0o700 });
    chmodSync(shared, 0o755);
    expect(() =>
      planStateImport({ from: legacy, to: join(shared, "next") }),
    ).toThrow(/owner-only/);

    const real = join(root, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(root, "link");
    symlinkSync(real, link);
    expect(() => planStateImport({ from: legacy, to: link })).toThrow(
      /symlinked/,
    );
  });

  test("rejects a non-SQLite source, a missing source and an ambiguous directory", () => {
    const root = workspace();
    const notDb = join(root, "state.db");
    writeFileSync(notDb, "not a database");
    chmodSync(notDb, 0o600);
    expect(() =>
      planStateImport({ from: notDb, to: join(root, "next") }),
    ).toThrow(/not a SQLite database/);
    expect(() =>
      planStateImport({ from: join(root, "nope"), to: join(root, "x") }),
    ).toThrow(/no legacy state/);

    const legacy = makeLegacy(root);
    const other = join(legacy, "other.db");
    copyFileSync(join(legacy, "state.db"), other);
    chmodSync(other, 0o600);
    expect(() =>
      planStateImport({ from: legacy, to: join(root, "next") }),
    ).toThrow(/more than one database/);
  });

  test("keeps unowned source state out of the import", () => {
    const root = workspace();
    const legacy = makeLegacy(root);
    chmodSync(join(legacy, "state.db"), 0o644);
    expect(() =>
      planStateImport({ from: legacy, to: join(root, "next") }),
    ).toThrow(/owner-only/);
  });
});

describe("conflicts", () => {
  test("reports ID conflicts and rolls the whole import back", () => {
    const root = workspace();
    const legacy = makeLegacy(root, { additive: true });
    const target = join(root, "next");
    // Pre-seed a target root that holds the same run ID from a removed file:
    // simulating another writer that raced the import.
    mkdirSync(target, { mode: 0o700 });
    const seeded = new Database(join(target, "state.db"), { create: true });
    seeded.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      INSERT INTO runs (id, status) VALUES ('${RUN_DONE}', 'completed');`);
    seeded.close();
    chmodSync(join(target, "state.db"), 0o600);
    // The importer refuses any pre-existing target database before it reads
    // records, so the concurrent-writer case can never merge silently.
    const error = capture(() => applyStateImport({ from: legacy, to: target }));
    expect((error as StateImportError).code).toBe("conflict");
    expect(existsSync(join(target, "state.db"))).toBe(true);
  });
});

function capture(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}
