type Facade = {
  start(request: unknown): Promise<{ id?: string; runId?: string }>;
  seal(runId: string): Promise<unknown>;
};

export default async function operatorWorkflow(flow: Facade) {
  const started = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "operator-first",
          agents: [
            {
              id: "drain-slow",
              prompt: "SLOW: finishing synthetic turn",
              cwd: process.cwd(),
            },
          ],
        },
        {
          id: "operator-next",
          agents: [
            {
              id: "drain-quick",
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
  return { runId };
}
