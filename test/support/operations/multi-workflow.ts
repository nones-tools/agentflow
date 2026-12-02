type Facade = {
  start(request: unknown): Promise<{ id?: string; runId?: string }>;
  seal(runId: string): Promise<unknown>;
};

function wave(id: string) {
  return {
    strategy: "workflow",
    input: {
      waves: [
        {
          id,
          agents: [
            {
              id: `${id}-step`,
              prompt: "quick synthetic turn",
              cwd: process.cwd(),
            },
          ],
        },
      ],
    },
  };
}

export default async function multiWorkflow(
  flow: Facade,
): Promise<Record<string, unknown>> {
  const first = await flow.start(wave("multi-one"));
  const second = await flow.start(wave("multi-two"));
  const runIds = [first.id ?? first.runId, second.id ?? second.runId];
  for (const runId of runIds) {
    if (typeof runId !== "string")
      throw new Error("start() did not return a run id");
    await flow.seal(runId);
  }
  return { kind: "operations-multi", runIds };
}
