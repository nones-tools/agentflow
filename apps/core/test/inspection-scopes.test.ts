import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  AgentFlowError,
  InspectionReader,
  Store,
  decodeCursor,
} from "../src/index";
import { removeDir, tempStateDir } from "./harness";

/**
 * `logs` resolves three durable identities from the same read-only SQLite
 * projection: a run (legacy), a script invocation shared by several runs, and
 * one non-agent step attempt. The tests use a real Store file and the real
 * reader, so paging across runs is exercised against the persisted event
 * sequence rather than a mock.
 */

interface Fixture {
  root: string;
  dbPath: string;
  store: Store;
}

const open: Fixture[] = [];

function fix(): Fixture {
  const root = tempStateDir("agentflow-inspect-scopes-");
  const dbPath = join(root, "state.db");
  const store = new Store(dbPath);
  chmodSync(dbPath, 0o600);
  const fixture = { root, dbPath, store };
  open.push(fixture);
  return fixture;
}

afterEach(() => {
  while (open.length > 0) {
    const fixture = open.pop() as Fixture;
    try {
      fixture.store.close();
    } catch {
      // Already closed by the test.
    }
    removeDir(fixture.root);
  }
});

function withReader<T>(
  fixture: Fixture,
  fn: (reader: InspectionReader) => T,
): T {
  fixture.store.close();
  const reader = new InspectionReader(fixture.dbPath);
  try {
    return fn(reader);
  } finally {
    reader.close();
  }
}

function insertRun(
  fixture: Fixture,
  options: {
    id: string;
    invocationId?: string;
    name?: string;
    createdAt: number;
  },
): void {
  fixture.store.insertRun({
    id: options.id,
    strategy: "wave",
    requestJson: "{}",
    adapter: "fake",
    sealed: false,
    status: "running",
    createdAt: options.createdAt,
    ...(options.invocationId === undefined
      ? {}
      : { invocationId: options.invocationId }),
    ...(options.name === undefined ? {} : { name: options.name }),
  });
}

describe("InspectionReader log scopes", () => {
  it("resolves an invocation to every run in global event order", () => {
    const fixture = fix();
    insertRun(fixture, {
      id: "run-a",
      invocationId: "inv-1",
      createdAt: 1_000,
    });
    insertRun(fixture, {
      id: "run-b",
      invocationId: "inv-1",
      createdAt: 2_000,
    });
    // Interleave the writes: the global seq, not the run, defines order.
    fixture.store.emit({ runId: "run-a", type: "run.started", at: 10 });
    fixture.store.emit({ runId: "run-b", type: "run.started", at: 11 });
    fixture.store.emit({ runId: "run-a", type: "run.completed", at: 12 });
    fixture.store.emit({ runId: "run-b", type: "run.completed", at: 13 });

    withReader(fixture, (reader) => {
      const page = reader.readRunLogs("inv-1");
      expect(page.scope).toBe("invocation");
      expect(page.invocationId).toBe("inv-1");
      expect(page.runIds).toEqual(["run-a", "run-b"]);
      expect(page.records.map((record) => record.runId)).toEqual([
        "run-a",
        "run-b",
        "run-a",
        "run-b",
      ]);
      const seqs = page.records.map((record) => record.seq);
      expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
      expect(page.atEnd).toBe(true);
    });
  });

  it("pages an invocation across run boundaries without gaps or repeats", () => {
    const fixture = fix();
    insertRun(fixture, {
      id: "run-a",
      invocationId: "inv-2",
      createdAt: 1_000,
    });
    insertRun(fixture, {
      id: "run-b",
      invocationId: "inv-2",
      createdAt: 2_000,
    });
    for (const [runId, index] of [
      ["run-a", 0],
      ["run-b", 0],
      ["run-a", 1],
      ["run-b", 1],
    ] as const) {
      fixture.store.emit({
        runId,
        type: "provider.event",
        data: { index },
        at: 100 + index,
      });
    }

    withReader(fixture, (reader) => {
      const seen: number[] = [];
      let cursor: string | undefined;
      while (true) {
        const page = reader.readRunLogs("inv-2", {
          limit: 1,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        seen.push(...page.records.map((record) => record.seq));
        if (page.nextCursor === null) {
          expect(page.atEnd).toBe(true);
          break;
        }
        expect(decodeCursor(page.nextCursor, "logs")?.seq).toBe(
          page.records[page.records.length - 1]?.seq,
        );
        cursor = page.nextCursor;
      }
      expect(seen).toEqual([...seen].sort((left, right) => left - right));
      expect(new Set(seen).size).toBe(4);
    });
  });

  it("keeps run id and name resolution ahead of invocation lookup", () => {
    const fixture = fix();
    insertRun(fixture, {
      id: "run-a",
      invocationId: "inv-3",
      name: "release-check",
      createdAt: 1_000,
    });
    insertRun(fixture, {
      id: "run-b",
      invocationId: "inv-3",
      createdAt: 2_000,
    });
    fixture.store.emit({ runId: "run-a", type: "run.started", at: 10 });
    fixture.store.emit({ runId: "run-b", type: "run.started", at: 11 });

    withReader(fixture, (reader) => {
      expect(reader.readRunLogs("run-a").scope).toBe("run");
      expect(reader.readRunLogs("run-a").runIds).toEqual(["run-a"]);
      const byName = reader.readRunLogs("release-check");
      expect(byName.scope).toBe("run");
      expect(byName.records.map((record) => record.runId)).toEqual(["run-a"]);
    });
  });

  it("returns only events tagged with the requested step attempt", () => {
    const fixture = fix();
    insertRun(fixture, { id: "run-a", createdAt: 1_000 });
    fixture.store.insertPlanStep("run-a", {
      waveId: "probe",
      stepId: "build",
      kind: "script",
      handler: "shell",
      handlerVersion: "1",
      attemptId: "attempt-1",
      startedAt: 2_000,
    });
    fixture.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.started",
      data: { stepId: "build", attemptId: "attempt-1" },
      at: 10,
    });
    fixture.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.succeeded",
      data: { stepId: "build", attemptId: "attempt-1", stdout: "ok" },
      at: 11,
    });
    // A superseded attempt, another step in the same wave, and an untagged
    // legacy event must all stay out of the attempt page.
    fixture.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.failed",
      data: { stepId: "build", attemptId: "attempt-0", error: "old" },
      at: 12,
    });
    fixture.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.started",
      data: { stepId: "other", attemptId: "attempt-1" },
      at: 13,
    });
    fixture.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.failed",
      data: { stepId: "build", error: "untagged" },
      at: 14,
    });

    withReader(fixture, (reader) => {
      const page = reader.readRunLogs("attempt-1");
      expect(page.scope).toBe("step");
      expect(page.runId).toBe("run-a");
      expect(page.step).toEqual({
        attemptId: "attempt-1",
        waveId: "probe",
        stepId: "build",
        kind: "script",
        status: "pending",
      });
      expect(page.records.map((record) => record.type)).toEqual([
        "step.started",
        "step.succeeded",
      ]);
      for (const record of page.records) {
        expect(record.runId).toBe("run-a");
        expect(record.waveId).toBe("probe");
        expect(record.stepId).toBe("build");
        expect(record.attemptId).toBe("attempt-1");
      }
    });
  });

  it("advances the cursor over non-matching attempt rows", () => {
    const fixture = fix();
    insertRun(fixture, { id: "run-a", createdAt: 1_000 });
    fixture.store.insertPlanStep("run-a", {
      waveId: "probe",
      stepId: "build",
      kind: "script",
      handler: "shell",
      handlerVersion: "1",
      attemptId: "attempt-2",
      startedAt: 2_000,
    });
    for (let index = 0; index < 3; index += 1) {
      fixture.store.emit({
        runId: "run-a",
        waveId: "probe",
        type: "step.failed",
        data: { stepId: "build", attemptId: "attempt-old", index },
        at: 10 + index,
      });
    }
    fixture.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.started",
      data: { stepId: "build", attemptId: "attempt-2" },
      at: 20,
    });

    withReader(fixture, (reader) => {
      const collected: string[] = [];
      let pages = 0;
      let cursor: string | undefined;
      while (true) {
        const page = reader.readRunLogs("attempt-2", {
          limit: 1,
          ...(cursor === undefined ? {} : { after: cursor }),
        });
        pages += 1;
        collected.push(...page.records.map((record) => record.type));
        if (page.nextCursor === null) {
          expect(page.atEnd).toBe(true);
          break;
        }
        // A page with only skipped rows still advances past them; otherwise
        // the same prefix would be rescanned forever.
        expect(decodeCursor(page.nextCursor, "logs")?.seq).toBeGreaterThan(0);
        cursor = page.nextCursor;
      }
      expect(pages).toBeGreaterThan(1);
      expect(collected).toEqual(["step.started"]);
    });
  });

  it("reports an unknown reference without confusing it with an empty run", () => {
    const fixture = fix();
    insertRun(fixture, { id: "run-a", createdAt: 1_000 });
    withReader(fixture, (reader) => {
      let error: unknown;
      try {
        reader.readRunLogs("missing-everything");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(AgentFlowError);
      expect((error as AgentFlowError).code).toBe("not_found");
    });
  });
});
