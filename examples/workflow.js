// Run with: agentflow run examples/workflow.js --config agentflow.config.json
export default async function workflowExample(flow) {
  const run = await flow.start({
    strategy: "workflow",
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
