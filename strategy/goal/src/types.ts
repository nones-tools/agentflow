import type { AgentSpec } from "@nones/agentflow-core";

export type GoalVerifierConfig =
  | string
  | {
      name: string;
      evidence?: unknown;
    };

export interface GoalSettings {
  goal: string;
  maxTurns?: number;
  timeoutMs?: number;
  verifier?: GoalVerifierConfig;
}

export interface GoalInput extends GoalSettings {
  agent: AgentSpec;
}

export type GoalStatus = "continue" | "reached" | "blocked";

export interface GoalReply {
  status: GoalStatus;
  reason?: string;
  evidence?: unknown;
}
