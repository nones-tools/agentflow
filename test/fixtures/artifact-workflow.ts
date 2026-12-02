type Facade = {
  start(request: unknown): Promise<any>;
  waitWave(runId: string, waveId: string): Promise<any>;
};

/**
 * Artifact fixture: declares JSON and text artifacts so the harness can assert
 * that `output <run> report` writes only the selected artifact to stdout.
 */
export default async function runArtifactWorkflow(
  flow: Facade,
): Promise<Record<string, unknown>> {
  const started = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "artifact-wave",
          agents: [
            {
              id: "artifact-agent",
              prompt: "produce declared artifacts",
              cwd: process.cwd(),
            },
          ],
        },
      ],
      artifacts: [
        { id: "report", type: "json", required: true },
        { id: "note", type: "text" },
      ],
    },
  });

  const runId = started.id ?? started.runId;
  if (typeof runId !== "string") {
    throw new Error("start() did not return a run id");
  }

  await flow.waitWave(runId, "artifact-wave");

  return {
    kind: "artifact",
    runId,
    artifactId: "report",
    textArtifactId: "note",
  };
}
