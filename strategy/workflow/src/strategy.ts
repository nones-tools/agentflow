import type { RunPlan, Strategy } from "@nones/agentflow-core";
import { normalizeRunPlan } from "./internal";

/**
 * Workflow strategy. Its input is already a RunPlan; compilation validates and
 * clones the value. `singleAdapter` is true because a workflow run must use one
 * adapter ID across every agent and every append operation.
 */
export const workflowStrategy: Strategy = {
  id: "workflow",
  singleAdapter: true,
  compile(input: unknown): RunPlan {
    return normalizeRunPlan(input);
  },
};
