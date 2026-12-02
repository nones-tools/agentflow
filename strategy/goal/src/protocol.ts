import type { GoalVerifierConfig } from "./types";

export const GOAL_PROTOCOL_MARKER = "<<<AGENTFLOW_GOAL>>>";
export const GOAL_PROTOCOL_END = "<<<AGENTFLOW_GOAL_END>>>";

export function verifierName(
  verifier?: GoalVerifierConfig,
): string | undefined {
  if (verifier === undefined) {
    return undefined;
  }
  return typeof verifier === "string" ? verifier : verifier.name;
}

export function goalProtocolText(verifier?: GoalVerifierConfig): string {
  const name = verifierName(verifier);
  const lines = [
    "AgentFlow goal protocol:",
    "Finish every reply with exactly one goal status block. The block must be the last content in the reply.",
    'The "status" value must be exactly "continue", "reached" or "blocked". Use "reached" only when the goal is fully achieved, and "blocked" when operator input is required. "reason" is required for "blocked". Use valid JSON, emit exactly one status block, and put no text after the end marker.',
  ];

  if (name !== undefined) {
    lines.push(
      `A verifier named "${name}" must accept your evidence before a "reached" status completes. Put the evidence in the "evidence" field of the status block.`,
    );
  }

  lines.push(
    GOAL_PROTOCOL_MARKER,
    '{"status":"continue","reason":"short reason"}',
    GOAL_PROTOCOL_END,
  );

  return lines.join("\n");
}

function protocolMarkerIndex(prompt: string): number {
  return prompt.search(/^<<<AGENTFLOW_GOAL>>>[ \t]*\r?$/mu);
}

/**
 * Append the completion protocol unless the prompt already contains it.
 */
export function appendGoalProtocol(
  prompt: string,
  verifier?: GoalVerifierConfig,
): string {
  if (protocolMarkerIndex(prompt) !== -1) {
    return prompt;
  }
  return `${prompt.trimEnd()}\n\n${goalProtocolText(verifier)}`;
}

/**
 * Build the first-turn prompt. The goal is placed before any existing protocol
 * block so the completion protocol remains last.
 */
export function buildGoalPrompt(
  agentPrompt: string,
  goal: string,
  verifier?: GoalVerifierConfig,
): string {
  const goalSection = `Goal:\n${goal}`;
  const markerIndex = protocolMarkerIndex(agentPrompt);
  if (markerIndex !== -1) {
    const head = agentPrompt.slice(0, markerIndex).trimEnd();
    const tail = agentPrompt.slice(markerIndex);
    return `${head}\n\n${goalSection}\n\n${tail}`;
  }

  return appendGoalProtocol(
    `${agentPrompt.trimEnd()}\n\n${goalSection}`,
    verifier,
  );
}
