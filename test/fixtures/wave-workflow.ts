type Facade = {
  start(request: unknown): Promise<any>;
  append(runId: string, input: unknown): Promise<any>;
  status(runId: string): Promise<any>;
  waitWave(runId: string, waveId: string): Promise<any>;
  seal(runId: string): Promise<any>;
  attach?(runId: string, options?: unknown): Promise<any>;
};

/**
 * Native TypeScript workflow fixture. Loaded by the fake CLI, and by the real
 * CLI when AGENTFLOW_CLI is configured. It exercises start, waitWave,
 * same-run append, status and (when the facade exposes it) attach.
 */
export default async function runTsWaveWorkflow(
  flow: Facade,
): Promise<Record<string, unknown>> {
  const started = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "wave-1",
          agents: [
            {
              id: "ts-agent-1",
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
            id: "ts-agent-2",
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
    kind: "ts",
    runId,
    firstWave,
    append,
    status,
    attach,
  };
}
