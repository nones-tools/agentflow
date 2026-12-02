import { Database } from "bun:sqlite";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  AgentFlowError,
  INSPECTION_DEFAULT_LIMIT,
  InspectionReader,
  SCHEMA_VERSION,
  Store,
  canonicalProjectId,
  decodeCursor,
  encodeCursor,
  redactValue,
} from "../src/index";
import type { InspectionPage, LogsPage } from "../src/index";
import { removeDir, tempStateDir } from "./harness";

/**
 * Inspection is tested against a real `Store` database on disk: the same DDL,
 * the same WAL file and the same owner-only permissions production writes.
 * Nothing is mocked, so the readonly open path is exercised for real.
 */

interface Fixture {
  root: string;
  dbPath: string;
  store: Store;
}

const open: Fixture[] = [];

function fix(): Fixture {
  const root = tempStateDir("agentflow-inspect-");
  const dbPath = join(root, "state.db");
  const store = new Store(dbPath);
  chmodSync(dbPath, 0o600);
  const fixture = { root, dbPath, store };
  open.push(fixture);
  return fixture;
}

function closeAll(): void {
  while (open.length > 0) {
    const fixture = open.pop() as Fixture;
    try {
      fixture.store.close();
    } catch {
      // Already closed by the test.
    }
    removeDir(fixture.root);
  }
}

afterEach(closeAll);

function withReader<T>(
  fixture: Fixture,
  fn: (reader: InspectionReader) => T,
): T {
  // Release the writer connection first so the test proves the reader works
  // with no daemon and no open writer.
  fixture.store.close();
  const reader = new InspectionReader(fixture.dbPath);
  try {
    return fn(reader);
  } finally {
    reader.close();
  }
}

function seedRun(
  fixture: Fixture,
  options: {
    id?: string;
    name?: string;
    projectDir?: string;
    status?: "idle" | "running" | "completed" | "failed";
  } = {},
): string {
  const id = options.id ?? "run-1";
  const projectDir = options.projectDir ?? "/tmp/project";
  fixture.store.insertRun({
    id,
    strategy: "wave",
    requestJson: "{}",
    adapter: "fake",
    sealed: false,
    status: options.status ?? "failed",
    createdAt: 1_000,
    ...(options.name === undefined ? {} : { name: options.name }),
    projectId: canonicalProjectId(projectDir),
    projectDir,
    planDigest: "digest-abc",
    predecessorId: "run-parent",
  });
  fixture.store.updateRun(id, { updated_at: 4_000, error: "wave 2 failed" });
  fixture.store.insertWave(id, {
    id: "wave-a",
    index: 0,
    status: "completed",
    createdAt: 1_000,
  });
  fixture.store.insertWave(id, {
    id: "wave-b",
    index: 1,
    status: "failed",
    createdAt: 1_500,
    phaseId: "phase-2",
  });
  fixture.store.insertAgent(id, {
    id: "agent-ok",
    waveId: "wave-a",
    specJson: JSON.stringify({ prompt: "do it", model: "gpt-x" }),
    profileId: "default",
    profileJson: JSON.stringify({
      id: "default",
      adapter: "fake",
      settings: {},
      quotaGroup: "fast",
    }),
    adapter: "fake",
    strategy: "single",
    status: "succeeded",
    createdAt: 1_100,
    stepKey: "step-ok",
  });
  fixture.store.insertAgent(id, {
    id: "agent-bad",
    waveId: "wave-b",
    specJson: JSON.stringify({ prompt: "break it" }),
    profileId: "default",
    profileJson: JSON.stringify({
      id: "default",
      adapter: "fake",
      settings: {},
    }),
    adapter: "fake",
    strategy: "single",
    status: "failed",
    createdAt: 1_600,
    stepKey: "step-bad",
    stepKind: "script",
  });
  fixture.store.insertTurn({
    id: "turn-1",
    runId: id,
    waveId: "wave-a",
    agentId: "agent-ok",
    number: 1,
    prompt: "do it",
    sessionId: "session-1",
    createdAt: 1_200,
  });
  fixture.store.updateTurn("turn-1", {
    state: "succeeded",
    finished_at: 1_300,
  });
  fixture.store.emit({
    runId: id,
    type: "run.started",
    data: { note: "ok" },
    at: 1_050,
  });
  fixture.store.emit({
    runId: id,
    type: "agent.started",
    waveId: "wave-a",
    agentId: "agent-ok",
    data: { pid: 999, authorization: "Bearer super-secret-token" },
    at: 1_150,
  });
  fixture.store.emit({
    runId: id,
    type: "agent.error",
    waveId: "wave-b",
    agentId: "agent-bad",
    data: {
      code: "provider_offline",
      message: "provider unreachable",
      apiKey: "sk-live",
    },
    at: 1_700,
  });
  fixture.store.appendRecovery(id, {
    daemon: 7,
    action: "interrupted",
    reason: "restart_unknown_outcome",
    agentId: "agent-bad",
    at: 2_000,
  });
  fixture.store.insertOperation({
    id: "op-1",
    runId: id,
    kind: "pause",
    actor: "operator",
    reason: "review",
    at: 3_000,
  });
  return id;
}

describe("InspectionReader snapshots", () => {
  it("opens the database read-only without creating or rewriting it", () => {
    const fixture = fix();
    seedRun(fixture);
    const before = statSync(fixture.dbPath);
    const reader = new InspectionReader(fixture.dbPath);
    expect(reader.readOnly).toBe(true);
    reader.inspect({ selector: "run-1" });
    reader.close();
    const after = statSync(fixture.dbPath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode & 0o777).toBe(0o600);
  });

  it("returns a versioned header with the canonical project, lineage and a durable generation", () => {
    const fixture = fix();
    seedRun(fixture, { name: "nightly", projectDir: "/work/app/../app" });
    const page = withReader(fixture, (reader) =>
      reader.inspect({ selector: "run-1" }),
    );
    expect(page.snapshotVersion).toBe(1);
    expect(page.readOnly).toBe(true);
    expect(page.header?.id).toBe("run-1");
    expect(page.header?.name).toBe("nightly");
    // The persisted directory is normalized for display, not echoed raw.
    expect(page.header?.project.dir).toBe("/work/app");
    expect(page.header?.project.id).toBe(canonicalProjectId("/work/app"));
    expect(page.header?.planDigest).toBe("digest-abc");
    expect(page.header?.predecessorId).toBe("run-parent");
    expect(page.header?.lifecycleReason).toBe("wave 2 failed");
    expect(page.header?.activeDaemonGeneration).toBeDefined();
    expect(page.header?.elapsedMs).toBe(3_000);
    expect(page.highWaterMark).toBeGreaterThan(0);
  });

  it("reports a step failure reason from the durable agent row", () => {
    const fixture = fix();
    seedRun(fixture);
    fixture.store.updateAgent("run-1", "agent-bad", {
      error: "script exited 2",
    });
    const page = withReader(fixture, (reader) =>
      reader.inspect({ selector: "run-1" }),
    );
    const bad = page.steps?.find((step) => step.id === "step-bad");
    // The agent row's persisted error wins over the event-derived message.
    expect(bad?.reason).toBe("script exited 2");
  });

  it("resolves a run by name, newest first, and scopes by project", () => {
    const fixture = fix();
    seedRun(fixture, { id: "run-old", name: "same", projectDir: "/tmp/a" });
    fixture.store.insertRun({
      id: "run-new",
      name: "same",
      strategy: "wave",
      requestJson: "{}",
      adapter: "fake",
      sealed: false,
      status: "completed",
      createdAt: 9_000,
      projectId: canonicalProjectId("/tmp/b"),
      projectDir: "/tmp/b",
    });
    withReader(fixture, (reader) => {
      expect(reader.resolveRun("same").id).toBe("run-new");
      expect(reader.resolveRun("same", "/tmp/a").id).toBe("run-old");
      expect(() => reader.resolveRun("same", "/tmp/missing")).toThrow();
    });
  });

  it("summarizes with explicit breakdown by wave and agent status", () => {
    const fixture = fix();
    seedRun(fixture);
    const page = withReader(fixture, (reader) =>
      reader.inspect({ selector: "run-1" }),
    );
    const summary = page.summary as InspectionPage["summary"];
    expect(summary).toBeDefined();
    expect(summary?.waves.total).toBe(2);
    expect(summary?.waves.byStatus.completed).toBe(1);
    expect(summary?.waves.byStatus.failed).toBe(1);
    expect(summary?.agents.byStatus.succeeded).toBe(1);
    expect(summary?.agents.byStatus.failed).toBe(1);
    expect(summary?.byWaveStatus).toEqual({ completed: 1, failed: 1 });
    expect(summary?.byAgentStatus).toEqual({ succeeded: 1, failed: 1 });
    expect(summary?.steps.completed).toBe(2);
    expect(summary?.steps.breakdown).toEqual({
      succeeded: 1,
      failed: 1,
      blocked: 0,
    });
    expect(summary?.steps.current).toBe(1);
    expect(summary?.run.decided).toBe(true);
  });

  it("derives waves as phases and agent rows as steps without inventing rounds", () => {
    const fixture = fix();
    seedRun(fixture);
    const page = withReader(fixture, (reader) =>
      reader.inspect({ selector: "run-1" }),
    );
    expect(page.phases?.map((phase) => phase.waveId)).toEqual([
      "wave-a",
      "wave-b",
    ]);
    expect(page.phases?.[1].phaseId).toBe("phase-2");
    expect(page.steps?.map((step) => step.id)).toEqual(["step-ok", "step-bad"]);
    expect(page.steps?.[1].kind).toBe("script");
    expect(page.steps?.[0].model).toBe("gpt-x");
    expect(page.steps?.[0].quotaGroup).toBe("fast");
    expect(page.steps?.[1].quotaGroup).toBe("default");
    expect(page.steps?.[1].reason).toBe("provider unreachable");
    expect(page.steps?.[0].counts.breakdown.succeeded).toBe(1);
  });

  it("filters failed steps and a single agent", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      const failed = reader.inspect({ selector: "run-1", failed: true });
      expect(failed.steps?.map((step) => step.id)).toEqual(["step-bad"]);
      const one = reader.inspect({ selector: "run-1", agent: "step-ok" });
      expect(one.steps?.map((step) => step.id)).toEqual(["step-ok"]);
      // The summary covers the whole run even when the list is narrowed.
      expect(one.summary?.agents.total).toBe(2);
    });
  });

  it("paginates steps with a keyset cursor and a bounded page", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      const first = reader.inspect({ selector: "run-1", limit: 1 });
      expect(first.steps?.length).toBe(1);
      expect(first.nextCursor).not.toBeNull();
      const cursor = decodeCursor(first.nextCursor ?? undefined, "steps");
      expect(cursor?.id).toBe("agent-ok");
      const second = reader.inspect({
        selector: "run-1",
        limit: 1,
        after: first.nextCursor ?? "",
      });
      expect(second.steps?.map((step) => step.id)).toEqual(["step-bad"]);
      expect(second.nextCursor).toBeNull();
      // A cursor at the end yields an empty page instead of repeating records.
      const third = reader.inspect({
        selector: "run-1",
        limit: 1,
        after: encodeCursor({ k: "steps", id: "zzz", createdAt: 99 }),
      });
      expect(third.steps?.length).toBe(0);
      expect(third.nextCursor).toBeNull();
    });
  });

  it("lists recent runs with its own cursor and project filter", () => {
    const fixture = fix();
    seedRun(fixture, { id: "run-a", projectDir: "/p/a" });
    fixture.store.insertRun({
      id: "run-b",
      strategy: "wave",
      requestJson: "{}",
      adapter: "fake",
      sealed: false,
      status: "running",
      createdAt: 5_000,
      projectId: canonicalProjectId("/p/b"),
      projectDir: "/p/b",
    });
    withReader(fixture, (reader) => {
      const page = reader.inspect({ limit: 1 });
      expect(page.mode).toBe("runs");
      expect(page.runs?.map((run) => run.id)).toEqual(["run-b"]);
      expect(page.nextCursor).not.toBeNull();
      const next = reader.inspect({ limit: 1, after: page.nextCursor ?? "" });
      expect(next.runs?.map((run) => run.id)).toEqual(["run-a"]);
      expect(next.nextCursor).toBeNull();
      const scoped = reader.inspect({ projectOnly: "/p/a" });
      expect(scoped.runs?.map((run) => run.id)).toEqual(["run-a"]);
    });
  });

  it("rejects a cursor of the wrong page kind", () => {
    const fixture = fix();
    seedRun(fixture);
    const logsCursor = encodeCursor({ k: "logs", seq: 3 });
    const stepsCursor = encodeCursor({
      k: "steps",
      id: "agent-ok",
      createdAt: 0,
    });
    withReader(fixture, (reader) => {
      // A snapshot page needs a step cursor, not a logs cursor.
      expect(() =>
        reader.inspect({ selector: "run-1", after: logsCursor }),
      ).toThrow(AgentFlowError);
      // A runs page needs a run cursor, so a step cursor is refused too.
      expect(() => reader.inspect({ after: stepsCursor })).toThrow(
        AgentFlowError,
      );
      // And a logs read never accepts a step cursor.
      expect(() => reader.readRunLogs("run-1", { after: stepsCursor })).toThrow(
        AgentFlowError,
      );
      // The matching kind is accepted.
      expect(
        reader
          .readRunLogs("run-1", { after: logsCursor })
          .records.every((record) => record.seq > 3),
      ).toBe(true);
    });
  });

  it("rejects an invalid limit", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      expect(() => reader.inspect({ selector: "run-1", limit: 0 })).toThrow();
      // Limits above the bound are clamped, not rejected, so a client cannot
      // ask for an unbounded page.
      expect(reader.inspect({ selector: "run-1", limit: 10_000 }).limit).toBe(
        500,
      );
    });
  });

  it("reports missing runs and missing databases explicitly", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      expect(() => reader.inspect({ selector: "nope" })).toThrow(
        AgentFlowError,
      );
    });
    expect(() => new InspectionReader(join(fixture.root, "absent.db"))).toThrow(
      AgentFlowError,
    );
  });

  it("refuses a state database that is not owner-only", () => {
    const fixture = fix();
    seedRun(fixture);
    chmodSync(fixture.dbPath, 0o644);
    let error: unknown;
    try {
      new InspectionReader(fixture.dbPath).close();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AgentFlowError);
    expect((error as AgentFlowError).message).toMatch(/owner-only/);
  });

  it("refuses a database from a newer schema", () => {
    const fixture = fix();
    fixture.store.close();
    const db = new Database(fixture.dbPath);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
    db.close();
    let error: unknown;
    try {
      new InspectionReader(fixture.dbPath).close();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AgentFlowError);
    expect((error as AgentFlowError).code).toBe("conflict");
  });
});

describe("InspectionReader logs", () => {
  it("reads a bounded, redacted page with a stable seq cursor", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      const byId = reader.readRunLogs("run-1", { limit: 1 });
      expect(byId.records.length).toBe(1);
      expect(byId.records[0].type).toBe("run.started");
      expect(byId.nextCursor).not.toBeNull();
      const cursor = decodeCursor(byId.nextCursor ?? undefined, "logs");
      expect(cursor?.seq).toBe(byId.records[0].seq);

      const second = reader.readRunLogs("run-1", {
        limit: 10,
        after: byId.nextCursor ?? "",
      });
      const types = second.records.map((record) => record.type);
      expect(types).toEqual(["agent.started", "agent.error"]);
      // No duplicates across pages.
      const firstSeq = byId.records[0].seq;
      expect(second.records.every((record) => record.seq > firstSeq)).toBe(
        true,
      );
      expect(second.atEnd).toBe(true);
    });
  });

  it("redacts credentials in event payloads while keeping safe fields", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      const page = reader.readRunLogs("run-1");
      const started = page.records.find(
        (record) => record.type === "agent.started",
      );
      const data = started?.data as Record<string, unknown>;
      expect(data.authorization).toBe("[redacted]");
      expect(data.pid).toBe(999);
      expect(started?.state).toBe("redacted");
      expect(started?.omitted).toContain("redacted");
    });
  });

  it("filters error records with a stable code and safe summary", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      const page = reader.readRunLogs("run-1", { errorsOnly: true });
      expect(page.records.length).toBe(1);
      expect(page.records[0].type).toBe("agent.error");
      expect(page.records[0].code).toBe("provider_offline");
      expect(page.records[0].summary).toBe("provider unreachable");
      expect((page.records[0].data as Record<string, unknown>).apiKey).toBe(
        "[redacted]",
      );
    });
  });

  it("filters by step key, agent id and level", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      expect(
        reader
          .readRunLogs("run-1", { step: "step-ok" })
          .records.map((record) => record.type),
      ).toEqual(["agent.started"]);
      expect(
        reader
          .readRunLogs("run-1", { agent: "agent-bad" })
          .records.map((record) => record.type),
      ).toEqual(["agent.error"]);
      expect(
        reader
          .readRunLogs("run-1", { level: "error" })
          .records.map((record) => record.type),
      ).toEqual(["agent.error"]);
    });
  });

  it("bounds a large payload and resumes from the exact cursor", () => {
    const fixture = fix();
    seedRun(fixture);
    fixture.store.emit({
      runId: "run-1",
      type: "provider.event",
      data: { blob: "x".repeat(400_000), note: "tail" },
      at: 5_000,
    });
    withReader(fixture, (reader) => {
      const page = reader.readRunLogs("run-1");
      const big = page.records.find(
        (record) => record.type === "provider.event",
      );
      expect(big).toBeDefined();
      expect(big?.state).toBe("truncated");
      expect(JSON.stringify(big?.data).length).toBeLessThan(64 * 1024);
      expect(page.truncated).toBe(false);
    });
  });

  it("shortens a page at the byte cap and resumes without gaps", () => {
    const fixture = fix();
    seedRun(fixture);
    // Each record is truncated to ~2 KiB before sizing, so hundreds of distinct
    // records are required for the 256 KiB page cap to bite.
    const big = 300;
    for (let index = 0; index < big; index += 1) {
      fixture.store.emit({
        runId: "run-1",
        type: "provider.event",
        data: { chunk: `${index}`.padStart(6, "0") + "y".repeat(3_000), index },
        at: 10_000 + index,
      });
    }
    withReader(fixture, (reader) => {
      const seeded = 3; // agent.started, agent.error, run.started
      const expected = seeded + big;
      const seen: number[] = [];
      let cursor: string | undefined;
      let pages = 0;
      let sawTruncated = false;
      while (true) {
        const page = reader.readRunLogs("run-1", {
          limit: big + seeded,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        pages += 1;
        if (page.truncated) sawTruncated = true;
        // Delivered sequence is stable and strictly ascending within a page.
        for (let index = 1; index < page.records.length; index += 1) {
          expect(page.records[index].seq).toBeGreaterThan(
            page.records[index - 1].seq,
          );
        }
        seen.push(...page.records.map((record) => record.seq));
        if (page.nextCursor === null) {
          expect(page.atEnd).toBe(true);
          break;
        }
        // The cap cut this page short and the cursor sits on the last delivered
        // record, so the next page starts with no gap and no repeat.
        const lastSeq = page.records[page.records.length - 1].seq;
        expect(decodeCursor(page.nextCursor, "logs")?.seq).toBe(lastSeq);
        cursor = page.nextCursor;
      }
      // Every persisted record is delivered exactly once, in ascending order.
      expect(sawTruncated).toBe(true);
      expect(pages).toBeGreaterThan(1);
      expect(seen.length).toBe(expected);
      expect(seen).toEqual([...seen].sort((left, right) => left - right));
      expect(new Set(seen).size).toBe(expected);
    });
  });

  it("records a projection error instead of pretending an undecodable payload is empty", () => {
    const fixture = fix();
    seedRun(fixture);
    fixture.store.close();
    const db = new Database(fixture.dbPath);
    db.query(
      "INSERT INTO events (run_id, type, data_json, at) VALUES (?, ?, ?, ?)",
    ).run("run-1", "agent.error", "{not json", 9_000);
    db.close();
    const reader = new InspectionReader(fixture.dbPath);
    try {
      const page = reader.readRunLogs("run-1");
      const broken = page.records.find((record) => record.at === 9_000);
      expect(broken?.state).toBe("omitted");
      expect(broken?.omitted).toContain("undecodable");
      expect(page.projectionErrors.length).toBe(1);
    } finally {
      reader.close();
    }
  });

  it("keeps a stable ascending sequence across a full drained read", () => {
    const fixture = fix();
    seedRun(fixture);
    for (let index = 0; index < 7; index += 1) {
      fixture.store.emit({
        runId: "run-1",
        type: "provider.event",
        data: { index },
        at: 8_000 + index,
      });
    }
    withReader(fixture, (reader) => {
      const whole = reader.readRunLogs("run-1", { limit: 10 });
      const seqs = whole.records.map((record) => record.seq);
      expect(seqs.length).toBe(10);
      for (let index = 1; index < seqs.length; index += 1) {
        expect(seqs[index]).toBeGreaterThan(seqs[index - 1]);
      }
      // Paging in ones delivers the same sequence once, with no skips.
      const paged: number[] = [];
      let cursor: string | undefined;
      while (true) {
        const page = reader.readRunLogs("run-1", {
          limit: 1,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        paged.push(...page.records.map((record) => record.seq));
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(paged).toEqual(seqs);
    });
  });

  it("returns an empty, at-end page when there are no records after the cursor", () => {
    const fixture = fix();
    seedRun(fixture);
    withReader(fixture, (reader) => {
      const page = reader.readRunLogs("run-1");
      const drained = reader.readRunLogs("run-1", {
        after: encodeCursor({ k: "logs", seq: page.highWaterMark }),
      });
      expect(drained.records.length).toBe(0);
      expect(drained.atEnd).toBe(true);
      expect(drained.nextCursor).toBeNull();
    });
  });
});

describe("redactValue", () => {
  it("redacts secret-shaped keys and reports the state", () => {
    const result = redactValue({
      token: "abc",
      nested: { password: "p", ok: 1 },
    });
    expect(result.state).toBe("redacted");
    expect(result.value).toEqual({
      token: "[redacted]",
      nested: { password: "[redacted]", ok: 1 },
    });
  });

  it("truncates long strings and deep structures explicitly", () => {
    const long = redactValue({ text: "a".repeat(5000) }, 100);
    expect(long.state).toBe("truncated");
    expect(String((long.value as { text: string }).text)).toContain(
      "[truncated",
    );
    const deep = redactValue({
      a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } },
    });
    expect(deep.state).toBe("truncated");
  });
});

describe("cursor helpers", () => {
  it("round-trips an opaque cursor and rejects foreign kinds", () => {
    const cursor = encodeCursor({ k: "logs", seq: 42 });
    expect(decodeCursor(cursor, "logs")?.seq).toBe(42);
    expect(() => decodeCursor(cursor, "steps")).toThrow();
    expect(() => decodeCursor("not-a-cursor", "logs")).toThrow();
    expect(decodeCursor(undefined, "logs")).toBeUndefined();
  });

  it("keeps the default page at 100", () => {
    expect(INSPECTION_DEFAULT_LIMIT).toBe(100);
  });
});
