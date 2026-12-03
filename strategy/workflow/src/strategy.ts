import type { RunPlan, Strategy } from "@nones/agentflow-core";
import { fail, isRecord, normalizeRunPlan } from "./internal";

/**
 * Workflow strategy. Its input is already a RunPlan; compilation validates and
 * clones the value. `singleAdapter` is true because a workflow run must use one
 * adapter ID across every agent and every append operation.
 */
export const workflowStrategy: Strategy = {
  id: "workflow",
  singleAdapter: true,
  presentationConfiguration: {
    layout: "workflow",
  },
  compile(input: unknown): RunPlan {
    const plan = normalizeRunPlan(input);
    const payload = plan.metadata?.envelope?.payload;
    if (
      isRecord(payload) &&
      Array.isArray(payload.unsupported) &&
      payload.unsupported.length > 0
    ) {
      fail(
        "plan",
        "contains steps the scheduler cannot admit: " +
          payload.unsupported.join(", "),
      );
    }
    return plan;
  },
};
