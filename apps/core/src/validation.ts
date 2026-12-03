import { AgentFlowError } from "./errors";
import { assertSerializable, isPlainObject } from "./json";
import type {
  AgentDefaults,
  AgentSpec,
  ArtifactDeclaration,
  ArtifactType,
  PlanHandler,
  PlanHandlerStep,
  PlanStepRef,
  Profile,
  ProviderAdapter,
  RunPlan,
  RunPlanMetadata,
  Strategy,
  WaveSpec,
} from "./types";

const ARTIFACT_TYPES: ReadonlySet<string> = new Set(["json", "text", "file"]);

export interface ValidatedPlan {
  waves: WaveSpec[];
  artifacts: ArtifactDeclaration[];
  sealed: boolean;
  profile?: string;
  /** Trusted non-agent steps, in declaration order. */
  scripts: PlanHandlerStep[];
  metadata?: RunPlanMetadata;
  gates: PlanHandlerStep[];
}

/** Step coordinates: `waveId` plus the step's ID inside that wave. */
const STEP_REF_KEYS: ReadonlySet<string> = new Set(["waveId", "id"]);

/**
 * A step's `id`, `handler` and `dependsOn` may also carry executable-looking
 * text from a template source. Only a safe handler name is accepted, so an
 * unregistered snippet can never reach a runtime.
 */
const HANDLER_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

function fail(path: string, message: string): never {
  throw new AgentFlowError("validation", `${path}: ${message}`);
}

function assertId(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(path, "must be a non-empty string");
  }
  if (value.length > 256) fail(path, "must be at most 256 characters");
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail(path, "must not contain control characters");
  }
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(path, "must be a string");
  return value;
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(path, "must be a boolean");
  return value;
}

function optionalSettings(
  value: unknown,
  path: string,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail(path, "must be a plain object");
  assertSerializable(value, path);
  return { ...value };
}

export function validateRunPlan(input: unknown): ValidatedPlan {
  if (!isPlainObject(input)) {
    fail("plan", "must be an object");
  }
  try {
    assertSerializable(input, "plan");
  } catch (error) {
    fail("plan", (error as Error).message);
  }

  const rawWaves = input.waves;
  if (!Array.isArray(rawWaves)) fail("plan.waves", "must be an array");

  const agentIds = new Set<string>();
  const waveIds = new Set<string>();
  const waves = rawWaves.map((rawWave, index) =>
    validateWave(rawWave, index, waveIds, agentIds),
  );

  const rawArtifacts = input.artifacts;
  if (rawArtifacts !== undefined && !Array.isArray(rawArtifacts)) {
    fail("plan.artifacts", "must be an array");
  }
  const artifactIds = new Set<string>();
  const artifacts = (rawArtifacts ?? []).map((rawArtifact, index) =>
    validateArtifact(rawArtifact, index, artifactIds),
  );

  const profile = optionalString(input.profile, "plan.profile");
  const sealed = optionalBoolean(input.sealed, "plan.sealed") ?? false;
  if (sealed && waves.some((wave) => wave.hole === true)) {
    fail("plan.sealed", "a sealed plan cannot contain a reserved hole");
  }

  const scripts = validateHandlerSteps(
    input.scripts,
    "script",
    "plan.scripts",
    waves,
  );
  const gates = validateHandlerSteps(input.gates, "gate", "plan.gates", waves);

  if (input.metadata !== undefined && !isPlainObject(input.metadata)) {
    fail("plan.metadata", "must be an object");
  }
  return {
    waves,
    artifacts,
    sealed,
    profile,
    scripts,
    gates,
    ...(input.metadata === undefined
      ? {}
      : { metadata: input.metadata as unknown as RunPlanMetadata }),
  };
}

function parseStepRef(value: unknown, path: string): PlanStepRef {
  if (!isPlainObject(value)) fail(path, "must be an object");
  for (const key of Object.keys(value)) {
    if (!STEP_REF_KEYS.has(key)) {
      fail(`${path}.${key}`, "is not a supported step reference field");
    }
  }
  const waveId = assertId(value.waveId, `${path}.waveId`);
  const id = assertId(value.id, `${path}.id`);
  return { waveId, id };
}

function validateHandlerSteps(
  input: unknown,
  kind: "script" | "gate",
  path: string,
  waves: WaveSpec[],
): PlanHandlerStep[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) fail(path, "must be an array");
  const waveIds = new Set(waves.map((wave) => wave.id));
  const seen = new Set<string>();
  return input.map((raw, index) => {
    const stepPath = `${path}[${index}]`;
    if (!isPlainObject(raw)) fail(stepPath, "must be an object");
    const stepId = assertId(raw.id, `${stepPath}.id`);
    if (seen.has(stepId)) {
      fail(`${stepPath}.id`, `duplicate ${kind} step id ${stepId}`);
    }
    seen.add(stepId);
    for (const key of Object.keys(raw)) {
      if (
        key !== "id" &&
        key !== "kind" &&
        key !== "handler" &&
        key !== "handlerVersion" &&
        key !== "waveId" &&
        key !== "dependsOn" &&
        key !== "description" &&
        key !== "cwd"
      ) {
        fail(
          `${stepPath}.${key}`,
          "is not a supported step field; a plan step declares only a trusted handler",
        );
      }
    }
    if (raw.kind !== undefined && raw.kind !== kind) {
      fail(`${stepPath}.kind`, `must be ${kind}`);
    }
    const handler = assertId(raw.handler, `${stepPath}.handler`);
    if (!HANDLER_NAME_SHAPE.test(handler)) {
      fail(
        `${stepPath}.handler`,
        "must be a registered handler name, not executable text",
      );
    }
    const handlerVersion = optionalString(
      raw.handlerVersion,
      `${stepPath}.handlerVersion`,
    );
    if (handlerVersion !== undefined && handlerVersion.trim() === "") {
      fail(`${stepPath}.handlerVersion`, "must be a non-empty string");
    }
    const waveId =
      optionalString(raw.waveId, `${stepPath}.waveId`) ??
      (waves.length === 1 ? waves[0]?.id : undefined);
    if (waveId === undefined) {
      fail(`${stepPath}.waveId`, "must identify a wave in the plan");
    }
    if (!waveIds.has(waveId)) {
      fail(`${stepPath}.waveId`, `unknown wave ${waveId}`);
    }
    const cwd = optionalString(raw.cwd, `${stepPath}.cwd`);
    if (cwd !== undefined && cwd === "") {
      fail(`${stepPath}.cwd`, "must be a non-empty string");
    }
    const description = optionalString(
      raw.description,
      `${stepPath}.description`,
    );
    const dependsRaw = raw.dependsOn;
    let dependsOn: PlanStepRef[] | undefined;
    if (dependsRaw !== undefined) {
      if (!Array.isArray(dependsRaw)) {
        fail(`${stepPath}.dependsOn`, "must be an array of step references");
      }
      dependsOn = dependsRaw.map((ref, refIndex) =>
        parseStepRef(ref, `${stepPath}.dependsOn[${refIndex}]`),
      );
    }
    return {
      id: stepId,
      kind,
      handler,
      ...(handlerVersion === undefined ? {} : { handlerVersion }),
      ...(dependsOn === undefined ? {} : { dependsOn }),
      ...(description === undefined ? {} : { description }),
      waveId,
      ...(cwd === undefined ? {} : { cwd }),
    };
  });
}

function validateWave(
  input: unknown,
  index: number,
  waveIds: Set<string>,
  agentIds: Set<string>,
): WaveSpec {
  if (!isPlainObject(input)) fail(`plan.waves[${index}]`, "must be an object");
  const id = assertId(input.id, `plan.waves[${index}].id`);
  if (waveIds.has(id))
    fail(`plan.waves[${index}].id`, `duplicate wave id ${id}`);
  waveIds.add(id);

  if (!Array.isArray(input.agents)) {
    fail(`plan.waves[${index}].agents`, "must be an array");
  }
  const agents = input.agents.map((rawAgent, agentIndex) =>
    validateAgent(rawAgent, index, agentIndex, agentIds),
  );
  const hole = optionalBoolean(input.hole, `plan.waves[${index}].hole`);
  if (hole === true && agents.length > 0) {
    fail(`plan.waves[${index}].hole`, "a reserved hole cannot contain agents");
  }
  return { id, agents, ...(hole === true ? { hole: true } : {}) };
}

function validateAgent(
  input: unknown,
  waveIndex: number,
  agentIndex: number,
  agentIds: Set<string>,
): AgentSpec {
  const path = `plan.waves[${waveIndex}].agents[${agentIndex}]`;
  if (!isPlainObject(input)) fail(path, "must be an object");
  const id = assertId(input.id, `${path}.id`);
  if (agentIds.has(id)) fail(`${path}.id`, `duplicate agent id ${id}`);
  agentIds.add(id);

  if (typeof input.prompt !== "string") {
    fail(`${path}.prompt`, "must be a string");
  }
  if (typeof input.cwd !== "string" || input.cwd === "") {
    fail(`${path}.cwd`, "must be a non-empty string");
  }

  const profile = optionalString(input.profile, `${path}.profile`);
  const model = optionalString(input.model, `${path}.model`);
  const preset = optionalString(input.preset, `${path}.preset`);
  if (preset !== undefined && preset.trim() === "") {
    fail(`${path}.preset`, "must be a non-empty preset name");
  }
  const strategy = optionalString(input.strategy, `${path}.strategy`);
  const settings = optionalSettings(input.settings, `${path}.settings`);
  let strategyInput: unknown;
  if (input.strategyInput !== undefined) {
    try {
      assertSerializable(input.strategyInput, `${path}.strategyInput`);
    } catch (error) {
      fail(`${path}.strategyInput`, (error as Error).message);
    }
    strategyInput = input.strategyInput;
  }

  return {
    id,
    prompt: input.prompt,
    cwd: input.cwd,
    ...(profile === undefined ? {} : { profile }),
    ...(model === undefined ? {} : { model }),
    ...(settings === undefined ? {} : { settings }),
    ...(preset === undefined ? {} : { preset }),
    ...(strategy === undefined ? {} : { strategy }),
    ...(strategyInput === undefined ? {} : { strategyInput }),
  };
}

const DEFAULT_PATH_KEYS = ["skillDirectories", "contextFiles"] as const;

/**
 * Validate one `AgentDefaults` value. Unknown fields are rejected: this shape
 * only carries the three documented defaults, so a typo cannot silently do
 * nothing on the server.
 */
export function validateAgentDefaults(
  value: unknown,
  path: string,
): AgentDefaults | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail(path, "must be a plain object");
  for (const key of Object.keys(value)) {
    if (key !== "profile" && key !== "model" && key !== "settings") {
      fail(`${path}.${key}`, "is not a supported agent default field");
    }
  }
  const profile = optionalString(value.profile, `${path}.profile`);
  if (profile !== undefined && profile.trim() === "") {
    fail(`${path}.profile`, "must be a non-empty profile ID");
  }
  const model = optionalString(value.model, `${path}.model`);
  if (model !== undefined && model.trim() === "") {
    fail(`${path}.model`, "must be a non-empty model ID");
  }
  const settings = optionalSettings(value.settings, `${path}.settings`);
  if (settings !== undefined) {
    for (const key of DEFAULT_PATH_KEYS) {
      const paths = settings[key];
      if (
        paths !== undefined &&
        (!Array.isArray(paths) ||
          paths.some(
            (entry) => typeof entry !== "string" || entry.trim() === "",
          ))
      ) {
        fail(`${path}.settings.${key}`, "must contain paths");
      }
    }
  }
  return {
    ...(profile === undefined ? {} : { profile }),
    ...(model === undefined ? {} : { model }),
    ...(settings === undefined ? {} : { settings }),
  };
}

/** Validate a named preset map (`subagents`). */
export function validateAgentDefaultsMap(
  value: unknown,
  path: string,
): Record<string, AgentDefaults> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    fail(path, "must be an object keyed by preset name");
  }
  const result: Record<string, AgentDefaults> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (name.trim() === "") {
      fail(path, "preset names must be non-empty");
    }
    if (name === "__proto__") {
      fail(`${path}.${name}`, "is not a valid preset name");
    }
    const defaults = validateAgentDefaults(raw, `${path}.${name}`);
    if (defaults !== undefined) result[name] = defaults;
  }
  return result;
}

export interface ResolveAgentDefaultsOptions {
  agentDefaults?: AgentDefaults;
  subagents?: Record<string, AgentDefaults>;
  profiles: ReadonlyMap<string, Profile>;
  /** Profile selected for the run; the fallback when nothing names one. */
  runProfile: Profile;
}

/**
 * Resolve the effective spec for one agent without persisting anything.
 *
 * Precedence is explicit agent script fields, then the explicitly selected
 * named preset, then `agentDefaults`. The model keeps that order, then prefers
 * the configured profile model over a generic `agentDefaults` fallback. A
 * profile model is left for the provider to resolve instead of being copied
 * into the spec. An unknown preset or profile fails here, before admission.
 */
export function applyAgentDefaults(
  spec: AgentSpec,
  options: ResolveAgentDefaultsOptions,
): AgentSpec {
  const preset =
    spec.preset === undefined
      ? undefined
      : presetByName(options.subagents, spec.preset);
  if (spec.preset !== undefined && preset === undefined) {
    const names = Object.keys(options.subagents ?? {}).sort();
    fail(
      `agent ${spec.id}`,
      `preset "${spec.preset}" is not configured` +
        (names.length === 0
          ? "; no subagent presets are configured"
          : `; configured presets: ${names.join(", ")}`),
    );
  }

  const defaults = options.agentDefaults;
  const profileId = spec.profile ?? preset?.profile ?? defaults?.profile;
  const profile =
    profileId === undefined
      ? options.runProfile
      : options.profiles.get(profileId);
  if (profile === undefined) {
    fail(`agent ${spec.id}`, `profile "${profileId}" is not configured`);
  }

  // Model priority: explicit agent (direct, then settings) > named preset >
  // configured profile > generic agentDefaults. A profile model is not copied
  // into the spec: the provider already resolves it, and object-form
  // `settings.model` values must survive untouched.
  const specModel = modelChoice(spec);
  const presetModel = modelChoice(preset);
  const profileModel = modelChoice(profile);
  const defaultsModel = modelChoice(defaults);
  let model: string | undefined;
  let modelLayer: "spec" | "preset" | "profile" | "defaults" | "none";
  if (specModel.present) {
    modelLayer = "spec";
  } else if (presetModel.present) {
    modelLayer = "preset";
    model = presetModel.value;
  } else if (profileModel.present) {
    modelLayer = "profile";
  } else if (defaultsModel.present) {
    modelLayer = "defaults";
    model = defaultsModel.value;
  } else {
    modelLayer = "none";
  }

  // Keep each layer's `model` out of the settings merge, then attach only the
  // winning settings form. Otherwise a generic `agentDefaults.settings.model`
  // would look like an explicit agent setting and beat `profile.model` inside
  // the provider.
  const baseSettings = mergeSettings(
    withoutSettingsModel(defaults?.settings),
    withoutSettingsModel(preset?.settings),
    withoutSettingsModel(spec?.settings),
  );
  const settingsModel = settingsModelEntry(spec.settings);
  const winningSettingsModel = settingsModel.present
    ? settingsModel
    : modelLayer === "preset"
      ? settingsModelEntry(preset?.settings)
      : modelLayer === "defaults"
        ? settingsModelEntry(defaults?.settings)
        : { present: false as const };
  const settings = winningSettingsModel.present
    ? {
        ...(baseSettings ?? {}),
        model: winningSettingsModel.value,
      }
    : baseSettings;

  return {
    ...spec,
    ...(profileId === undefined ? {} : { profile: profileId }),
    ...(model === undefined ? {} : { model }),
    ...(settings === undefined ||
    (Object.keys(settings).length === 0 && spec.settings === undefined)
      ? {}
      : { settings }),
  };
}

function withoutSettingsModel(
  settings: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (settings === undefined || !Object.hasOwn(settings, "model")) {
    return settings;
  }
  const { model: _model, ...rest } = settings;
  return rest;
}

function settingsModelEntry(settings: Record<string, unknown> | undefined): {
  present: boolean;
  value?: unknown;
} {
  if (
    settings === undefined ||
    !Object.hasOwn(settings, "model") ||
    settings.model === undefined
  ) {
    return { present: false };
  }
  return { present: true, value: settings.model };
}

function presetByName(
  subagents: Record<string, AgentDefaults> | undefined,
  name: string,
): AgentDefaults | undefined {
  if (subagents === undefined || !Object.hasOwn(subagents, name)) {
    return undefined;
  }
  const value = subagents[name];
  return isPlainObject(value) ? (value as AgentDefaults) : undefined;
}

interface ModelChoice {
  /** True when this layer configures a model, even as an object reference. */
  present: boolean;
  /** The string form to copy, when this layer uses one. */
  value?: string;
}

function modelChoice(
  layer: { model?: unknown; settings?: Record<string, unknown> } | undefined,
): ModelChoice {
  if (layer === undefined) return { present: false };
  const direct = modelValue(layer.model);
  if (direct.present) return direct;
  return modelValue(layer.settings?.model);
}

function modelValue(value: unknown): ModelChoice {
  if (value === undefined || value === null || value === "") {
    return { present: false };
  }
  if (typeof value === "string") {
    return value.trim() === "" ? { present: false } : { present: true, value };
  }
  // Object-form references (for example OpenCode's providerID + model id) are
  // valid; keep them in place instead of overriding them with a fallback.
  return { present: true };
}

function mergeSettings(
  ...layers: Array<Record<string, unknown> | undefined>
): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined;
  for (const layer of layers) {
    if (layer === undefined) continue;
    merged =
      merged === undefined ? { ...layer } : mergePlainObjects(merged, layer);
  }
  return merged;
}

function mergePlainObjects(
  base: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    // Never let a data key mutate the merged object's prototype.
    if (key === "__proto__") continue;
    const current = result[key];
    // A model reference is a single value. Merge it one level only so an
    // object-form model is replaced whole rather than mixed field by field.
    result[key] =
      key !== "model" && isPlainObject(current) && isPlainObject(value)
        ? mergePlainObjects(current, value)
        : value;
  }
  return result;
}

function validateArtifact(
  input: unknown,
  index: number,
  artifactIds: Set<string>,
): ArtifactDeclaration {
  const path = `plan.artifacts[${index}]`;
  if (!isPlainObject(input)) fail(path, "must be an object");
  const id = assertId(input.id, `${path}.id`);
  if (artifactIds.has(id)) fail(`${path}.id`, `duplicate artifact id ${id}`);
  artifactIds.add(id);

  if (typeof input.type !== "string" || !ARTIFACT_TYPES.has(input.type)) {
    fail(`${path}.type`, "must be json, text, or file");
  }
  const required = optionalBoolean(input.required, `${path}.required`) ?? false;
  let schema: Record<string, unknown> | undefined;
  if (input.schema !== undefined) {
    if (!isPlainObject(input.schema))
      fail(`${path}.schema`, "must be an object");
    assertSerializable(input.schema, `${path}.schema`);
    schema = { ...input.schema };
  }

  return {
    id,
    type: input.type as ArtifactType,
    required,
    ...(schema === undefined ? {} : { schema }),
  };
}

export function validateProfiles(profiles: unknown): Profile[] {
  if (!Array.isArray(profiles)) fail("profiles", "must be an array");
  const ids = new Set<string>();
  return profiles.map((input, index) => {
    const path = `profiles[${index}]`;
    if (!isPlainObject(input)) fail(path, "must be an object");
    const id = assertId(input.id, `${path}.id`);
    if (ids.has(id)) fail(`${path}.id`, `duplicate profile id ${id}`);
    ids.add(id);
    const adapter = assertId(input.adapter, `${path}.adapter`);
    const settings = optionalSettings(input.settings, `${path}.settings`) ?? {};
    const model = optionalString(input.model, `${path}.model`);
    const quotaGroup = optionalString(input.quotaGroup, `${path}.quotaGroup`);
    const maxConcurrent = optionalPositiveInt(
      input.maxConcurrent,
      `${path}.maxConcurrent`,
    );
    const initialConcurrent = optionalPositiveInt(
      input.initialConcurrent,
      `${path}.initialConcurrent`,
    );
    const startsPerSecond = optionalNonNegativeNumber(
      input.startsPerSecond,
      `${path}.startsPerSecond`,
    );
    if (
      initialConcurrent !== undefined &&
      maxConcurrent !== undefined &&
      initialConcurrent > maxConcurrent
    ) {
      fail(`${path}.initialConcurrent`, "must not exceed maxConcurrent");
    }
    return {
      id,
      adapter,
      settings,
      ...(model === undefined ? {} : { model }),
      ...(quotaGroup === undefined ? {} : { quotaGroup }),
      ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
      ...(initialConcurrent === undefined ? {} : { initialConcurrent }),
      ...(startsPerSecond === undefined ? {} : { startsPerSecond }),
    };
  });
}

function optionalPositiveInt(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(path, "must be a positive integer");
  }
  return value;
}

function optionalNonNegativeNumber(
  value: unknown,
  path: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(path, "must be a non-negative number");
  }
  return value;
}

export function validateAdapters(adapters: unknown): ProviderAdapter[] {
  if (!Array.isArray(adapters)) fail("adapters", "must be an array");
  const ids = new Set<string>();
  return adapters.map((adapter, index) => {
    const path = `adapters[${index}]`;
    if (adapter === null || typeof adapter !== "object") {
      fail(path, "must be an object");
    }
    const candidate = adapter as ProviderAdapter;
    const id = assertId(candidate.id, `${path}.id`);
    if (ids.has(id)) fail(`${path}.id`, `duplicate adapter id ${id}`);
    ids.add(id);
    for (const method of [
      "open",
      "turn",
      "send",
      "cancel",
      "doctor",
    ] as const) {
      if (typeof candidate[method] !== "function") {
        fail(`${path}.${method}`, "must be a function");
      }
    }
    if (
      candidate.reconcile !== undefined &&
      typeof candidate.reconcile !== "function"
    ) {
      fail(`${path}.reconcile`, "must be a function when present");
    }
    return candidate;
  });
}

export function validateStrategies(strategies: unknown): Strategy[] {
  if (!Array.isArray(strategies)) fail("strategies", "must be an array");
  const ids = new Set<string>();
  return strategies.map((strategy, index) => {
    const path = `strategies[${index}]`;
    if (strategy === null || typeof strategy !== "object") {
      fail(path, "must be an object");
    }
    const candidate = strategy as Strategy;
    const id = assertId(candidate.id, `${path}.id`);
    if (ids.has(id)) fail(`${path}.id`, `duplicate strategy id ${id}`);
    ids.add(id);
    if (typeof candidate.compile !== "function") {
      fail(`${path}.compile`, "must be a function");
    }
    if (
      candidate.decide !== undefined &&
      typeof candidate.decide !== "function"
    ) {
      fail(`${path}.decide`, "must be a function when present");
    }
    return candidate;
  });
}

/** `name@version` registry key used for handler lookup. */
export function handlerKey(name: string, version: string): string {
  return `${name}@${version}`;
}

/**
 * Validate the trusted handler registry. An empty or omitted registry is valid
 * and simply means the daemon executes no script or gate step; a plan that
 * references one is then rejected before admission.
 */
export function validateHandlers(handlers: unknown): PlanHandler[] {
  if (handlers === undefined) return [];
  if (!Array.isArray(handlers)) fail("handlers", "must be an array");
  const keys = new Set<string>();
  return handlers.map((handler, index) => {
    const path = `handlers[${index}]`;
    if (handler === null || typeof handler !== "object") {
      fail(path, "must be an object");
    }
    const candidate = handler as PlanHandler;
    const name = assertId(candidate.name, `${path}.name`);
    if (!HANDLER_NAME_SHAPE.test(name)) {
      fail(`${path}.name`, "must be a plain handler name");
    }
    const version = assertId(candidate.version, `${path}.version`);
    const key = handlerKey(name, version);
    if (keys.has(key)) fail(`${path}.version`, `duplicate handler ${key}`);
    keys.add(key);
    if (candidate.kind !== "script" && candidate.kind !== "gate") {
      fail(`${path}.kind`, "must be script or gate");
    }
    if (typeof candidate.run !== "function") {
      fail(`${path}.run`, "must be a function");
    }
    return candidate;
  });
}
