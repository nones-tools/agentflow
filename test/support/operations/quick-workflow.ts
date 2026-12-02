type Facade = {
  start(request: unknown): Promise<{ id?: string; runId?: string }>;
  seal(runId: string): Promise<unknown>;
};

export default async function quickWorkflow(
  flow: Facade,
): Promise<Record<string, unknown>> {
  const started = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "quick-wave",
          agents: [
            {
              id: "quick-step",
              prompt: "quick synthetic turn",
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
  await flow.seal(runId);
  return { kind: "operations-quick", runId };
}
