/**
 * Two-agent workflow example.
 *
 * Both agents run in parallel inside one wave. Once the wave is terminal the
 * script seals the run so no further work is admitted.
 *
 * Run with:
 *   agentflow run examples/workflow.ts --config examples/agentflow.config.ts
 */
import type { FlowFacade } from "@nones/agentflow";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default async function workflowExample(flow: FlowFacade) {
  const cwd = process.cwd();
  const run = await flow.start({
    strategy: workflowStrategy,
    input: {
      waves: [
        {
          id: "inspect",
          agents: [
            {
              id: "tests",
              prompt:
                "Find the CLI test layout and list the test files. Do not modify anything.",
              cwd,
            },
            {
              id: "contracts",
              prompt:
                "Read docs/contracts.md and summarize the client and flow method names. Do not modify anything.",
              cwd,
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

  console.log(JSON.stringify(await flow.status(runId), null, 2));
}
