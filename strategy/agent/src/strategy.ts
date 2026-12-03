import type { AgentSpec, RunPlan, Strategy } from "@nones/agentflow-core";
import {
  assertOnlyKeys,
  expectRecord,
  fail,
  normalizeAgent,
  normalizeArtifacts,
} from "./internal";

const STRATEGY_INPUT_FIELDS = ["agent", "artifacts"] as const;

const WAVE_ID = "wave-1";

/**
 * Single-agent strategy. Its input is `{ agent, artifacts? }` and it compiles
 * to a one-wave RunPlan.
 */
export const agentStrategy: Strategy = {
  id: "agent",
  singleAdapter: true,
  presentationConfiguration: {
    layout: "agents",
  },
  compile(input: unknown): RunPlan {
    const path = "agent strategy input";
    const record = expectRecord(input, path);
    assertOnlyKeys(record, STRATEGY_INPUT_FIELDS, path);

    if (record.agent === undefined) {
      fail(`${path}.agent`, "is required");
    }
    const spec: AgentSpec = normalizeAgent(record.agent, `${path}.agent`);

    const plan: RunPlan = {
      waves: [{ id: WAVE_ID, agents: [spec] }],
    };

    if (record.artifacts !== undefined) {
      plan.artifacts = normalizeArtifacts(
        record.artifacts,
        `${path}.artifacts`,
      );
    }

    return plan;
  },
};
