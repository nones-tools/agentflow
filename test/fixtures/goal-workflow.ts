type Facade = {
  start(request: unknown): Promise<any>;
  status(runId: string): Promise<any>;
};

const TERMINAL = new Set([
  "completed",
  "succeeded",
  "failed",
  "paused",
  "cancelled",
]);

async function waitForTerminal(flow: Facade, runId: string): Promise<any> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const snapshot = await flow.status(runId);
    if (snapshot && TERMINAL.has(snapshot.status)) {
      return snapshot;
    }
    await Bun.sleep(25);
  }
  throw new Error(`run ${runId} did not reach a terminal status`);
}

/**
 * Goal fixture. The fake runtime returns a deterministic structured
 * "reached" decision after a simulated continuation; the real CLI is expected
 * to surface the same semantic fields once its goal strategy is integrated.
 */
export default async function runGoalWorkflow(
  flow: Facade,
): Promise<Record<string, unknown>> {
  const started = await flow.start({
    strategy: "goal",
    input: {
      agent: {
        id: "goal-agent",
        prompt: "reach the synthetic goal",
        cwd: process.cwd(),
      },
      goal: "emit a structured reached decision",
      maxTurns: 3,
      verifier: "synthetic-verifier",
    },
  });

  const runId = started.id ?? started.runId;
  if (typeof runId !== "string") {
    throw new Error("start() did not return a run id");
  }

  const final = await waitForTerminal(flow, runId);
  const goal = final.goal ?? final.result ?? null;

  return {
    kind: "goal",
    runId,
    status: final.status,
    decision: goal?.decision ?? final.decision ?? null,
    turns: goal?.turns ?? final.turns ?? null,
    text: goal?.text ?? final.text ?? null,
    goal,
  };
}
