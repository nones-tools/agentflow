import { chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { Store, canonicalProjectId } from "@nones/agentflow-core";
import {
  inspectRuns,
  readRunLogs,
  defaultDatabasePath,
} from "../src/inspection";
import { CliError, NotFoundError, UsageError } from "../src/errors";
import type { Writer } from "../src/types";

/**
 * The CLI readers are exercised end to end: a real on-disk store, the real
 * `InspectionReader`, and stdout captured as text or parsed JSON. No daemon is
 * started and no mock stands in for SQLite.
 */

interface Collect {
  writer: Writer;
  text(): string;
}

function collect(): Collect {
  const chunks: string[] = [];
  return {
    writer: {
      write(chunk: string | Uint8Array) {
        chunks.push(
          typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
        );
        return chunk;
      },
    },
    text: () => chunks.join(""),
  };
}

interface Fixture {
  root: string;
  stateDir: string;
  store: Store;
}

const live: Fixture[] = [];

function fixture(): Fixture {
  const root = tmpdir();
  const stateDir = join(root, `agentflow-cli-inspect-${crypto.randomUUID()}`);
  Bun.spawnSync(["mkdir", "-p", stateDir]);
  const dbPath = join(stateDir, "state.db");
  const store = new Store(dbPath);
  chmodSync(dbPath, 0o600);
  const value = { root, stateDir, store };
  live.push(value);
  return value;
}

afterEach(() => {
  while (live.length > 0) {
    const value = live.pop() as Fixture;
    try {
      value.store.close();
    } catch {
      // Already closed.
    }
    Bun.spawnSync(["rm", "-rf", value.stateDir]);
  }
});

function seed(run: Fixture): void {
  const store = run.store;
  store.insertRun({
    id: "run-42",
    name: "release-check",
    strategy: "wave",
    requestJson: "{}",
    adapter: "fake",
    sealed: false,
    status: "failed",
    createdAt: 1_000,
    projectId: canonicalProjectId("/work/app"),
    projectDir: "/work/app",
  });
  store.updateRun("run-42", { updated_at: 2_000 });
  store.insertWave("run-42", {
    id: "wave-1",
    index: 0,
    status: "completed",
    createdAt: 1_000,
  });
  store.insertAgent("run-42", {
    id: "agent-a",
    waveId: "wave-1",
    specJson: JSON.stringify({ prompt: "p" }),
    profileId: "default",
    profileJson: JSON.stringify({
      id: "default",
      adapter: "fake",
      settings: {},
    }),
    adapter: "fake",
    strategy: "single",
    status: "failed",
    createdAt: 1_100,
    stepKey: "step-a",
  });
  store.emit({
    runId: "run-42",
    type: "agent.error",
    waveId: "wave-1",
    agentId: "agent-a",
    data: {
      code: "provider_offline",
      message: "provider unreachable",
      token: "t",
    },
    at: 1_500_000,
  });
}

function closed(run: Fixture): void {
  run.store.close();
}

describe("CLI inspectRuns", () => {
  it("renders a human snapshot with header, summary and steps", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    await inspectRuns({
      stateDir: run.stateDir,
      selector: "run-42",
      out: out.writer,
    });
    const text = out.text();
    expect(text).toContain("RUN run-42");
    expect(text).toContain("name         release-check");
    expect(text).toContain("project      /work/app");
    // A failed step is still terminal, so completion counts it and the explicit
    // breakdown shows the failure.
    expect(text).toContain("steps: 1/1 completed");
    expect(text).toContain("succeeded=0 failed=1 blocked=0");
    expect(text).toContain("step-a");
    expect(text).toContain("cursor:");
  });

  it("emits a versioned JSON snapshot when --json is set", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    const page = await inspectRuns({
      stateDir: run.stateDir,
      selector: "release-check",
      out: out.writer,
      json: true,
    });
    const parsed = JSON.parse(out.text());
    expect(parsed.snapshotVersion).toBe(1);
    expect(parsed.readOnly).toBe(true);
    expect(parsed.header.id).toBe("run-42");
    expect(parsed.summary.byWaveStatus.completed).toBe(1);
    expect(parsed.summary.byAgentStatus.failed).toBe(1);
    expect(page.readOnly).toBe(true);
  });

  it("lists recent runs when no selector is given", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    const page = await inspectRuns({ stateDir: run.stateDir, out: out.writer });
    expect(page.mode).toBe("runs");
    expect(out.text()).toContain("run-42");
    expect(out.text()).toContain("release-check");
  });

  it("works with the database file path directly", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    await inspectRuns({
      stateDir: "/nonexistent",
      databasePath: defaultDatabasePath(run.stateDir),
      selector: "run-42",
      out: out.writer,
      json: true,
    });
    expect(JSON.parse(out.text()).header.id).toBe("run-42");
  });

  it("exposes the explicit terminal breakdown in JSON", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    await inspectRuns({
      stateDir: run.stateDir,
      selector: "run-42",
      out: out.writer,
      json: true,
    });
    const parsed = JSON.parse(out.text());
    expect(parsed.summary.steps.completed).toBe(1);
    expect(parsed.summary.steps.total).toBe(1);
    expect(parsed.summary.steps.breakdown).toEqual({
      succeeded: 0,
      failed: 1,
      blocked: 0,
    });
  });

  it("maps a missing state database to a CLI not-found error", async () => {
    const out = collect();
    let error: unknown;
    try {
      await inspectRuns({
        stateDir: "/nonexistent-state",
        databasePath: join("/nonexistent-state", "state.db"),
        selector: "run-42",
        out: out.writer,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as CliError).exitCode).toBe(3);
  });

  it("rejects a bad limit and a non-numeric round as usage errors", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    await expect(
      inspectRuns({
        stateDir: run.stateDir,
        selector: "run-42",
        limit: 0,
        out: out.writer,
      }),
    ).rejects.toBeInstanceOf(UsageError);
    await expect(
      inspectRuns({
        stateDir: run.stateDir,
        selector: "run-42",
        round: "x",
        out: out.writer,
      }),
    ).rejects.toBeInstanceOf(UsageError);
  });

  it("maps a missing run to a CLI not-found error", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    let error: unknown;
    try {
      await inspectRuns({
        stateDir: run.stateDir,
        selector: "absent",
        out: out.writer,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as CliError).exitCode).toBe(3);
  });

  it("follows a single-page run until it reaches a terminal state", async () => {
    const run = fixture();
    seed(run);
    run.store.updateRun("run-42", { status: "running" });
    const output = collect();
    const following = inspectRuns({
      stateDir: run.stateDir,
      selector: "run-42",
      out: output.writer,
      follow: true,
      intervalMs: 50,
      json: true,
    });
    await Bun.sleep(15);
    run.store.updateRun("run-42", { status: "completed", updated_at: 3000 });
    await following;
    expect(output.text()).toContain('"status":"completed"');
  });

  it("does not require a daemon: a stopped store is still readable", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    // No socket is ever created by these commands.
    await inspectRuns({
      stateDir: run.stateDir,
      selector: "run-42",
      out: out.writer,
      json: true,
    });
    expect(JSON.parse(out.text()).summary.events).toBe(1);
  });
});

describe("CLI readRunLogs", () => {
  it("prints redacted, bounded records with a resume cursor", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    const page = await readRunLogs({
      stateDir: run.stateDir,
      run: "run-42",
      out: out.writer,
    });
    const text = out.text();
    expect(text).toContain("agent.error");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain('"token":"t"');
    expect(text).toContain("cursor:");
    expect(page.nextCursor).not.toBeNull();
  });

  it("emits JSON lines-compatible pages and filters errors", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const out = collect();
    const page = await readRunLogs({
      stateDir: run.stateDir,
      run: "run-42",
      errors: true,
      out: out.writer,
      json: true,
    });
    const parsed = JSON.parse(out.text());
    expect(parsed.records.length).toBe(1);
    expect(parsed.records[0].code).toBe("provider_offline");
    expect(page.records[0].state).toBe("redacted");
  });

  it("resumes from the returned cursor without duplicates", async () => {
    const run = fixture();
    seed(run);
    closed(run);
    const first = collect();
    const page = await readRunLogs({
      stateDir: run.stateDir,
      run: "run-42",
      limit: 1,
      out: first.writer,
      json: true,
    });
    const parsed = JSON.parse(first.text());
    const after = page.nextCursor ?? "";
    const second = collect();
    const next = await readRunLogs({
      stateDir: run.stateDir,
      run: "run-42",
      after,
      out: second.writer,
      json: true,
    });
    expect(
      next.records.every((record) => record.seq > parsed.records[0].seq),
    ).toBe(true);
    expect(next.records.length).toBe(0);
  });

  it("requires a run", async () => {
    const run = fixture();
    const out = collect();
    await expect(
      readRunLogs({ stateDir: run.stateDir, run: "", out: out.writer }),
    ).rejects.toBeInstanceOf(UsageError);
  });
});
