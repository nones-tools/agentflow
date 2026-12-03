import type { RunPlan, Strategy } from "@nones/agentflow-core";
import {
  assertOnlyKeys,
  expectEngineId,
  expectHandlerName,
  expectOptionalString,
  expectRecord,
} from "./internal";
import { shellStep } from "./step";

const WAVE_ID = "wave-1";
const DEFAULT_STEP_ID = "shell";

const STRATEGY_INPUT_FIELDS = [
  "handler",
  "id",
  "handlerVersion",
  "description",
] as const;

export interface ShellStrategyInput {
  /** Registered handler name from trusted daemon configuration. */
  handler: string;
  /** Step ID inside the single wave. Defaults to `"shell"`. */
  id?: string;
  /** Optional exact handler version pin. */
  handlerVersion?: string;
  /** Prose only; never executed. */
  description?: string;
}

/**
 * Standalone shell strategy. Its input names one registered trusted handler and
 * compiles to a sealed plan with a single empty wave and one script step.
 */
export const shellStrategy: Strategy = {
  id: "shell",
  singleAdapter: true,
  presentationConfiguration: {
    layout: "workflow",
  },
  compile(input: unknown): RunPlan {
    const path = "shell strategy input";
    const record = expectRecord(input, path);
    assertOnlyKeys(record, STRATEGY_INPUT_FIELDS, path);

    const handler = expectHandlerName(record.handler, `${path}.handler`);
    const id =
      record.id === undefined
        ? DEFAULT_STEP_ID
        : expectEngineId(record.id, `${path}.id`);
    const handlerVersion = expectOptionalString(
      record.handlerVersion,
      `${path}.handlerVersion`,
    );
    const description = expectOptionalString(
      record.description,
      `${path}.description`,
    );

    const step = shellStep({
      id,
      waveId: WAVE_ID,
      handler,
      ...(handlerVersion === undefined ? {} : { handlerVersion }),
      ...(description === undefined ? {} : { description }),
    });

    return {
      waves: [{ id: WAVE_ID, agents: [] }],
      scripts: [step],
      sealed: true,
    };
  },
};
