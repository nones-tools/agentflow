/**
 * Single-agent example.
 *
 * Run with:
 *   agentflow run examples/agent.ts --config agentflow.config.json
 */
import type { FlowFacade } from "@nones/agentflow";

export default async function agentExample(flow: FlowFacade) {
  const run = await flow.start({
    strategy: "agent",
    input: {
      agent: {
        id: "explorer",
        prompt:
          "Inspect this repository and summarize the CLI package structure. Do not modify files.",
        cwd: process.cwd(),
      },
    },
  });

  const runId = run.id ?? run.runId;
  if (!runId) throw new Error("core did not return a run ID");

  await flow.waitWave(runId);
  await flow.seal(runId);
  console.log(JSON.stringify(await flow.status(runId), null, 2));
}
