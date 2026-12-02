/**
 * Native JavaScript workflow fixture. This is the same scenario as
 * wave-workflow.ts so the harness proves both extensions load natively.
 */
export default async function runJsWaveWorkflow(flow) {
  const started = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "wave-1",
          agents: [
            {
              id: "js-agent-1",
              prompt: "first synthetic turn",
              cwd: process.cwd(),
            },
          ],
        },
      ],
      artifacts: [{ id: "summary", type: "json", required: true }],
    },
  });

  const runId = started.id ?? started.runId;
  if (typeof runId !== "string") {
    throw new Error("start() did not return a run id");
  }

  const firstWave = await flow.waitWave(runId, "wave-1");
  const append = await flow.append(runId, {
    waves: [
      {
        id: "wave-2",
        agents: [
          {
            id: "js-agent-2",
            prompt: "appended synthetic turn",
            cwd: process.cwd(),
          },
        ],
      },
    ],
  });
  await flow.seal(runId);
  const status = await flow.status(runId);
  const attach =
    typeof flow.attach === "function"
      ? await flow.attach(runId, { after: 0 })
      : undefined;

  return {
    kind: "js",
    runId,
    firstWave,
    append,
    status,
    attach,
  };
}
