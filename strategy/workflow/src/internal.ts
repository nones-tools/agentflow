import type {
  AgentSpec,
  ArtifactDeclaration,
  RunPlan,
  WaveSpec,
} from "@nones/agentflow-core";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Stable logical key: `<phase>/<round>/<step>`. This is the inspection and
 * dependency namespace and is never an engine ID.
 */
const STEP_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const PLAN_FIELDS = [
  "waves",
  "profile",
  "artifacts",
  "sealed",
  "scripts",
  "gates",
  "metadata",
] as const;
const WAVE_FIELDS = ["id", "agents"] as const;
const AGENT_FIELDS = [
  "id",
  "prompt",
  "cwd",
  "profile",
  "model",
  "preset",
  "settings",
  "strategy",
  "strategyInput",
] as const;
const ARTIFACT_FIELDS = ["id", "type", "required", "schema"] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function fail(path: string, message: string): never {
  throw new TypeError(`${path}: ${message}`);
}

export function expectRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(path, "must be a plain object");
  }
  return value;
}

export function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      fail(`${path}.${key}`, "is not a recognized field");
    }
  }
}

export function expectString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    fail(path, "must be a string");
  }
  if (value.trim().length === 0) {
    fail(path, "must not be empty");
  }
  return value;
}

export function expectOptionalString(
  value: unknown,
  path: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectString(value, path);
}

export function expectId(value: unknown, path: string): string {
  const id = expectString(value, path);
  if (!ID_PATTERN.test(id)) {
    fail(
      path,
      "must start with an alphanumeric character and contain only letters, digits, '.', '_', ':' or '-'",
    );
  }
  return id;
}

/**
 * Engine-facing ID: accepted by core `assertId`, so `/` (wave `phase/round`)
 * and `@` (foreach `item`) are allowed. Control characters and the 256-char
 * cap still apply.
 */
export function expectEngineId(value: unknown, path: string): string {
  const id = expectString(value, path);
  if (id.length > 256) {
    fail(path, "must be at most 256 characters");
  }
  if (/[\u0000-\u001f\u007f]/.test(id)) {
    fail(path, "must not contain control characters");
  }
  return id;
}

export function assertJsonValue(
  value: unknown,
  path: string,
  seen: Set<object> = new Set<object>(),
): void {
  if (value === null) {
    return;
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (!Number.isFinite(value)) {
        fail(path, "must be a finite number");
      }
      return;
    case "object": {
      if (seen.has(value)) {
        fail(path, "must not contain circular references");
      }
      if (Object.getOwnPropertySymbols(value).length > 0) {
        fail(path, "must not contain symbol keys");
      }
      seen.add(value);
      if (Array.isArray(value)) {
        value.forEach((item, index) =>
          assertJsonValue(item, `${path}[${index}]`, seen),
        );
      } else if (isRecord(value)) {
        for (const [key, item] of Object.entries(value)) {
          assertJsonValue(item, `${path}.${key}`, seen);
        }
      } else {
        fail(path, "must be JSON-serializable");
      }
      seen.delete(value);
      return;
    }
    default:
      fail(path, `must be JSON-serializable (got ${typeof value})`);
  }
}

export function cloneJson<T>(value: unknown, path: string): T {
  assertJsonValue(value, path);
  return JSON.parse(JSON.stringify(value)) as T;
}

export function normalizeAgent(value: unknown, path: string): AgentSpec {
  const record = expectRecord(value, path);
  assertOnlyKeys(record, AGENT_FIELDS, path);

  const id = expectEngineId(record.id, `${path}.id`);
  const prompt = expectString(record.prompt, `${path}.prompt`);
  const cwd = expectString(record.cwd, `${path}.cwd`);

  const spec: AgentSpec = { id, prompt, cwd };

  const profile = expectOptionalString(record.profile, `${path}.profile`);
  if (profile !== undefined) {
    spec.profile = profile;
  }

  const model = expectOptionalString(record.model, `${path}.model`);
  if (model !== undefined) {
    spec.model = model;
  }
  const preset = expectOptionalString(record.preset, `${path}.preset`);
  if (preset !== undefined) {
    spec.preset = preset;
  }

  if (record.settings !== undefined) {
    const settings = expectRecord(record.settings, `${path}.settings`);
    spec.settings = cloneJson<Record<string, unknown>>(
      settings,
      `${path}.settings`,
    );
  }

  const strategy = expectOptionalString(record.strategy, `${path}.strategy`);
  if (strategy !== undefined) {
    spec.strategy = strategy;
  }

  if (record.strategyInput !== undefined) {
    spec.strategyInput = cloneJson<unknown>(
      record.strategyInput,
      `${path}.strategyInput`,
    );
  }

  return spec;
}

export function normalizeArtifacts(
  value: unknown,
  path: string,
): ArtifactDeclaration[] {
  if (!Array.isArray(value)) {
    fail(path, "must be an array");
  }

  const ids = new Set<string>();

  return value.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    const record = expectRecord(item, itemPath);
    assertOnlyKeys(record, ARTIFACT_FIELDS, itemPath);

    const id = expectId(record.id, `${itemPath}.id`);
    if (ids.has(id)) {
      fail(`${itemPath}.id`, `duplicate artifact id "${id}"`);
    }
    ids.add(id);

    const type = record.type;
    if (type !== "json" && type !== "text" && type !== "file") {
      fail(`${itemPath}.type`, 'must be "json", "text" or "file"');
    }

    const artifact: ArtifactDeclaration = { id, type };

    if (record.required !== undefined) {
      if (typeof record.required !== "boolean") {
        fail(`${itemPath}.required`, "must be a boolean");
      }
      artifact.required = record.required;
    }

    if (record.schema !== undefined) {
      const schema = expectRecord(record.schema, `${itemPath}.schema`);
      artifact.schema = cloneJson<Record<string, unknown>>(
        schema,
        `${itemPath}.schema`,
      );
    }

    return artifact;
  });
}

/**
 * Validate and clone an untrusted RunPlan-shaped value. Wave IDs and agent IDs
 * must be unique across the whole plan because core addresses agents by ID.
 */
export function normalizeRunPlan(
  value: unknown,
  path = "workflow input",
): RunPlan {
  const record = expectRecord(value, path);
  assertOnlyKeys(record, PLAN_FIELDS, path);

  if (record.waves === undefined) {
    fail(`${path}.waves`, "is required");
  }
  if (!Array.isArray(record.waves)) {
    fail(`${path}.waves`, "must be an array");
  }

  const waveIds = new Set<string>();
  const agentIds = new Set<string>();

  const waves: WaveSpec[] = record.waves.map((waveValue, waveIndex) => {
    const wavePath = `${path}.waves[${waveIndex}]`;
    const waveRecord = expectRecord(waveValue, wavePath);
    assertOnlyKeys(waveRecord, WAVE_FIELDS, wavePath);

    const id = expectEngineId(waveRecord.id, `${wavePath}.id`);
    if (waveIds.has(id)) {
      fail(`${wavePath}.id`, `duplicate wave id "${id}"`);
    }
    waveIds.add(id);

    if (waveRecord.agents === undefined) {
      fail(`${wavePath}.agents`, "is required");
    }
    if (!Array.isArray(waveRecord.agents)) {
      fail(`${wavePath}.agents`, "must be an array");
    }
    if (waveRecord.agents.length === 0) {
      fail(`${wavePath}.agents`, "must contain at least one agent");
    }

    const agents = waveRecord.agents.map((agentValue, agentIndex) => {
      const agentPath = `${wavePath}.agents[${agentIndex}]`;
      const spec = normalizeAgent(agentValue, agentPath);
      if (agentIds.has(spec.id)) {
        fail(`${agentPath}.id`, `duplicate agent id "${spec.id}" across waves`);
      }
      agentIds.add(spec.id);
      return spec;
    });

    return { id, agents };
  });

  const plan: RunPlan = { waves };

  const profile = expectOptionalString(record.profile, `${path}.profile`);
  if (profile !== undefined) {
    plan.profile = profile;
  }

  if (record.artifacts !== undefined) {
    plan.artifacts = normalizeArtifacts(record.artifacts, `${path}.artifacts`);
  }

  if (record.sealed !== undefined) {
    if (typeof record.sealed !== "boolean") {
      fail(`${path}.sealed`, "must be a boolean");
    }
    plan.sealed = record.sealed;
  }

  for (const key of ["scripts", "gates", "metadata"] as const) {
    if (record[key] !== undefined) {
      Object.assign(plan, { [key]: cloneJson(record[key], `${path}.${key}`) });
    }
  }
  return plan;
}
