import type {
  FlowFacade,
  RunSnapshot,
  ScriptRunRequest,
} from "@nones/agentflow";
import {
  goalAgent,
  goalStrategy,
  parseGoalReply,
} from "@nones/agentflow-strategy-goal";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

const orchestrator = Bun.env.AGENTFLOW_ORCHESTRATOR_PROFILE ?? "orchestrator";
const worker = Bun.env.AGENTFLOW_WORKER_PROFILE ?? "worker";

async function complete(
  flow: FlowFacade,
  request: ScriptRunRequest,
): Promise<RunSnapshot> {
  const run = await flow.start(request);
  await flow.seal(run.id);
  await flow.waitWave(run.id, { timeoutMs: 10 * 60_000 });
  const result = await flow.status(run.id);
  if (result.status !== "completed") {
    throw new Error(
      `Inspect ${run.id} before continuing. Status is ${result.status}.`,
    );
  }
  return result;
}

function replies(run: RunSnapshot): string[] {
  return run.waves.flatMap((wave) =>
    wave.agents.map((agent) => {
      const text = agent.result?.text;
      if (typeof text !== "string") {
        throw new Error(`Missing agent output for ${run.id}`);
      }
      return text;
    }),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isTask(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && value.length <= 500
  );
}

function planTasks(evidence: unknown): string[] {
  if (!isRecord(evidence)) {
    throw new Error("Plan evidence must be an object");
  }
  const tasks = evidence.tasks;
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 3) {
    throw new Error("Plan evidence must contain between one and three tasks");
  }
  const strings: string[] = [];
  for (const task of tasks) {
    if (!isTask(task)) {
      throw new Error("Every planned task must be a non-empty string");
    }
    strings.push(task);
  }
  return strings;
}

export default async function nestedPipeline(flow: FlowFacade) {
  const cwd = process.cwd();
  const planning = await complete(flow, {
    name: "codex-plan",
    strategy: goalStrategy,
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
  const planningReply = replies(planning)[0];
  if (planningReply === undefined) {
    throw new Error(`Missing plan in ${planning.id}`);
  }
  const tasks = planTasks(parseGoalReply(planningReply).evidence);

  const workers = await complete(flow, {
    name: "opencode-review",
    strategy: workflowStrategy,
    profile: worker,
    input: {
      waves: [
        {
          id: "reviews",
          agents: tasks.map((task, index) =>
            goalAgent({
              goal: task,
              maxTurns: 4,
              agent: {
                id: `review-${index + 1}`,
                cwd,
                prompt:
                  "Inspect the repository in read-only mode. Report evidence with file paths and commands.",
              },
            }),
          ),
        },
      ],
    },
  });

  const review = await complete(flow, {
    name: "codex-synthesis",
    strategy: goalStrategy,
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

  const report = replies(review)[0];
  if (report === undefined) {
    throw new Error(`Missing report in ${review.id}`);
  }

  return {
    planRun: planning.id,
    workflowRun: workers.id,
    reviewRun: review.id,
    report,
  };
}
