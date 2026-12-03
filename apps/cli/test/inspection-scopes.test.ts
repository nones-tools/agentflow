import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { Store } from "@nones/agentflow-core";
import { readRunLogs } from "../src/inspection";
import type { Writer } from "../src/types";

/**
 * The CLI forwards the `logs` reference unchanged; resolution and paging live in
 * the core read-only projection. These tests pin the JSON contract a caller
 * uses to copy an invocation or attempt ID from `run`/`status` into `logs`.
 */

function collect(): { writer: Writer; text(): string } {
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
  stateDir: string;
  store: Store;
}

const open: Fixture[] = [];

function fixture(): Fixture {
  const stateDir = join("/tmp", `agentflow-cli-scopes-${crypto.randomUUID()}`);
  Bun.spawnSync(["mkdir", "-p", stateDir]);
  const dbPath = join(stateDir, "state.db");
  const store = new Store(dbPath);
  chmodSync(dbPath, 0o600);
  const value = { stateDir, store };
  open.push(value);
  return value;
}

afterEach(() => {
  while (open.length > 0) {
    const value = open.pop() as Fixture;
    try {
      value.store.close();
    } catch {
      // Already closed.
    }
    Bun.spawnSync(["rm", "-rf", value.stateDir]);
  }
});

function insertRun(
  value: Fixture,
  id: string,
  invocationId: string,
  createdAt: number,
): void {
  value.store.insertRun({
    id,
    strategy: "wave",
    requestJson: "{}",
    adapter: "fake",
    sealed: false,
    status: "running",
    createdAt,
    invocationId,
  });
}

describe("CLI logs scopes", () => {
  it("prints one invocation page spanning every started run", async () => {
    const value = fixture();
    insertRun(value, "run-a", "inv-cli", 1_000);
    insertRun(value, "run-b", "inv-cli", 2_000);
    value.store.emit({ runId: "run-a", type: "run.started", at: 10 });
    value.store.emit({ runId: "run-b", type: "run.started", at: 11 });
    value.store.close();

    const out = collect();
    await readRunLogs({
      stateDir: value.stateDir,
      run: "inv-cli",
      out: out.writer,
      json: true,
    });
    const parsed = JSON.parse(out.text());
    expect(parsed.scope).toBe("invocation");
    expect(parsed.invocationId).toBe("inv-cli");
    expect(parsed.runIds).toEqual(["run-a", "run-b"]);
    expect(
      parsed.records.map((record: { runId: string }) => record.runId),
    ).toEqual(["run-a", "run-b"]);
  });

  it("prints the attempt scope with waveId and stepId on every record", async () => {
    const value = fixture();
    insertRun(value, "run-a", "inv-other", 1_000);
    value.store.insertPlanStep("run-a", {
      waveId: "probe",
      stepId: "build",
      kind: "script",
      handler: "shell",
      handlerVersion: "1",
      attemptId: "attempt-cli",
      startedAt: 2_000,
    });
    value.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.started",
      data: { stepId: "build", attemptId: "attempt-cli" },
      at: 10,
    });
    value.store.emit({
      runId: "run-a",
      waveId: "probe",
      type: "step.succeeded",
      data: { stepId: "build", attemptId: "attempt-cli", stdout: "ok" },
      at: 11,
    });
    value.store.close();

    const out = collect();
    await readRunLogs({
      stateDir: value.stateDir,
      run: "attempt-cli",
      out: out.writer,
      json: true,
    });
    const parsed = JSON.parse(out.text());
    expect(parsed.scope).toBe("step");
    expect(parsed.step).toEqual({
      attemptId: "attempt-cli",
      waveId: "probe",
      stepId: "build",
      kind: "script",
      status: "pending",
    });
    expect(parsed.records.length).toBe(2);
    for (const record of parsed.records) {
      expect(record.runId).toBe("run-a");
      expect(record.waveId).toBe("probe");
      expect(record.stepId).toBe("build");
      expect(record.attemptId).toBe("attempt-cli");
    }
  });
});
