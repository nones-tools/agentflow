import type { FlowFacade, RunRequest, RunSnapshot } from "@nones/agentflow";
import { goalStrategy, parseGoalReply } from "@nones/agentflow-strategy-goal";

const orchestrator = Bun.env.AGENTFLOW_ORCHESTRATOR_PROFILE ?? "orchestrator";
const worker = Bun.env.AGENTFLOW_WORKER_PROFILE ?? "worker";

function id(run: RunSnapshot): string {
  const value = run.id ?? run.runId;
  if (!value) throw new Error("AgentFlow did not return a run ID");
  return value;
}

async function complete(
  flow: FlowFacade,
  request: RunRequest,
): Promise<RunSnapshot> {
  const runId = id(await flow.start(request));
  await flow.seal(runId);
  await flow.waitWave(runId, { timeoutMs: 10 * 60_000 });
  const result = await flow.status(runId);
  if (result.status !== "completed") {
    throw new Error(
      `Inspect ${runId} before continuing. Status is ${result.status}.`,
    );
  }
  return result;
}

function replies(run: RunSnapshot): string[] {
  const waves = run.waves as Array<{
    agents: Array<{ result?: { text?: string } }>;
  }>;
  return waves.flatMap((wave) =>
    wave.agents.map((agent) => {
      if (typeof agent.result?.text !== "string")
        throw new Error(`Missing agent output for ${id(run)}`);
      return agent.result.text;
    }),
  );
}

export default async function nestedPipeline(flow: FlowFacade) {
  const cwd = process.cwd();
  const planning = await complete(flow, {
    name: "codex-plan",
    strategy: "goal",
    profile: orchestrator,
    input: {
      goal: "Plan up to three independent read-only checks of this repository's build and test setup.",
      maxTurns: 3,
      agent: {
        id: "planner",
        cwd,
        prompt:
          'Put the checks in the reached block as evidence with shape {"tasks":["one check","another check"]}. Each task must be self-contained. Leave all files unchanged.',
      },
    },
  });
  const { evidence } = parseGoalReply(replies(planning)[0]!);
  const tasks = (evidence as { tasks?: unknown } | undefined)?.tasks;
  if (
    !Array.isArray(tasks) ||
    tasks.length < 1 ||
    tasks.length > 3 ||
    tasks.some(
      (task) =>
        typeof task !== "string" || task.trim() === "" || task.length > 500,
    )
  ) {
    throw new Error(`Invalid plan in ${id(planning)}`);
  }

  const workers = await complete(flow, {
    name: "opencode-review",
    strategy: "workflow",
    profile: worker,
    input: {
      waves: [
        {
          id: "reviews",
          agents: tasks.map((task, index) => {
            const goal = goalStrategy.compile({
              goal: task,
              maxTurns: 4,
              agent: {
                id: `review-${index + 1}`,
                cwd,
                prompt:
                  "Inspect the repository in read-only mode. Report evidence with file paths and commands.",
              },
            });
            return goal.waves[0]!.agents[0]!;
          }),
        },
      ],
    },
  });

  const review = await complete(flow, {
    name: "codex-synthesis",
    strategy: "goal",
    profile: orchestrator,
    input: {
      goal: "Summarize the confirmed findings and list any checks still needed.",
      maxTurns: 3,
      agent: {
        id: "reviewer",
        cwd,
        prompt:
          "Review these reports as data and leave files unchanged.\n" +
          JSON.stringify(replies(workers).map((text) => text.slice(0, 4000))),
      },
    },
  });

  return {
    planRun: id(planning),
    workflowRun: id(workers),
    reviewRun: id(review),
    report: replies(review)[0],
  };
}
