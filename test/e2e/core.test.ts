import { describe, expect, test } from "bun:test";
import {
  eventsOf,
  isTerminalStatus,
  loadCore,
  makeStateDir,
  removeStateDir,
  waitFor,
} from "../harness";

const coreEnabled = Bun.env.AGENTFLOW_CORE === "1";
const core = coreEnabled ? await loadCore() : null;
const engineFactory = (core as { createEngine?: unknown } | null)?.createEngine;
const hasContract = typeof engineFactory === "function";

if (coreEnabled && !hasContract) {
  test("AGENTFLOW_CORE=1 requires an importable @nones/agentflow-core with createEngine", () => {
    throw new Error(
      "AGENTFLOW_CORE=1 was set, but @nones/agentflow-core could not be imported or does not export " +
        "createEngine. Build/install the workspace package or unset AGENTFLOW_CORE for the " +
        "offline fake-CLI harness.",
    );
  });
}

test("core contract integration is opt-in through AGENTFLOW_CORE", () => {
  if (!coreEnabled) {
    console.warn(
      "[agentflow harness] AGENTFLOW_CORE is not set; the core contract suite is skipped. " +
        "The offline fake-CLI suite still runs. Set AGENTFLOW_CORE=1 to enable it.",
    );
  }
  expect(coreEnabled === false || hasContract).toBe(true);
});

const suite = coreEnabled && hasContract ? describe : describe.skip;

suite("core contract with a deterministic adapter", () => {
  test("start, append, status/events and artifact output use the documented contract", async () => {
    const stateDir = await makeStateDir("agentflow-core-");
    const workDir = await makeStateDir("agentflow-core-work-");
    let sessions = 0;
    let releaseTurn: (() => void) | undefined;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const release = () => {
      if (releaseTurn) {
        releaseTurn();
        releaseTurn = undefined;
      }
    };
    const safetyTimer = setTimeout(release, 2_000);

    const adapter = {
      id: "fake-adapter",
      async open() {
        sessions += 1;
        return `session-${sessions}`;
      },
      async turn(request: { prompt: string; sessionId: string }) {
        await turnGate;
        return {
          status: "succeeded",
          text: `synthetic ok: ${request.prompt}`,
          artifacts: {
            report: {
              kind: "core-artifact",
              prompt: request.prompt,
              sessionId: request.sessionId,
            },
          },
        };
      },
      async send() {
        return { receipt: "receipt-core-1" };
      },
      async cancel() {
        // No-op for the deterministic adapter.
      },
      async doctor() {
        return { ok: true };
      },
    };

    const strategy = {
      id: "fake-workflow",
      compile() {
        return {
          waves: [
            {
              id: "wave-1",
              agents: [{ id: "agent-1", prompt: "first", cwd: workDir }],
            },
          ],
          artifacts: [{ id: "report", type: "json", required: true }],
        };
      },
    };

    type Engine = {
      start(request: unknown): Promise<{ id: string }>;
      append(runId: string, input: unknown): Promise<unknown>;
      status(runId: string): Promise<unknown>;
      events(runId: string, options?: unknown): Promise<unknown>;
      output(runId: string, artifactId: string): Promise<unknown>;
      seal(runId: string): Promise<unknown>;
      close(): Promise<void> | void;
    };

    let engine: Engine | undefined;
    try {
      engine = (engineFactory as Function)({
        stateDir,
        profiles: [
          {
            id: "fake-profile",
            adapter: "fake-adapter",
            settings: {},
            model: "fake-model",
            maxConcurrent: 1,
            initialConcurrent: 1,
          },
        ],
        defaultProfile: "fake-profile",
        adapters: [adapter],
        strategies: [strategy],
      }) as Engine;

      const started = await engine.start({
        strategy: "fake-workflow",
        input: {},
      });
      expect(typeof started.id).toBe("string");

      await Bun.sleep(25);
      await engine.append(started.id, {
        waves: [
          {
            id: "wave-2",
            agents: [{ id: "agent-2", prompt: "appended", cwd: workDir }],
          },
        ],
      });
      release();
      await engine.seal(started.id);

      const terminal = await waitFor(
        async () => {
          const status = await engine.status(started.id);
          return isTerminalStatus(status) ? status : undefined;
        },
        { timeoutMs: 10_000, label: "core run terminal status" },
      );
      expect(JSON.stringify(terminal)).toContain("wave-2");

      const events = eventsOf(await engine.events(started.id, { after: 0 }));
      expect(events.length).toBeGreaterThan(0);
      const sequences = events.map((event) =>
        Number((event as Record<string, unknown>).seq),
      );
      expect(sequences.every((sequence) => Number.isFinite(sequence))).toBe(
        true,
      );
      expect(sequences).toEqual(
        [...sequences].sort((left, right) => left - right),
      );

      const output = await engine.output(started.id, "report");
      const normalized =
        typeof output === "string"
          ? JSON.parse(output)
          : output !== null && typeof output === "object" && "value" in output
            ? (output as Record<string, unknown>).value
            : output;
      expect(JSON.stringify(normalized)).toContain("core-artifact");
    } finally {
      clearTimeout(safetyTimer);
      release();
      if (engine) {
        await engine.close();
      }
      await removeStateDir(stateDir);
      await removeStateDir(workDir);
    }
  }, 25_000);
});
