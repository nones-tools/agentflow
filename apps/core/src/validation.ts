import { AgentFlowError } from "./errors";
import { assertSerializable, isPlainObject } from "./json";
import type {
  AgentSpec,
  ArtifactDeclaration,
  ArtifactType,
  Profile,
  ProviderAdapter,
  RunPlan,
  Strategy,
  WaveSpec,
} from "./types";

const ARTIFACT_TYPES: ReadonlySet<string> = new Set(["json", "text", "file"]);

export interface ValidatedPlan {
  waves: WaveSpec[];
  artifacts: ArtifactDeclaration[];
  sealed: boolean;
  profile?: string;
}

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

  return { waves, artifacts, sealed, profile };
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
  return { id, agents };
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
    ...(strategy === undefined ? {} : { strategy }),
    ...(strategyInput === undefined ? {} : { strategyInput }),
  };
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
