// Run with: agentflow run examples/workflow.js --config examples/agentflow.config.ts
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default async function workflowExample(flow) {
  const run = await flow.start({
    strategy: workflowStrategy,
    input: {
      waves: [
        {
          id: "inspect",
          agents: [
            {
              id: "explorer",
              cwd: process.cwd(),
              prompt: "Summarize the README without modifying files.",
            },
          ],
        },
      ],
    },
  });

  const runId = run.id ?? run.runId;
  if (!runId) throw new Error("core did not return a run ID");
  await flow.waitWave(runId, "inspect");
  await flow.seal(runId);
  return flow.status(runId);
}
