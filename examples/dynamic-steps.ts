import type { FlowFacade } from "@nones/agentflow";
import { shellStep } from "@nones/agentflow-strategy-shell";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default async function dynamicSteps(flow: FlowFacade) {
  const { id } = await flow.start({
    strategy: workflowStrategy,
    input: {
      waves: [
        { id: "probe", agents: [] },
        { id: "next", agents: [], hole: true },
      ],
      scripts: [
        shellStep({
          id: "version",
          waveId: "probe",
          handler: "bun.version",
        }),
      ],
    },
  });

  const probe = await flow.waitWave(id, "probe", { timeoutMs: 15_000 });
  if ("waves" in probe || probe.status !== "completed") {
    throw new Error("Bun version probe did not complete");
  }
  const output = probe.steps?.find((step) => step.stepId === "version")?.data;
  if (
    output === null ||
    typeof output !== "object" ||
    !("stdout" in output) ||
    typeof output.stdout !== "string"
  ) {
    throw new Error("Bun version probe returned no stdout");
  }

  const version = output.stdout.trim();
  await flow.append(id, {
    waves: [{ id: "next", agents: [] }],
    scripts: version
      ? [
          shellStep({
            id: "ready",
            waveId: "next",
            handler: "version.ready",
            dependsOn: [{ waveId: "probe", id: "version" }],
          }),
        ]
      : [],
  });
  await flow.seal(id);
  const completed = await flow.waitWave(id, { timeoutMs: 15_000 });
  if (completed.status !== "completed") {
    throw new Error("The generated workflow did not complete");
  }
  return { id, version };
}
