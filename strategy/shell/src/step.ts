import type { PlanHandlerStep, PlanStepRef } from "@nones/agentflow-core";
import {
  assertOnlyKeys,
  expectEngineId,
  expectHandlerName,
  expectOptionalString,
  expectRecord,
  fail,
} from "./internal";

const STEP_FIELDS = [
  "id",
  "kind",
  "waveId",
  "handler",
  "handlerVersion",
  "dependsOn",
  "description",
  "cwd",
] as const;

const DEPENDENCY_FIELDS = ["waveId", "id"] as const;

export interface ShellStepInput {
  /** Stable step ID, unique within its wave. */
  id: string;
  /** Wave that owns this script step. */
  waveId: string;
  /** Registered handler name from trusted daemon configuration. */
  handler: string;
  /** Optional exact handler version pin. */
  handlerVersion?: string;
  /** Steps whose settled results become this handler's `upstream` map. */
  dependsOn?: readonly PlanStepRef[];
  /** Prose only; never executed. */
  description?: string;
  /**
   * Optional plan metadata. A shell handler never uses it to change its
   * execution directory; only trusted handler configuration controls cwd.
   */
  cwd?: string;
  /** Only `"script"` is accepted; the field is serialized explicitly. */
  kind?: "script";
}

/**
 * Build a `PlanHandlerStep` for a trusted shell handler. This is data-only:
 * it carries a handler name and step coordinates, never a command, argv, env
 * or executable source. Unknown fields and raw command fields are rejected.
 */
export function shellStep(input: ShellStepInput): PlanHandlerStep {
  const path = "shell step";
  const record = expectRecord(input, path);
  assertOnlyKeys(record, STEP_FIELDS, path);

  if (record.kind !== undefined && record.kind !== "script") {
    fail(`${path}.kind`, 'must be "script"');
  }

  const step: PlanHandlerStep = {
    id: expectEngineId(record.id, `${path}.id`),
    kind: "script",
    handler: expectHandlerName(record.handler, `${path}.handler`),
    waveId: expectEngineId(record.waveId, `${path}.waveId`),
  };

  const handlerVersion = expectOptionalString(
    record.handlerVersion,
    `${path}.handlerVersion`,
  );
  if (handlerVersion !== undefined) {
    step.handlerVersion = handlerVersion;
  }

  const description = expectOptionalString(
    record.description,
    `${path}.description`,
  );
  if (description !== undefined) {
    step.description = description;
  }

  const cwd = expectOptionalString(record.cwd, `${path}.cwd`);
  if (cwd !== undefined) {
    step.cwd = cwd;
  }

  if (record.dependsOn !== undefined) {
    if (!Array.isArray(record.dependsOn)) {
      fail(`${path}.dependsOn`, "must be an array of step references");
    }
    step.dependsOn = record.dependsOn.map((value, index) => {
      const refPath = `${path}.dependsOn[${index}]`;
      const ref = expectRecord(value, refPath);
      assertOnlyKeys(ref, DEPENDENCY_FIELDS, refPath);
      return {
        waveId: expectEngineId(ref.waveId, `${refPath}.waveId`),
        id: expectEngineId(ref.id, `${refPath}.id`),
      };
    });
  }

  return step;
}
