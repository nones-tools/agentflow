import type { AgentSpec } from "@nones/agentflow-core";
import { normalizeGoalInput } from "./internal";
import { buildGoalPrompt } from "./protocol";
import type { GoalInput, GoalSettings } from "./types";

function goalSettings(input: GoalInput): GoalSettings {
  const settings: GoalSettings = { goal: input.goal };
  if (input.maxTurns !== undefined) {
    settings.maxTurns = input.maxTurns;
  }
  if (input.timeoutMs !== undefined) {
    settings.timeoutMs = input.timeoutMs;
  }
  if (input.verifier !== undefined) {
    settings.verifier = input.verifier;
  }
  return settings;
}

/**
 * Build the same single goal agent that {@link goalStrategy.compile} produces.
 *
 * The builder shares the standalone strategy normalization and protocol, so an
 * embedded goal agent is validated and serialized exactly like a goal run.
 */
export function goalAgent(input: GoalInput): AgentSpec {
  return buildGoalAgent(input);
}

/**
 * Unknown-input entry used by `goalStrategy.compile`. The public builder keeps
 * its explicit `GoalInput` type while the runtime still validates the value.
 */
export function buildGoalAgent(input: unknown): AgentSpec {
  const normalized = normalizeGoalInput(input);
  return {
    ...normalized.agent,
    prompt: buildGoalPrompt(
      normalized.agent.prompt,
      normalized.goal,
      normalized.verifier,
    ),
    strategy: "goal",
    strategyInput: goalSettings(normalized),
  };
}
