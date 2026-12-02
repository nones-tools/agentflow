import type {
  AgentSpec,
  RunPlan,
  Strategy,
  TurnContext,
  TurnDecision,
} from "@nones/agentflow-core";
import {
  isRecord,
  normalizeGoalInput,
  normalizeGoalSettings,
} from "./internal";
import { parseGoalReply } from "./parse";
import { buildGoalPrompt, goalProtocolText, verifierName } from "./protocol";
import type { GoalReply, GoalSettings, GoalVerifierConfig } from "./types";

const WAVE_ID = "wave-1";

function diagnostic(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function paused(reason: string): TurnDecision {
  return { status: "paused", reason };
}

function failed(reason: string): TurnDecision {
  return { status: "failed", reason };
}

function continuationPrompt(settings: GoalSettings, note?: string): string {
  const lines = ["Continue working toward the goal."];
  if (note !== undefined) {
    lines.push("", note);
  }
  lines.push("", goalProtocolText(settings.verifier));
  return lines.join("\n");
}

function budgetExhausted(
  settings: GoalSettings,
  turns: number,
  elapsedMs: number,
): string | undefined {
  if (settings.maxTurns !== undefined && turns >= settings.maxTurns) {
    return `turn budget of ${settings.maxTurns} is exhausted`;
  }
  if (settings.timeoutMs !== undefined && elapsedMs >= settings.timeoutMs) {
    return `time budget of ${settings.timeoutMs}ms is exhausted`;
  }
  return undefined;
}

function verifierEvidence(
  verifier: GoalVerifierConfig | undefined,
  reply: GoalReply,
): unknown {
  if (
    verifier !== undefined &&
    typeof verifier !== "string" &&
    "evidence" in verifier
  ) {
    return verifier.evidence;
  }
  return reply.evidence;
}

function invalidContext(context: TurnContext): string | undefined {
  if (!isRecord(context)) {
    return "turn context must be an object";
  }
  if (!isRecord(context.agent)) {
    return "turn context agent must be an object";
  }
  if (!isRecord(context.result)) {
    return "turn context result must be an object";
  }
  if (
    typeof context.turns !== "number" ||
    !Number.isInteger(context.turns) ||
    context.turns < 0
  ) {
    return "turn context turns must be a non-negative integer";
  }
  if (
    typeof context.elapsedMs !== "number" ||
    !Number.isFinite(context.elapsedMs) ||
    context.elapsedMs < 0
  ) {
    return "turn context elapsedMs must be a non-negative number";
  }
  if (typeof context.result.status !== "string") {
    return "turn result status must be a string";
  }
  return undefined;
}

async function reachDecision(
  settings: GoalSettings,
  reply: GoalReply,
  context: TurnContext,
  turns: number,
): Promise<TurnDecision> {
  const name = verifierName(settings.verifier);
  if (name === undefined) {
    return {
      status: "complete",
      ...(reply.reason !== undefined ? { reason: reply.reason } : {}),
    };
  }

  if (typeof context.verify !== "function") {
    return paused(
      `verifier "${name}" is configured but no verifier is registered in the runtime`,
    );
  }

  let verified: unknown;
  try {
    verified = await context.verify(
      name,
      verifierEvidence(settings.verifier, reply),
    );
  } catch (error) {
    return paused(`verifier "${name}" failed: ${diagnostic(error)}`);
  }

  if (typeof verified !== "boolean") {
    return paused(`verifier "${name}" did not return a boolean`);
  }

  if (verified) {
    return {
      status: "complete",
      ...(reply.reason !== undefined ? { reason: reply.reason } : {}),
    };
  }

  const budget = budgetExhausted(settings, turns, context.elapsedMs);
  if (budget !== undefined) {
    return paused(`verifier "${name}" rejected the evidence and ${budget}`);
  }

  return {
    status: "continue",
    reason: `verification failed: ${name}`,
    prompt: continuationPrompt(
      settings,
      `The verifier "${name}" rejected the evidence from the previous turn. Re-examine the evidence and continue the work.`,
    ),
  };
}

/**
 * Goal strategy. Its input is `{ agent, goal, maxTurns?, timeoutMs?, verifier? }`.
 * Compilation appends the completion protocol to the first prompt and stores the
 * goal settings on the agent so every decision can read them. The session is
 * retained by core because decisions never carry a session override.
 */
export const goalStrategy: Strategy = {
  id: "goal",
  singleAdapter: true,
  compile(input: unknown): RunPlan {
    const goalInput = normalizeGoalInput(input);

    const settings: GoalSettings = { goal: goalInput.goal };
    if (goalInput.maxTurns !== undefined) {
      settings.maxTurns = goalInput.maxTurns;
    }
    if (goalInput.timeoutMs !== undefined) {
      settings.timeoutMs = goalInput.timeoutMs;
    }
    if (goalInput.verifier !== undefined) {
      settings.verifier = goalInput.verifier;
    }

    const spec: AgentSpec = {
      ...goalInput.agent,
      prompt: buildGoalPrompt(
        goalInput.agent.prompt,
        goalInput.goal,
        goalInput.verifier,
      ),
      strategy: "goal",
      strategyInput: settings,
    };

    return {
      waves: [{ id: WAVE_ID, agents: [spec] }],
    };
  },

  async decide(context: TurnContext): Promise<TurnDecision> {
    const contextError = invalidContext(context);
    if (contextError !== undefined) {
      return paused(contextError);
    }

    const result = context.result;
    if (result.status === "failed") {
      return failed(result.error?.trim() || "goal turn failed");
    }
    if (result.status !== "succeeded") {
      return paused(`goal turn ended with status "${result.status}"`);
    }

    let settings: GoalSettings;
    try {
      settings = normalizeGoalSettings(
        context.agent.strategyInput,
        "agent.strategyInput",
      );
    } catch (error) {
      return paused(`invalid goal settings: ${diagnostic(error)}`);
    }

    let reply: GoalReply;
    try {
      reply = parseGoalReply(result.text);
    } catch (error) {
      return paused(`invalid goal response: ${diagnostic(error)}`);
    }

    const turns = Math.max(1, context.turns);

    if (reply.status === "reached") {
      return reachDecision(settings, reply, context, turns);
    }

    if (reply.status === "blocked") {
      return paused(`blocked: ${reply.reason}`);
    }

    const budget = budgetExhausted(settings, turns, context.elapsedMs);
    if (budget !== undefined) {
      return paused(`goal is not complete and ${budget}`);
    }

    return {
      status: "continue",
      ...(reply.reason !== undefined ? { reason: reply.reason } : {}),
      prompt: continuationPrompt(settings),
    };
  },
};
