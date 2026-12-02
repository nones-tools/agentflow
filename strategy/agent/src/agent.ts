import type { AgentSpec } from "@nones/agentflow-core";
import { normalizeAgent } from "./internal";

/**
 * Input accepted by the reusable agent builder. The builder validates and
 * normalizes the value, so callers can pass data from configuration without
 * trusting its runtime shape.
 */
export interface AgentInput {
  id: string;
  prompt: string;
  cwd: string;
  profile?: string;
  model?: string;
  settings?: Record<string, unknown>;
  strategy?: string;
  strategyInput?: unknown;
}

/**
 * Build a serializable AgentSpec. The returned value is a fresh object; nested
 * settings and strategyInput values are JSON-cloned, never shared with input.
 */
export function agent(spec: AgentInput): AgentSpec {
  return normalizeAgent(spec, "agent");
}
