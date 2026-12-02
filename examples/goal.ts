/**
 * Same-session goal example.
 *
 * Goal turns reuse one native session and require structured continue/reached/
 * blocked replies. The explicit maxTurns budget makes exhaustion pausable
 * rather than a false success.
 *
 * Run with:
 *   agentflow run examples/goal.ts --config examples/agentflow.config.ts
 */
import type { FlowFacade } from "@nones/agentflow";
import { goalStrategy } from "@nones/agentflow-strategy-goal";

export default async function goalExample(flow: FlowFacade) {
  const run = await flow.start({
    strategy: goalStrategy,
    input: {
      goal: "Make `bun test apps/cli` pass without changing unrelated files.",
      maxTurns: 6,
      agent: {
        id: "fixer",
        prompt:
          "Work in small verified steps. Reply with the goal strategy's structured result.",
        cwd: process.cwd(),
      },
    },
  });

  const runId = run.id ?? run.runId;
  if (!runId) throw new Error("core did not return a run ID");

  await flow.waitWave(runId);
  console.log(JSON.stringify(await flow.status(runId), null, 2));
}
