import type { AgentSpec } from "@nones/agentflow-core";
import type { GoalInput, GoalSettings, GoalVerifierConfig } from "./types";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const AGENT_FIELDS = [
  "id",
  "prompt",
  "cwd",
  "profile",
  "preset",
  "model",
  "settings",
  "strategy",
  "strategyInput",
] as const;

const GOAL_SETTINGS_FIELDS = [
  "goal",
  "maxTurns",
  "timeoutMs",
  "verifier",
] as const;
const GOAL_INPUT_FIELDS = [
  "agent",
  "goal",
  "maxTurns",
  "timeoutMs",
  "verifier",
] as const;
const VERIFIER_FIELDS = ["name", "evidence"] as const;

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

  const id = expectId(record.id, `${path}.id`);
  const prompt = expectString(record.prompt, `${path}.prompt`);
  const cwd = expectString(record.cwd, `${path}.cwd`);

  const spec: AgentSpec = { id, prompt, cwd };

  const profile = expectOptionalString(record.profile, `${path}.profile`);
  if (profile !== undefined) {
    spec.profile = profile;
  }

  const preset = expectOptionalString(record.preset, `${path}.preset`);
  if (preset !== undefined) {
    spec.preset = preset;
  }

  const model = expectOptionalString(record.model, `${path}.model`);
  if (model !== undefined) {
    spec.model = model;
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

function expectOptionalInteger(
  value: unknown,
  path: string,
  minimum: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum
  ) {
    fail(path, `must be an integer greater than or equal to ${minimum}`);
  }
  return value;
}

function normalizeVerifier(value: unknown, path: string): GoalVerifierConfig {
  if (typeof value === "string") {
    return expectString(value, path);
  }

  const record = expectRecord(value, path);
  assertOnlyKeys(record, VERIFIER_FIELDS, path);

  const name = expectString(record.name, `${path}.name`);
  const verifier: { name: string; evidence?: unknown } = { name };
  if (record.evidence !== undefined) {
    verifier.evidence = cloneJson<unknown>(record.evidence, `${path}.evidence`);
  }
  return verifier;
}

function readGoalFields(
  record: Record<string, unknown>,
  path: string,
): GoalSettings {
  const goal = expectString(record.goal, `${path}.goal`);
  const settings: GoalSettings = { goal };

  const maxTurns = expectOptionalInteger(
    record.maxTurns,
    `${path}.maxTurns`,
    1,
  );
  if (maxTurns !== undefined) {
    settings.maxTurns = maxTurns;
  }

  const timeoutMs = expectOptionalInteger(
    record.timeoutMs,
    `${path}.timeoutMs`,
    0,
  );
  if (timeoutMs !== undefined) {
    settings.timeoutMs = timeoutMs;
  }

  if (record.verifier !== undefined) {
    settings.verifier = normalizeVerifier(record.verifier, `${path}.verifier`);
  }

  return settings;
}

/**
 * Validate goal settings. Used both for full strategy input and for the
 * `agent.strategyInput` payload of an embedded goal agent.
 */
export function normalizeGoalSettings(
  value: unknown,
  path = "goal settings",
): GoalSettings {
  const record = expectRecord(value, path);
  assertOnlyKeys(record, GOAL_SETTINGS_FIELDS, path);
  return readGoalFields(record, path);
}

/** Validate the input of the top-level goal strategy. */
export function normalizeGoalInput(value: unknown): GoalInput {
  const path = "goal strategy input";
  const record = expectRecord(value, path);
  assertOnlyKeys(record, GOAL_INPUT_FIELDS, path);

  if (record.agent === undefined) {
    fail(`${path}.agent`, "is required");
  }

  return {
    agent: normalizeAgent(record.agent, `${path}.agent`),
    ...readGoalFields(record, path),
  };
}
