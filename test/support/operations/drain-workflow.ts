type Facade = {
  start(request: unknown): Promise<{ id?: string; runId?: string }>;
};

export default async function drainWorkflow(
  flow: Facade,
): Promise<Record<string, unknown>> {
  const started = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "drain-wave",
          agents: [
            {
              id: "drain-quick",
              prompt: "quick synthetic turn",
              cwd: process.cwd(),
            },
            {
              id: "drain-slow",
              prompt: "SLOW: finishing synthetic turn",
              cwd: process.cwd(),
            },
          ],
        },
      ],
    },
  });
  const runId = started.id ?? started.runId;
  if (typeof runId !== "string")
    throw new Error("start() did not return a run id");
  return { kind: "operations-drain", runId };
}
