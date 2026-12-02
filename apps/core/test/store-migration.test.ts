import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  AgentFlowError,
  SCHEMA_VERSION,
  Store,
  canonicalProjectId,
  createEngine,
} from "../src/index";
import type { RunPlan, Strategy } from "../src/index";
import { FakeAdapter, profile, removeDir, tempStateDir } from "./harness";

/**
 * The exact DDL shipped before `PRAGMA user_version` existed. Tests recreate it
 * verbatim so a legacy database is real migration input, not a mock.
 */
const LEGACY_SCHEMA = `
CREATE TABLE runs (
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
CREATE TABLE waves (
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
CREATE TABLE agents (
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
CREATE INDEX agents_wave_idx ON agents (run_id, wave_id);
CREATE TABLE turns (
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
CREATE INDEX turns_agent_idx ON turns (run_id, agent_id, number);
CREATE INDEX turns_state_idx ON turns (state);
CREATE TABLE artifacts (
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
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  wave_id TEXT,
  agent_id TEXT,
  data_json TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX events_run_seq_idx ON events (run_id, seq);
CREATE TABLE messages (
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
CREATE INDEX messages_run_idx ON messages (run_id, created_at);
CREATE TABLE quota_groups (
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
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const LEGACY_RUN_ID = "run-legacy-1";
const LEGACY_AGENT_ID = "agent-legacy-1";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

function tempRoot(): string {
  const dir = tempStateDir("agentflow-migration-");
  cleanups.push(() => removeDir(dir));
  return dir;
}

/** Create a pre-versioned database with representative legacy history. */
function seedLegacyDatabase(dbPath: string): void {
  const db = new Database(dbPath, { create: true });
  try {
    db.exec(LEGACY_SCHEMA);
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get();
    expect(version?.user_version).toBe(0);
    const now = 1_700_000_000_000;
    db.query(
      `INSERT INTO runs (id, strategy, request_json, profile_id, profile_json, adapter,
        sealed, status, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      LEGACY_RUN_ID,
      "plan",
      '{"strategy":"plan","input":{"waves":[]}}',
      "default",
      '{"id":"default","adapter":"fake","settings":{}}',
      "fake",
      1,
      "completed",
      null,
      now,
      now + 5,
    );
    db.query(
      `INSERT INTO waves (run_id, id, idx, status, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(LEGACY_RUN_ID, "wave-1", 0, "completed", now, now, now + 5);
    db.query(
      `INSERT INTO agents (run_id, id, wave_id, spec_json, profile_id, profile_json,
        adapter, strategy, strategy_input_json, status, session_id, turns, next_prompt,
        result_json, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      LEGACY_RUN_ID,
      LEGACY_AGENT_ID,
      "wave-1",
      '{"id":"agent-legacy-1","prompt":"legacy prompt","cwd":"/tmp"}',
      "default",
      '{"id":"default","adapter":"fake","settings":{}}',
      "fake",
      "plan",
      null,
      "succeeded",
      "session-legacy-1",
      1,
      null,
      '{"status":"succeeded","text":"ok"}',
      null,
      now,
      now,
      now + 5,
    );
    db.query(
      `INSERT INTO turns (id, run_id, wave_id, agent_id, number, state, prompt,
        session_id, receipt, result_json, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "turn-legacy-1",
      LEGACY_RUN_ID,
      "wave-1",
      LEGACY_AGENT_ID,
      1,
      "succeeded",
      "legacy prompt",
      "session-legacy-1",
      "receipt-legacy-1",
      '{"status":"succeeded","text":"ok"}',
      null,
      now,
      now,
      now + 5,
    );
    db.query(
      `INSERT INTO artifacts (run_id, id, declaration_json, agent_id, wave_id, state,
        value_json, path, error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      LEGACY_RUN_ID,
      "artifact-1",
      '{"id":"artifact-1","type":"text"}',
      LEGACY_AGENT_ID,
      "wave-1",
      "staged",
      '"hello"',
      "/tmp/legacy-artifact.txt",
      null,
      now + 5,
    );
    db.query(
      `INSERT INTO events (run_id, type, wave_id, agent_id, data_json, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(LEGACY_RUN_ID, "run.created", null, null, '{"agents":1}', now);
    db.query(
      `INSERT INTO events (run_id, type, wave_id, agent_id, data_json, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      LEGACY_RUN_ID,
      "agent.succeeded",
      "wave-1",
      LEGACY_AGENT_ID,
      null,
      now + 5,
    );
    db.query(
      `INSERT INTO messages (id, run_id, agent_id, from_run, prompt, delivery, state,
        receipt, error, session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "message-legacy-1",
      LEGACY_RUN_ID,
      LEGACY_AGENT_ID,
      null,
      "follow up",
      "steer",
      "delivered",
      "receipt-msg-1",
      null,
      "session-legacy-1",
      now,
      now,
    );
    db.query(
      `INSERT INTO quota_groups (name, initial_cap, cap, max_cap, active,
        starts_per_second, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("default", 2, 2, 4, 0, 1, now);
    db.query("INSERT INTO meta (key, value) VALUES (?, ?)").run(
      "legacy-note",
      "kept",
    );
  } finally {
    db.close();
  }
}

function readUserVersion(dbPath: string): number {
  const db = new Database(dbPath);
  try {
    return (
      db.query<{ user_version: number }, []>("PRAGMA user_version").get()
        ?.user_version ?? -1
    );
  } finally {
    db.close();
  }
}

function readJournalMode(dbPath: string): string {
  const db = new Database(dbPath);
  try {
    return (
      db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
        ?.journal_mode ?? ""
    );
  } finally {
    db.close();
  }
}

/** Sorted user table names, excluding SQLite internals. */
function tableNames(dbPath: string): string[] {
  const db = new Database(dbPath);
  try {
    return db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

/** Full DDL (tables and indexes) in a stable order, for schema parity checks. */
function schemaDump(
  dbPath: string,
): Array<{ type: string; name: string; sql: string }> {
  const db = new Database(dbPath);
  try {
    return db
      .query<{ type: string; name: string; sql: string }, []>(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all();
  } finally {
    db.close();
  }
}

function runColumnNames(dbPath: string): string[] {
  const db = new Database(dbPath);
  try {
    return db
      .query<{ name: string }, []>("PRAGMA table_info(runs)")
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

function planStrategy(): Strategy {
  return {
    id: "plan",
    compile(input): RunPlan {
      return input as RunPlan;
    },
  };
}

function createTestEngine(stateDir: string, adapter: FakeAdapter) {
  const engine = createEngine({
    stateDir,
    profiles: [profile()],
    defaultProfile: "default",
    adapters: [adapter],
    strategies: [planStrategy()],
  });
  cleanups.push(async () => {
    try {
      await engine.close();
    } catch {
      // Already closed by the test.
    }
  });
  return engine;
}

describe("schema versioning", () => {
  it("stamps a fresh database with the current version", () => {
    const stateDir = tempRoot();
    const dbPath = join(stateDir, "state.db");
    const store = new Store(dbPath);
    try {
      expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    } finally {
      store.close();
    }
    expect(readUserVersion(dbPath)).toBe(SCHEMA_VERSION);
    expect(runColumnNames(dbPath)).toContain("name");
    expect(runColumnNames(dbPath)).toContain("project_id");
    expect(runColumnNames(dbPath)).toContain("project_dir");
  });

  it("rejects a newer schema with only a sentinel table and mutates nothing", () => {
    const stateDir = tempRoot();
    const dbPath = join(stateDir, "state.db");
    const futureVersion = SCHEMA_VERSION + 7;
    // A future database that this build knows nothing about: it has no
    // baseline tables, so nothing of ours may appear on open.
    {
      const db = new Database(dbPath, { create: true });
      try {
        db.exec("CREATE TABLE future_only (id INTEGER PRIMARY KEY, tag TEXT)");
        db.query("INSERT INTO future_only (id, tag) VALUES (?, ?)").run(
          1,
          "keep me",
        );
        db.exec("PRAGMA user_version = " + futureVersion);
      } finally {
        db.close();
      }
    }
    const journalBefore = readJournalMode(dbPath);

    let caught: unknown;
    try {
      new Store(dbPath);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentFlowError);
    expect((caught as AgentFlowError).code).toBe("conflict");
    const message = (caught as AgentFlowError).message;
    expect(message).toContain("compatible newer");
    expect(message).not.toContain("downgrade");
    expect(message).toContain(`schema version ${futureVersion}`);

    // No persistent change: no baseline tables, journal mode and version intact,
    // and the sentinel row is untouched.
    expect(tableNames(dbPath)).toEqual(["future_only"]);
    expect(readJournalMode(dbPath)).toBe(journalBefore);
    expect(readUserVersion(dbPath)).toBe(futureVersion);
    {
      const db = new Database(dbPath);
      try {
        const row = db
          .query<{ tag: string }, []>(
            "SELECT tag FROM future_only WHERE id = 1",
          )
          .get();
        expect(row?.tag).toBe("keep me");
      } finally {
        db.close();
      }
    }
  });
});

describe("legacy migration", () => {
  it("migrates a pre-versioned database and preserves every row and ID", () => {
    const stateDir = tempRoot();
    const dbPath = join(stateDir, "state.db");
    seedLegacyDatabase(dbPath);

    const store = new Store(dbPath);
    try {
      expect(store.schemaVersion()).toBe(SCHEMA_VERSION);

      const run = store.getRunRow(LEGACY_RUN_ID);
      expect(run).toBeDefined();
      expect(run?.id).toBe(LEGACY_RUN_ID);
      expect(run?.status).toBe("completed");
      expect(run?.sealed).toBe(1);
      // Legacy runs have unknown name and provenance, never a fabricated one.
      expect(run?.name).toBeNull();
      expect(run?.project_id).toBeNull();
      expect(run?.project_dir).toBeNull();
      expect(run?.created_at).toBe(1_700_000_000_000);

      const agent = store.getAgentRow(LEGACY_RUN_ID, LEGACY_AGENT_ID);
      expect(agent?.session_id).toBe("session-legacy-1");

      const snapshot = store.getRunSnapshot(LEGACY_RUN_ID);
      expect(snapshot?.name).toBeUndefined();
      expect(snapshot?.projectId).toBeUndefined();
      expect(snapshot?.projectDir).toBeUndefined();
      expect(snapshot?.agents.map((entry) => entry.id)).toEqual([
        LEGACY_AGENT_ID,
      ]);
      expect(snapshot?.artifacts[0]?.state).toBe("staged");

      const events = store.listEvents(LEGACY_RUN_ID);
      expect(events.map((event) => event.type)).toEqual([
        "run.created",
        "agent.succeeded",
      ]);
      // AUTOINCREMENT sequence survives: new events continue after the legacy seqs.
      const next = store.emit({ runId: LEGACY_RUN_ID, type: "migrated" });
      expect(next.seq).toBe(events[events.length - 1]!.seq + 1);

      const messages = store.listMessageSnapshots(LEGACY_RUN_ID);
      expect(messages.map((message) => message.id)).toEqual([
        "message-legacy-1",
      ]);
      expect(messages[0]?.receipt).toBe("receipt-msg-1");

      expect(store.getQuotaRow("default")?.cap).toBe(2);
    } finally {
      store.close();
    }
  });

  it("survives a restart without re-running the migration or losing metadata", () => {
    const stateDir = tempRoot();
    const dbPath = join(stateDir, "state.db");
    seedLegacyDatabase(dbPath);

    const first = new Store(dbPath);
    first.insertRun({
      id: "run-named-1",
      strategy: "plan",
      requestJson: "{}",
      adapter: "fake",
      sealed: false,
      status: "idle",
      createdAt: 1_800_000_000_000,
      name: "nightly",
      projectId: "/work/alpha",
      projectDir: "/work/alpha",
    });
    first.close();

    const second = new Store(dbPath);
    try {
      expect(second.schemaVersion()).toBe(SCHEMA_VERSION);
      const legacy = second.getRunSnapshot(LEGACY_RUN_ID);
      expect(legacy?.id).toBe(LEGACY_RUN_ID);
      expect(legacy?.status).toBe("completed");
      expect(legacy?.name).toBeUndefined();

      const named = second.getRunSnapshot("run-named-1");
      expect(named?.name).toBe("nightly");
      expect(named?.projectId).toBe("/work/alpha");
      expect(named?.projectDir).toBe("/work/alpha");
      expect(second.listRunRows()).toHaveLength(2);
    } finally {
      second.close();
    }
  });

  it("produces an identical schema for a fresh and a migrated database", () => {
    // Fresh: an empty file goes v0 -> v1 in one transaction.
    const freshDir = tempRoot();
    const freshPath = join(freshDir, "state.db");
    const fresh = new Store(freshPath);
    fresh.close();

    // Old: the released pre-versioned baseline, then the same migrations.
    const oldDir = tempRoot();
    const oldPath = join(oldDir, "state.db");
    seedLegacyDatabase(oldPath);
    const migrated = new Store(oldPath);
    migrated.close();

    expect(schemaDump(oldPath)).toEqual(schemaDump(freshPath));
    expect(readUserVersion(oldPath)).toBe(SCHEMA_VERSION);
    expect(readUserVersion(freshPath)).toBe(SCHEMA_VERSION);
  });
});

describe("engine start metadata", () => {
  it("persists the optional name and canonical project identity across restart", async () => {
    const stateDir = tempRoot();
    const adapter = new FakeAdapter();
    const engine = createTestEngine(stateDir, adapter);
    await engine.ready();
    const started = await engine.start({
      id: "run-named-2",
      strategy: "plan",
      input: { waves: [], sealed: true },
      name: "release check",
      projectDir: "/work/beta/../beta//sub/",
    });
    expect(started.name).toBe("release check");
    expect(started.projectDir).toBe("/work/beta/sub");
    expect(started.projectId).toBe("/work/beta/sub");
    await engine.close();

    const restarted = createTestEngine(stateDir, new FakeAdapter());
    await restarted.ready();
    const snapshot = restarted.status("run-named-2");
    expect(snapshot.name).toBe("release check");
    expect(snapshot.projectId).toBe("/work/beta/sub");
    expect(snapshot.projectDir).toBe("/work/beta/sub");
    await restarted.close();
  });

  it("keeps a plain run unnamed and rejects malformed metadata", async () => {
    const stateDir = tempRoot();
    const adapter = new FakeAdapter();
    const engine = createTestEngine(stateDir, adapter);
    await engine.ready();
    const plain = await engine.start({
      id: "run-plain",
      strategy: "plan",
      input: { waves: [], sealed: true },
    });
    expect(plain.name).toBeUndefined();
    expect(plain.projectId).toBeUndefined();

    await expect(
      engine.start({ strategy: "plan", input: { waves: [] }, name: "" }),
    ).rejects.toBeInstanceOf(AgentFlowError);
    await expect(
      engine.start({ strategy: "plan", input: { waves: [] }, projectDir: "" }),
    ).rejects.toBeInstanceOf(AgentFlowError);
    await engine.close();
  });
});

describe("canonicalProjectId", () => {
  it("folds separators and dot segments deterministically", () => {
    expect(canonicalProjectId("/work/alpha")).toBe("/work/alpha");
    expect(canonicalProjectId("/work/alpha/")).toBe("/work/alpha");
    expect(canonicalProjectId("/work//alpha/./beta/../")).toBe("/work/alpha");
    expect(canonicalProjectId("/")).toBe("/");
    expect(canonicalProjectId("relative/./path")).toBe("relative/path");
  });

  it("rejects blank input", () => {
    expect(() => canonicalProjectId("")).toThrow(AgentFlowError);
    expect(() => canonicalProjectId("   ")).toThrow(AgentFlowError);
  });
});
