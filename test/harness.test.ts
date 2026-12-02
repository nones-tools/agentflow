import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  FIXTURES_DIR,
  parseStdoutJson,
  removeStateDir,
  makeStateDir,
  runFakeCli,
  type ProcessResult,
} from "./harness";

async function withState<T>(run: (stateDir: string) => Promise<T>): Promise<T> {
  const stateDir = await makeStateDir();
  try {
    return await run(stateDir);
  } finally {
    await removeStateDir(stateDir);
  }
}

function expectSuccess(result: ProcessResult): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `command failed (${result.exitCode}): ${result.command.join(" ")}\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}

describe("native fixture loading", () => {
  test("a TypeScript fixture exports a callable default", async () => {
    const module = await import(
      new URL("./fixtures/wave-workflow.ts", import.meta.url).href
    );
    expect(typeof module.default).toBe("function");
  });

  test("a JavaScript fixture exports a callable default", async () => {
    const module = await import(
      new URL("./fixtures/wave-workflow.js", import.meta.url).href
    );
    expect(typeof module.default).toBe("function");
  });
});

describe("offline fake CLI end-to-end", () => {
  test("TS workflow starts a run, appends to it, then reports status/attach", async () => {
    await withState(async (stateDir) => {
      const runResult = await runFakeCli(
        ["run", path.join(FIXTURES_DIR, "wave-workflow.ts")],
        { stateDir },
      );
      expectSuccess(runResult);

      const envelope = parseStdoutJson(runResult.stdout) as any;
      expect(envelope.ok).toBe(true);
      expect(envelope.result.kind).toBe("ts");
      const runId = envelope.result.runId;
      expect(typeof runId).toBe("string");
      expect(envelope.result.firstWave.id).toBe("wave-1");

      const statusResult = await runFakeCli(["status", runId], { stateDir });
      expectSuccess(statusResult);
      const status = (parseStdoutJson(statusResult.stdout) as any).run;
      expect(status.id).toBe(runId);
      expect(status.status).toBe("completed");
      expect(status.waves.map((wave: any) => wave.id)).toEqual([
        "wave-1",
        "wave-2",
      ]);

      const attachResult = await runFakeCli(["attach", runId], { stateDir });
      expectSuccess(attachResult);
      const attached = parseStdoutJson(attachResult.stdout) as any;
      expect(attached.run.id).toBe(runId);
      expect(attached.cursor).toBeGreaterThan(0);
      expect(
        attached.events.some((event: any) => event.type === "run.appended"),
      ).toBe(true);
      expect(
        attached.events.some((event: any) => event.type === "wave.completed"),
      ).toBe(true);

      const sequences = attached.events.map((event: any) => event.seq);
      expect(sequences).toEqual(
        [...sequences].sort((left, right) => left - right),
      );

      const afterCursor = await runFakeCli(
        ["attach", runId, "--after", String(attached.cursor)],
        { stateDir },
      );
      expectSuccess(afterCursor);
      const tail = parseStdoutJson(afterCursor.stdout) as any;
      expect(tail.events).toEqual([]);
      expect(tail.cursor).toBe(attached.cursor);
    });
  });

  test("JS workflow uses the same-run append path", async () => {
    await withState(async (stateDir) => {
      const runResult = await runFakeCli(
        ["run", path.join(FIXTURES_DIR, "wave-workflow.js")],
        { stateDir },
      );
      expectSuccess(runResult);

      const envelope = parseStdoutJson(runResult.stdout) as any;
      expect(envelope.result.kind).toBe("js");
      const runId = envelope.result.runId;

      const statusResult = await runFakeCli(["status", runId], { stateDir });
      expectSuccess(statusResult);
      const status = (parseStdoutJson(statusResult.stdout) as any).run;
      expect(status.waves.map((wave: any) => wave.id)).toEqual([
        "wave-1",
        "wave-2",
      ]);
      expect(status.agents["js-agent-1"].sessionId).toBe(
        `session-${runId}-js-agent-1`,
      );
      expect(status.agents["js-agent-2"].sessionId).toBe(
        `session-${runId}-js-agent-2`,
      );
    });
  });

  test("append is atomic before seal and rejected after seal", async () => {
    await withState(async (stateDir) => {
      const runResult = await runFakeCli(
        ["run", path.join(FIXTURES_DIR, "artifact-workflow.ts")],
        { stateDir },
      );
      expectSuccess(runResult);
      const runId = (parseStdoutJson(runResult.stdout) as any).result.runId;

      const appendResult = await runFakeCli(
        [
          "append",
          runId,
          "--waves",
          JSON.stringify([{ id: "wave-3", agents: [{ id: "late-agent" }] }]),
        ],
        { stateDir },
      );
      expectSuccess(appendResult);
      expect(
        (parseStdoutJson(appendResult.stdout) as any).run.waves.map(
          (wave: any) => wave.id,
        ),
      ).toEqual(["artifact-wave", "wave-3"]);

      const sealResult = await runFakeCli(["seal", runId], { stateDir });
      expectSuccess(sealResult);
      expect((parseStdoutJson(sealResult.stdout) as any).run.sealed).toBe(true);

      const rejected = await runFakeCli(
        [
          "append",
          runId,
          "--waves",
          JSON.stringify([
            { id: "wave-4", agents: [{ id: "rejected-agent" }] },
          ]),
        ],
        { stateDir },
      );
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stdout.trim()).toBe("");
      expect(JSON.parse(rejected.stderr.trim()).error.code).toBe("RUN_SEALED");

      const statusResult = await runFakeCli(["status", runId], { stateDir });
      expectSuccess(statusResult);
      expect(
        (parseStdoutJson(statusResult.stdout) as any).run.waves.map(
          (wave: any) => wave.id,
        ),
      ).toEqual(["artifact-wave", "wave-3"]);
    });
  });

  test("goal run emits a structured reached decision", async () => {
    await withState(async (stateDir) => {
      const runResult = await runFakeCli(
        ["run", path.join(FIXTURES_DIR, "goal-workflow.ts")],
        { stateDir },
      );
      expectSuccess(runResult);

      const envelope = parseStdoutJson(runResult.stdout) as any;
      expect(envelope.result.kind).toBe("goal");
      expect(envelope.result.status).toBe("completed");
      expect(envelope.result.decision).toBe("reached");
      expect(envelope.result.turns).toBe(2);
      expect(envelope.result.text).toContain("reached");

      const statusResult = await runFakeCli(["status", envelope.result.runId], {
        stateDir,
      });
      expectSuccess(statusResult);
      const goal = (parseStdoutJson(statusResult.stdout) as any).run.goal;
      expect(goal.decision).toBe("reached");
      expect(goal.verifier.passed).toBe(true);
    });
  });

  test("artifact stdout is the selected artifact only", async () => {
    await withState(async (stateDir) => {
      const runResult = await runFakeCli(
        ["run", path.join(FIXTURES_DIR, "artifact-workflow.ts")],
        { stateDir },
      );
      expectSuccess(runResult);
      const runId = (parseStdoutJson(runResult.stdout) as any).result.runId;

      const outputResult = await runFakeCli(["output", runId, "report"], {
        stateDir,
      });
      expectSuccess(outputResult);
      expect(outputResult.stdout.trim().startsWith("{")).toBe(true);

      const artifact = JSON.parse(outputResult.stdout.trim());
      expect(artifact.kind).toBe("fixture-artifact");
      expect(artifact.id).toBe("report");
      expect(artifact.runId).toBe(runId);
      expect(artifact.waveIds).toEqual(["artifact-wave"]);

      const textResult = await runFakeCli(["output", runId, "note"], {
        stateDir,
      });
      expectSuccess(textResult);
      expect(textResult.stdout.trim()).toBe(
        `fixture text artifact: note for ${runId}`,
      );

      const missing = await runFakeCli(["output", runId, "does-not-exist"], {
        stateDir,
      });
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stdout.trim()).toBe("");
      expect(JSON.parse(missing.stderr.trim()).error.code).toBe(
        "ARTIFACT_NOT_FOUND",
      );
    });
  });
});
