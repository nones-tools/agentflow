import { createHash } from "node:crypto";
import type { PlanHandlerStep, RunPlan, WaveSpec } from "@nones/agentflow-core";
import {
  assertJsonValue,
  assertOnlyKeys,
  cloneJson,
  expectEngineId,
  expectId,
  expectOptionalString,
  expectRecord,
  expectString,
  fail,
  isRecord,
  normalizeArtifacts,
  normalizeRunPlan,
} from "./internal";

/**
 * Serialized deterministic phase/round workflow expansion.
 *
 * The expanded document is presentation and planning data: it declares
 * phases, rounds, ordered steps, step kinds, handler references, declared
 * dependencies and input/output schema references. It never carries
 * executable source and its digest is a pure function of its own content.
 */
export const WORKFLOW_EXPANSION_VERSION = 1;

export type WorkflowStepKind = "agent" | "script" | "gate" | "module";

export type WorkflowRoundMode = "barrier" | "foreach";

export interface WorkflowStepDependency {
  /** Fully qualified step key (`<phase>/<round>/<step>`). */
  step: string;
  /** Omitted means the dependency must succeed. */
  on?: "succeeded" | "failed" | "completed";
}

export interface WorkflowStep {
  /** Stable logical key: `<phase>/<round>/<step>`. Not an engine ID. */
  key: string;
  /** Local step id, unique within its round. */
  id: string;
  kind: WorkflowStepKind;
  phase: string;
  round: string;
  /** Wave ID this step maps to in the engine plan. */
  wave: string;
  /**
   * Engine-facing ID. Present for agent steps and identical to the plan's
   * agent ID; absent for script, gate and module steps that the engine does
   * not execute directly yet.
   */
  agentId?: string;
  /** 1-based position inside the round. */
  order: number;
  /** Stable item key for a foreach-expanded round. */
  itemKey?: string;
  /** Trusted versioned handler name; never executable source. */
  handler?: string;
  handlerVersion?: string;
  dependencies: WorkflowStepDependency[];
  /** Names of declared artifacts produced by this step. */
  outputs: string[];
  /** JSON Schema for the step input; merged at declaration time only. */
  inputSchema?: Record<string, unknown>;
  /** JSON Schema for the step output. */
  outputSchema?: Record<string, unknown>;
}

export interface WorkflowRound {
  id: string;
  phase: string;
  /** Wave ID in the engine plan. */
  wave: string;
  index: number;
  mode: WorkflowRoundMode;
  steps: WorkflowStep[];
}

export interface WorkflowPhase {
  id: string;
  index: number;
  rounds: WorkflowRound[];
}

/** Provenance fields a caller supplies when registering one expanded step. */
type StepOrigin = Omit<
  WorkflowStepProvenance,
  "step" | "phase" | "round" | "itemKey" | "reverseDependencies"
>;

/** Where an expanded step came from, for provenance and diagnostics. */
export interface WorkflowStepProvenance {
  step: string;
  phase: string;
  round: string;
  itemKey?: string;
  source: "agent" | "script" | "gate" | "module" | "foreach";
  /** Index of the declaring phase and step, when declared explicitly. */
  declaredPhase?: number;
  declaredStep?: number;
  expandedFrom?: string;
  reverseDependencies: string[];
}

export interface WorkflowExpansion {
  version: number;
  /** Waves that the expanded phases map to, in execution order. */
  waves: WaveSpec[];
  phases: WorkflowPhase[];
  /** Stable step order across the whole document. */
  steps: WorkflowStep[];
  provenance: WorkflowStepProvenance[];
  artifacts: string[];
  /** SHA-256 over the canonical document (without this field). */
  digest: string;
}

const STEP_PARAM_FIELDS = [
  "id",
  "prompt",
  "profile",
  "model",
  "settings",
  "outputs",
  "inputSchema",
  "outputSchema",
] as const;
const SCRIPT_STEP_FIELDS = [
  "id",
  "handler",
  "handlerVersion",
  "dependsOn",
  "outputs",
  "inputSchema",
  "outputSchema",
] as const;
const GATE_STEP_FIELDS = ["id", "gate", "dependsOn", "outputs"] as const;
const MODULE_STEP_FIELDS = ["id", "operation", "dependsOn"] as const;
const ROUND_FIELDS = [
  "id",
  "mode",
  "foreach",
  "itemKey",
  "agents",
  "scripts",
  "gates",
  "modules",
] as const;
const PHASE_FIELDS = ["id", "cwd", "rounds"] as const;
const EXPANSION_INPUT_FIELDS = [
  "phases",
  "profile",
  "artifacts",
  "sealed",
] as const;

function expand(
  value: unknown,
  path = "workflow expansion input",
): {
  phases: WorkflowPhase[];
  steps: WorkflowStep[];
  provenance: WorkflowStepProvenance[];
  waves: WaveSpec[];
  artifacts: string[];
  profile?: string;
  sealed?: boolean;
} {
  const record = expectRecord(value, path);
  assertOnlyKeys(record, EXPANSION_INPUT_FIELDS, path);

  if (record.phases === undefined) {
    fail(`${path}.phases`, "is required");
  }
  if (!Array.isArray(record.phases)) {
    fail(`${path}.phases`, "must be an array");
  }

  const phaseIds = new Set<string>();
  const waveIds = new Set<string>();
  const stepKeys = new Set<string>();
  const agentIds = new Set<string>();
  const provenance: WorkflowStepProvenance[] = [];
  const phases: WorkflowPhase[] = [];
  const steps: WorkflowStep[] = [];
  const waves: WaveSpec[] = [];

  const registerStep = (step: WorkflowStep, origin: StepOrigin): void => {
    if (stepKeys.has(step.key)) {
      fail(`${path}.phases`, `duplicate expanded step "${step.key}"`);
    }
    stepKeys.add(step.key);
    steps.push(step);
    provenance.push({
      step: step.key,
      phase: step.phase,
      round: step.round,
      ...(step.itemKey === undefined ? {} : { itemKey: step.itemKey }),
      reverseDependencies: [],
      ...origin,
    });
  };

  record.phases.forEach((phaseValue, phaseIndex) => {
    const phasePath = `${path}.phases[${phaseIndex}]`;
    const phaseRecord = expectRecord(phaseValue, phasePath);
    assertOnlyKeys(phaseRecord, PHASE_FIELDS, phasePath);

    const id = expectId(phaseRecord.id, `${phasePath}.id`);
    if (phaseIds.has(id)) {
      fail(`${phasePath}.id`, `duplicate phase id "${id}"`);
    }
    phaseIds.add(id);

    if (!Array.isArray(phaseRecord.rounds)) {
      fail(`${phasePath}.rounds`, "must be an array");
    }

    const phase: WorkflowPhase = { id, index: phaseIndex, rounds: [] };
    const roundIds = new Set<string>();

    phaseRecord.rounds.forEach((roundValue, roundIndex) => {
      const roundPath = `${phasePath}.rounds[${roundIndex}]`;
      const roundRecord = expectRecord(roundValue, roundPath);
      assertOnlyKeys(roundRecord, ROUND_FIELDS, roundPath);

      const roundId =
        roundRecord.id === undefined
          ? `round-${roundIndex + 1}`
          : expectId(roundRecord.id, `${roundPath}.id`);
      if (roundIds.has(roundId)) {
        fail(`${roundPath}.id`, `duplicate round id "${roundId}"`);
      }
      roundIds.add(roundId);

      const mode: WorkflowRoundMode =
        roundRecord.mode === undefined
          ? "barrier"
          : (roundRecord.mode as WorkflowRoundMode);
      if (mode !== "barrier" && mode !== "foreach") {
        fail(`${roundPath}.mode`, 'must be "barrier" or "foreach"');
      }

      const waveId = uniqueWaveId(id, roundId, waveIds);

      const round: WorkflowRound = {
        id: roundId,
        phase: id,
        wave: waveId,
        index: roundIndex,
        mode,
        steps: [],
      };
      const agents = expandRoundSteps({
        roundRecord,
        roundPath,
        rootPath: path,
        roundId,
        waveId,
        phaseId: id,
        mode,
        phaseIndex,
        cwd: expectString(phaseRecord.cwd, `${phasePath}.cwd`),
        agentIds,
        registerStep,
        onRoundStep: (step) => round.steps.push(step),
      });

      if (
        agents.length === 0 &&
        !round.steps.some(
          (step) => step.kind === "script" || step.kind === "gate",
        )
      ) {
        fail(
          `${roundPath}`,
          "must contain at least one agent step, or a trusted script or gate step when the round has no agents",
        );
      }
      phase.rounds.push(round);
      waves.push({ id: waveId, agents });
    });

    phases.push(phase);
  });

  const artifacts =
    record.artifacts === undefined
      ? []
      : normalizeArtifacts(record.artifacts, `${path}.artifacts`).map(
          (artifact) => artifact.id,
        );

  if (record.sealed !== undefined && typeof record.sealed !== "boolean") {
    fail(`${path}.sealed`, "must be a boolean");
  }

  validateDependencies(steps, `${path}`);

  // Final guard: the expansion must convert into a RunPlan the engine accepts.
  // Trusted handler steps are included so a non-agent-only round is validated
  // against the same plan shape core receives.
  const profile = expectOptionalString(record.profile, `${path}.profile`);
  const sealed = record.sealed as boolean | undefined;
  const guardSteps = steps
    .filter((step) => step.kind === "script" || step.kind === "gate")
    .map((step) => {
      if (step.handler === undefined) {
        fail(step.key, "must have a registered handler reference");
      }
      return {
        id: step.key,
        waveId: step.wave,
        kind: step.kind,
        handler: step.handler,
      };
    });
  const guardScripts = guardSteps.filter((step) => step.kind === "script");
  const guardGates = guardSteps.filter((step) => step.kind === "gate");
  try {
    normalizeRunPlan(
      {
        waves,
        ...(profile === undefined ? {} : { profile }),
        ...(sealed === undefined ? {} : { sealed }),
        ...(guardScripts.length === 0 ? {} : { scripts: guardScripts }),
        ...(guardGates.length === 0 ? {} : { gates: guardGates }),
      },
      `${path}`,
    );
  } catch (error) {
    fail(`${path}`, (error as Error).message);
  }

  return {
    phases,
    steps,
    provenance,
    waves,
    artifacts,
    profile,
    sealed,
  };
}

/**
 * Engine-facing ID: a derived `<a>/<b>` (wave) or `<a>@<b>` (foreach agent)
 * string. The engine accepts these separators; logical step keys keep the same
 * text so inspection and plan IDs stay aligned.
 */
function engineId(value: string, path: string): string {
  return expectEngineId(value, path);
}

/**
 * Strip the document-root prefix (`workflow expansion input`) from a field
 * path so provenance reports input-relative locations like
 * `phases[1].rounds[0].agents[0]`.
 */
function withoutPathPrefix(fieldPath: string, rootPath: string): string {
  const prefix = `${rootPath}.`;
  return fieldPath.startsWith(prefix)
    ? fieldPath.slice(prefix.length)
    : fieldPath;
}

function uniqueWaveId(phaseId: string, roundId: string, waveIds: Set<string>) {
  const waveId = engineId(`${phaseId}/${roundId}`, "wave.id");
  if (waveIds.has(waveId)) {
    fail("wave.id", `duplicate wave id "${waveId}"`);
  }
  waveIds.add(waveId);
  return waveId;
}

function expandRoundSteps(input: {
  roundRecord: Record<string, unknown>;
  roundPath: string;
  rootPath: string;
  roundId: string;
  waveId: string;
  phaseId: string;
  mode: WorkflowRoundMode;
  phaseIndex: number;
  cwd: string;
  agentIds: Set<string>;
  registerStep: (step: WorkflowStep, origin: StepOrigin) => void;
  onRoundStep: (step: WorkflowStep) => void;
}): WaveSpec["agents"] {
  const { roundRecord, roundPath, roundId, waveId, phaseId, mode } = input;
  const agents: WaveSpec["agents"] = [];
  const localIds = new Set<string>();
  let order = 0;

  const nextOrder = (): number => {
    order += 1;
    return order;
  };

  const key = (stepId: string): string => `${phaseId}/${roundId}/${stepId}`;

  const checkLocalId = (id: string, stepPath: string): void => {
    if (localIds.has(id)) {
      fail(stepPath, `duplicate step id "${id}" in round ${roundId}`);
    }
    localIds.add(id);
  };

  const list = (field: string): unknown[] => {
    const value = roundRecord[field];
    if (value !== undefined && !Array.isArray(value)) {
      fail(`${roundPath}.${field}`, "must be an array");
    }
    return value === undefined ? [] : value;
  };

  // foreach: the same agent template is expanded once per stable item key.
  const items: string[] = [];
  if (roundRecord.foreach !== undefined) {
    if (!Array.isArray(roundRecord.foreach)) {
      fail(`${roundPath}.foreach`, "must be an array of stable item keys");
    }
    if (mode !== "foreach") {
      fail(`${roundPath}.foreach`, 'requires mode "foreach"');
    }
    for (const [index, item] of (roundRecord.foreach as unknown[]).entries()) {
      items.push(expectId(item, `${roundPath}.foreach[${index}]`));
    }
    if (new Set(items).size !== items.length) {
      fail(`${roundPath}.foreach`, "item keys must be unique");
    }
  } else if (mode === "foreach") {
    fail(`${roundPath}.foreach`, "is required when mode is foreach");
  } else if (roundRecord.itemKey !== undefined) {
    fail(`${roundPath}.itemKey`, 'requires mode "foreach"');
  }

  const agentList = list("agents");
  if (mode === "foreach") {
    if (agentList.length !== 1) {
      fail(
        `${roundPath}.agents`,
        "must contain exactly one template in a foreach round",
      );
    }
    const templatePath = `${roundPath}.agents[0]`;
    const template = expectRecord(agentList[0], templatePath);
    assertOnlyKeys(template, STEP_PARAM_FIELDS, templatePath);
    const templateId = expectId(template.id, `${templatePath}.id`);
    const prompt = expectString(template.prompt, `${templatePath}.prompt`);
    for (const itemKey of items) {
      const id = engineId(`${templateId}@${itemKey}`, `${templatePath}.id`);
      checkLocalId(id, templatePath);
      if (input.agentIds.has(id)) {
        fail(`${templatePath}.id`, `duplicate agent id "${id}"`);
      }
      input.agentIds.add(id);
      const agent: WaveSpec["agents"][number] = {
        id,
        prompt,
        cwd: input.cwd,
      };
      copyAgentParams(template, agent, templatePath);
      agents.push(agent);
      const step: WorkflowStep = {
        key: key(id),
        id,
        kind: "agent",
        phase: phaseId,
        round: roundId,
        wave: waveId,
        order: nextOrder(),
        itemKey,
        dependencies: foreachDependencies(
          items,
          itemKey,
          phaseId,
          roundId,
          templateId,
        ),
        outputs: outputsOf(template, templatePath),
      };
      copySchemas(template, step, templatePath);
      input.onRoundStep(step);
      input.registerStep(step, {
        source: "foreach",
        declaredPhase: input.phaseIndex,
        declaredStep: 0,
        expandedFrom: withoutPathPrefix(templatePath, input.rootPath),
      });
    }
    assertNoOtherStepKinds(roundRecord, roundPath);
    return agents;
  }

  for (const [index, agentValue] of agentList.entries()) {
    const stepPath = `${roundPath}.agents[${index}]`;
    const record = expectRecord(agentValue, stepPath);
    assertOnlyKeys(record, STEP_PARAM_FIELDS, stepPath);
    const id = expectId(record.id, `${stepPath}.id`);
    checkLocalId(id, stepPath);
    if (input.agentIds.has(id)) {
      fail(`${stepPath}.id`, `duplicate agent id "${id}"`);
    }
    input.agentIds.add(id);
    const agent: WaveSpec["agents"][number] = {
      id,
      prompt: expectString(record.prompt, `${stepPath}.prompt`),
      cwd: input.cwd,
    };
    copyAgentParams(record, agent, stepPath);
    agents.push(agent);
    const step: WorkflowStep = {
      key: key(id),
      id,
      kind: "agent",
      phase: phaseId,
      round: roundId,
      wave: waveId,
      order: nextOrder(),
      // Wave barriers sequence rounds; agent steps inside one round have no
      // explicit dependency unless declared by a later script/gate/module.
      dependencies: [],
      outputs: outputsOf(record, stepPath),
    };
    copySchemas(record, step, stepPath);
    input.onRoundStep(step);
    input.registerStep(step, {
      source: "agent",
      declaredPhase: input.phaseIndex,
      declaredStep: index,
    });
  }

  for (const [index, scriptValue] of list("scripts").entries()) {
    const stepPath = `${roundPath}.scripts[${index}]`;
    const record = expectRecord(scriptValue, stepPath);
    assertOnlyKeys(record, SCRIPT_STEP_FIELDS, stepPath);
    const id = expectId(record.id, `${stepPath}.id`);
    checkLocalId(id, stepPath);
    const step: WorkflowStep = {
      key: key(id),
      id,
      kind: "script",
      phase: phaseId,
      round: roundId,
      wave: waveId,
      order: nextOrder(),
      handler: expectId(record.handler, `${stepPath}.handler`),
      dependencies: dependencyList(
        record.dependsOn,
        `${stepPath}.dependsOn`,
        phaseId,
        roundId,
      ),
      outputs: outputsOf(record, stepPath),
    };
    const handlerVersion = expectOptionalString(
      record.handlerVersion,
      `${stepPath}.handlerVersion`,
    );
    if (handlerVersion !== undefined) {
      step.handlerVersion = handlerVersion;
    }
    copySchemas(record, step, stepPath);
    input.onRoundStep(step);
    input.registerStep(step, {
      source: "script",
      declaredPhase: input.phaseIndex,
      declaredStep: index,
    });
  }

  for (const [index, gateValue] of list("gates").entries()) {
    const stepPath = `${roundPath}.gates[${index}]`;
    const record = expectRecord(gateValue, stepPath);
    assertOnlyKeys(record, GATE_STEP_FIELDS, stepPath);
    const id = expectId(record.id, `${stepPath}.id`);
    checkLocalId(id, stepPath);
    const step: WorkflowStep = {
      key: key(id),
      id,
      kind: "gate",
      phase: phaseId,
      round: roundId,
      wave: waveId,
      order: nextOrder(),
      handler: expectId(record.gate, `${stepPath}.gate`),
      dependencies: dependencyList(
        record.dependsOn,
        `${stepPath}.dependsOn`,
        phaseId,
        roundId,
      ),
      outputs: outputsOf(record, stepPath),
    };
    input.onRoundStep(step);
    input.registerStep(step, {
      source: "gate",
      declaredPhase: input.phaseIndex,
      declaredStep: index,
    });
  }

  for (const [index, moduleValue] of list("modules").entries()) {
    const stepPath = `${roundPath}.modules[${index}]`;
    const record = expectRecord(moduleValue, stepPath);
    assertOnlyKeys(record, MODULE_STEP_FIELDS, stepPath);
    const id = expectId(record.id, `${stepPath}.id`);
    checkLocalId(id, stepPath);
    const step: WorkflowStep = {
      key: key(id),
      id,
      kind: "module",
      phase: phaseId,
      round: roundId,
      wave: waveId,
      order: nextOrder(),
      handler: expectId(record.operation, `${stepPath}.operation`),
      dependencies: dependencyList(
        record.dependsOn,
        `${stepPath}.dependsOn`,
        phaseId,
        roundId,
      ),
      outputs: [],
    };
    input.onRoundStep(step);
    input.registerStep(step, {
      source: "module",
      declaredPhase: input.phaseIndex,
      declaredStep: index,
    });
  }

  return agents;
}

function assertNoOtherStepKinds(
  roundRecord: Record<string, unknown>,
  roundPath: string,
): void {
  for (const field of ["scripts", "gates", "modules"] as const) {
    const value = roundRecord[field];
    if (Array.isArray(value) && value.length > 0) {
      fail(`${roundPath}.${field}`, "is not supported inside a foreach round");
    }
  }
}

function copyAgentParams(
  source: Record<string, unknown>,
  target: WaveSpec["agents"][number],
  path: string,
): void {
  const profile = expectOptionalString(source.profile, `${path}.profile`);
  if (profile !== undefined) target.profile = profile;
  const model = expectOptionalString(source.model, `${path}.model`);
  if (model !== undefined) target.model = model;
  if (source.settings !== undefined) {
    target.settings = cloneJson<Record<string, unknown>>(
      expectRecord(source.settings, `${path}.settings`),
      `${path}.settings`,
    );
  }
}

function copySchemas(
  source: Record<string, unknown>,
  step: WorkflowStep,
  path: string,
): void {
  for (const field of ["inputSchema", "outputSchema"] as const) {
    if (source[field] !== undefined) {
      const schema = expectRecord(source[field], `${path}.${field}`);
      assertJsonValue(schema, `${path}.${field}`);
      step[field] = cloneJson<Record<string, unknown>>(
        schema,
        `${path}.${field}`,
      );
    }
  }
}

function outputsOf(source: Record<string, unknown>, path: string): string[] {
  if (source.outputs === undefined) {
    return [];
  }
  if (!Array.isArray(source.outputs)) {
    fail(`${path}.outputs`, "must be an array of artifact ids");
  }
  return source.outputs.map((value, index) =>
    expectId(value, `${path}.outputs[${index}]`),
  );
}

function dependencyList(
  value: unknown,
  path: string,
  phaseId: string,
  roundId: string,
): WorkflowStepDependency[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    fail(path, "must be an array of step ids");
  }
  return value.map((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (typeof entry === "string") {
      return { step: qualifyStepRef(entry, entryPath, phaseId, roundId) };
    }
    const record = expectRecord(entry, entryPath);
    assertOnlyKeys(record, ["step", "on"], entryPath);
    const dependency: WorkflowStepDependency = {
      step: qualifyStepRef(
        expectString(record.step, `${entryPath}.step`),
        `${entryPath}.step`,
        phaseId,
        roundId,
      ),
    };
    if (record.on !== undefined) {
      if (
        record.on !== "succeeded" &&
        record.on !== "failed" &&
        record.on !== "completed"
      ) {
        fail(`${entryPath}.on`, 'must be "succeeded", "failed" or "completed"');
      }
      dependency.on = record.on;
    }
    return dependency;
  });
}

/**
 * Accepts a local step id (`build`), a round-qualified reference
 * (`phase/round/step`) or a fully qualified step key and returns the step key.
 */
function qualifyStepRef(
  value: string,
  path: string,
  phaseId: string,
  roundId: string,
): string {
  const parts = value.split("/");
  if (parts.length === 1) {
    return `${phaseId}/${roundId}/${value}`;
  }
  if (parts.length === 3) {
    return value;
  }
  return fail(path, `must be "step" or "phase/round/step" (got "${value}")`);
}

function foreachDependencies(
  items: string[],
  itemKey: string,
  phaseId: string,
  roundId: string,
  templateId: string,
): WorkflowStepDependency[] {
  const index = items.indexOf(itemKey);
  if (index <= 0) {
    return [];
  }
  return [{ step: `${phaseId}/${roundId}/${templateId}@${items[index - 1]}` }];
}

function validateDependencies(steps: WorkflowStep[], path: string): void {
  const keys = new Set(steps.map((step) => step.key));
  for (const step of steps) {
    for (const dependency of step.dependencies) {
      if (!keys.has(dependency.step)) {
        fail(
          `${path}.steps`,
          `step ${step.key} depends on unknown step ${dependency.step}`,
        );
      }
      if (dependency.step === step.key) {
        fail(`${path}.steps`, `step ${step.key} depends on itself`);
      }
    }
  }
}

function attachReverseDependencies(
  provenance: WorkflowStepProvenance[],
  steps: WorkflowStep[],
): void {
  const byStep = new Map(provenance.map((entry) => [entry.step, entry]));
  for (const step of steps) {
    for (const dependency of step.dependencies) {
      byStep.get(dependency.step)?.reverseDependencies.push(step.key);
    }
  }
}

/**
 * Canonical JSON: sorted object keys, stable array order, no whitespace.
 * Suitable for digests and equality checks across processes.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        result[key] = canonicalize(record[key]);
      }
    }
    return result;
  }
  return value;
}

/**
 * SHA-256 over canonical JSON. A top-level `digest` field is omitted so a
 * published document that carries its own digest hashes back to that digest.
 */
export function sha256Digest(value: unknown): string {
  let subject = value;
  if (isRecord(value) && "digest" in value) {
    const { digest: _digest, ...rest } = value;
    subject = rest;
  }
  return createHash("sha256").update(canonicalJson(subject)).digest("hex");
}

/**
 * Expand an untrusted phase/round document into a serialized, deterministic
 * expansion. The result is JSON-serializable, maps phases to core waves and
 * carries stable step IDs, dependencies, provenance and a content digest.
 * Calling it twice with equivalent input yields the same digest.
 */
export function expandWorkflow(input: unknown): WorkflowExpansion {
  const expanded = expand(input);
  const provenance = expanded.provenance;
  attachReverseDependencies(provenance, expanded.steps);

  const document = {
    version: WORKFLOW_EXPANSION_VERSION,
    waves: expanded.waves,
    phases: expanded.phases,
    steps: expanded.steps,
    provenance,
    artifacts: expanded.artifacts,
  };
  assertJsonValue(document, "workflow expansion");

  const expansion: WorkflowExpansion = {
    ...document,
    digest: sha256Digest(document),
  };
  return expansion;
}

/**
 * Convert an expansion into the existing wave-based `RunPlan`. Only planning
 * data is carried over; provenance stays inspectable outside the engine.
 */
export function expansionToRunPlan(
  expansion: WorkflowExpansion,
  options: { profile?: string; sealed?: boolean } = {},
): RunPlan {
  const record = expectRecord(expansion, "workflow expansion");
  if (record.version !== WORKFLOW_EXPANSION_VERSION) {
    fail("workflow expansion.version", `must be ${WORKFLOW_EXPANSION_VERSION}`);
  }
  const plan: RunPlan = {
    waves: cloneJson<WaveSpec[]>(record.waves, "workflow expansion.waves"),
  };
  const byKey = new Map(expansion.steps.map((step) => [step.key, step]));
  const completed = (step: WorkflowStep): PlanHandlerStep | undefined => {
    if (step.kind !== "script" && step.kind !== "gate") return undefined;
    if (step.handler === undefined)
      fail(step.key, "must have a registered handler reference");
    return {
      id: step.id,
      waveId: step.wave,
      kind: step.kind,
      handler: step.handler,
      ...(step.handlerVersion === undefined
        ? {}
        : { handlerVersion: step.handlerVersion }),
      dependsOn: step.dependencies.map((ref) => {
        const dependency = byKey.get(ref.step);
        if (!dependency) fail(step.key, `unknown dependency ${ref.step}`);
        return {
          waveId: dependency.wave,
          id: dependency.agentId ?? dependency.id,
        };
      }),
    };
  };
  plan.scripts = expansion.steps.flatMap((step) =>
    step.kind === "script" ? [completed(step)!] : [],
  );
  plan.gates = expansion.steps.flatMap((step) =>
    step.kind === "gate" ? [completed(step)!] : [],
  );
  plan.metadata = {
    version: WORKFLOW_EXPANSION_VERSION,
    phases: expansion.phases.map((phase) => ({
      id: phase.id,
      index: phase.index,
      mode: "wave",
      waveIds: phase.rounds.map((round) => round.wave),
    })),
    rounds: expansion.phases.flatMap((phase) =>
      phase.rounds.map((round) => ({
        phaseId: phase.id,
        round: round.index,
      })),
    ),
    steps: expansion.steps
      .filter((step) => step.kind !== "module")
      .map((step) => ({
        id: step.agentId ?? step.id,
        phaseId: step.phase,
        waveId: step.wave,
        kind:
          step.kind === "script" || step.kind === "gate" ? step.kind : "agent",
      })),
    envelope: {
      id: "workflow",
      version: WORKFLOW_EXPANSION_VERSION,
      payload: {
        unsupported: expansion.steps
          .filter(
            (step) =>
              step.kind === "module" ||
              (step.kind === "agent" && step.dependencies.length > 0) ||
              step.dependencies.some(
                (ref) => ref.on !== undefined && ref.on !== "succeeded",
              ),
          )
          .map((step) => step.key),
      },
    },
  };
  if (options.profile !== undefined) plan.profile = options.profile;
  if (options.sealed !== undefined) plan.sealed = options.sealed;
  return normalizeRunPlan(plan, "workflow plan");
}
