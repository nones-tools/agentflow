import { readFileSync } from "node:fs";
import type { ArtifactDeclaration } from "@nones/agentflow-core";
import {
  assertJsonValue,
  assertOnlyKeys,
  expectId,
  expectRecord,
  expectString,
  fail,
  isRecord,
  normalizeArtifacts,
} from "./internal";
import type { WorkflowExpansion } from "./expansion";
import { expandWorkflow, sha256Digest } from "./expansion";

/**
 * Typed, reusable workflow template registry and plan preview.
 *
 * Templates are plain JSON data. The registry never imports, evaluates or
 * re-reads executable configuration, never starts agents and never touches
 * shared run state. Parameters are validated against a declared JSON Schema
 * subset before a template is expanded.
 */
export const WORKFLOW_TEMPLATE_VERSION = 1;

export interface WorkflowTemplate {
  name: string;
  title?: string;
  description?: string;
  /** Bumped by the template author whenever parameters or phases change. */
  revision: number;
  /** Declared parameter schema; `properties` are object-typed values. */
  parameters?: Record<string, unknown>;
  /** Phase/round document accepted by `expandWorkflow`. */
  phases: unknown[];
  profile?: string;
  artifacts?: ArtifactDeclaration[];
  sealed?: boolean;
  /** Where the template was discovered. */
  source: "project" | "global" | "inline";
}

export interface ParsedWorkflowTemplate {
  template: WorkflowTemplate;
  /** SHA-256 over the normalized template, including its source. */
  digest: string;
}

export interface WorkflowTemplatePreview {
  name: string;
  title?: string;
  description?: string;
  revision: number;
  templateDigest: string;
  /** Digest of the expanded plan, used to scope approval. */
  planDigest: string;
  source: WorkflowTemplate["source"];
  profile?: string;
  sealed: boolean;
  /** Validated parameters after applying schema defaults. */
  parameters: Record<string, unknown>;
  phases: {
    id: string;
    rounds: {
      id: string;
      wave: string;
      mode: string;
      steps: { key: string; kind: string; handler?: string }[];
    }[];
  }[];
  models: Record<string, string[]>;
  profiles: string[];
  artifacts: ArtifactDeclaration[];
  /** Bundled with the preview for `agentflow workflow plan` output. */
  expansion: WorkflowExpansion;
}

export class WorkflowTemplateError extends Error {
  readonly code:
    | "template_invalid"
    | "template_not_found"
    | "template_ambiguous"
    | "template_input_invalid";

  constructor(code: WorkflowTemplateError["code"], message: string) {
    super(message);
    this.name = "WorkflowTemplateError";
    this.code = code;
  }
}

const TEMPLATE_FIELDS = [
  "name",
  "title",
  "description",
  "revision",
  "parameters",
  "phases",
  "profile",
  "artifacts",
  "sealed",
] as const;

/**
 * Validate and normalize one untrusted template document. Nothing here is
 * executed: `phases` is kept as data and checked structurally.
 */
export function parseWorkflowTemplate(
  value: unknown,
  source: WorkflowTemplate["source"] = "inline",
  path = "workflow template",
): ParsedWorkflowTemplate {
  const record = expectRecord(value, path);
  assertOnlyKeys(record, TEMPLATE_FIELDS, path);

  const template: WorkflowTemplate = {
    name: expectId(record.name, `${path}.name`),
    revision:
      record.revision === undefined
        ? 1
        : expectRevision(record.revision, `${path}.revision`),
    phases: expectPhaseList(record.phases, `${path}.phases`),
    source,
  };

  for (const field of ["title", "description"] as const) {
    const text = record[field];
    if (text !== undefined) {
      template[field] = expectString(text, `${path}.${field}`);
    }
  }

  if (record.parameters !== undefined) {
    const parameters = expectRecord(record.parameters, `${path}.parameters`);
    assertJsonValue(parameters, `${path}.parameters`);
    template.parameters = JSON.parse(JSON.stringify(parameters)) as Record<
      string,
      unknown
    >;
  }

  if (record.profile !== undefined) {
    template.profile = expectString(record.profile, `${path}.profile`);
  }
  if (record.artifacts !== undefined) {
    template.artifacts = normalizeArtifacts(
      record.artifacts,
      `${path}.artifacts`,
    );
  }
  if (record.sealed !== undefined) {
    if (typeof record.sealed !== "boolean") {
      fail(`${path}.sealed`, "must be a boolean");
    }
    template.sealed = record.sealed;
  }

  return { template, digest: workflowTemplateDigest(template) };
}

function expectRevision(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(path, "must be a positive integer");
  }
  return value;
}

function expectPhaseList(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    return fail(path, "must be an array of phases");
  }
  assertJsonValue(value, path);
  return JSON.parse(JSON.stringify(value)) as unknown[];
}

/** JSON Schema subset used for template parameters. */
export function validateTemplateParameters(
  schema: Record<string, unknown> | undefined,
  input: unknown,
): Record<string, unknown> {
  if (input === undefined) {
    input = {};
  }
  const record = expectRecord(input, "workflow input");
  assertJsonValue(record, "workflow input");

  const properties: Record<string, unknown> = isRecord(schema?.properties)
    ? schema.properties
    : {};
  const required = Array.isArray(schema?.required) ? schema.required : [];
  const output: Record<string, unknown> = {};

  for (const name of required) {
    if (typeof name === "string" && !(name in record)) {
      throw new WorkflowTemplateError(
        "template_input_invalid",
        `workflow input.${name}: is required`,
      );
    }
  }
  for (const [name, propertySchema] of Object.entries(properties)) {
    if (name in record) {
      output[name] = JSON.parse(JSON.stringify(record[name]));
    } else if (
      isRecord(propertySchema) &&
      propertySchema.default !== undefined
    ) {
      output[name] = JSON.parse(JSON.stringify(propertySchema.default));
    }
  }
  if (schema?.additionalProperties === false) {
    for (const name of Object.keys(record)) {
      if (!(name in properties)) {
        throw new WorkflowTemplateError(
          "template_input_invalid",
          `workflow input.${name}: is not allowed`,
        );
      }
    }
  } else {
    for (const [name, value] of Object.entries(record)) {
      if (!(name in properties)) {
        output[name] = JSON.parse(JSON.stringify(value));
      }
    }
  }

  if (schema !== undefined) {
    const errors = checkParameters(output, schema, "workflow input");
    if (errors.length > 0) {
      throw new WorkflowTemplateError(
        "template_input_invalid",
        errors.join("; "),
      );
    }
  }
  return output;
}

/**
 * A small, dependency-free structural check. It intentionally validates only
 * the keywords the registry can guarantee without evaluating user code.
 */
function checkParameters(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
): string[] {
  const errors: string[] = [];
  if (typeof schema.type === "string" || Array.isArray(schema.type)) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push(`${path}: expected ${types.join(" or ")}`);
      return errors;
    }
  }
  if (
    "const" in schema &&
    JSON.stringify(value) !== JSON.stringify(schema.const)
  ) {
    errors.push(`${path}: must equal the declared const`);
  }
  if (Array.isArray(schema.enum)) {
    if (
      !schema.enum.some(
        (entry) => JSON.stringify(entry) === JSON.stringify(value),
      )
    ) {
      errors.push(`${path}: must be one of the declared enum values`);
    }
  }
  if (typeof value === "string") {
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      errors.push(`${path}: must have at least ${schema.minLength} characters`);
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      errors.push(`${path}: must have at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(`${path}: does not match pattern ${schema.pattern}`);
        }
      } catch {
        errors.push(`${path}: schema has an invalid pattern`);
      }
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: must have at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: must have at most ${schema.maxItems} items`);
    }
    if (schema.items !== undefined && isRecord(schema.items)) {
      const items = schema.items;
      value.forEach((entry, index) => {
        errors.push(...checkParameters(entry, items, `${path}[${index}]`));
      });
    }
  }
  if (isRecord(value) && isRecord(schema.properties)) {
    const properties = schema.properties;
    for (const [name, propertySchema] of Object.entries(properties)) {
      if (isRecord(propertySchema) && name in value) {
        errors.push(
          ...checkParameters(value[name], propertySchema, `${path}.${name}`),
        );
      }
    }
  }
  return errors;
}

function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Parameter validation as seen from a plan preview: every failure, including
 * the plain `TypeError` path errors, surfaces as a `WorkflowTemplateError`.
 */
function validatePreviewParameters(
  schema: Record<string, unknown> | undefined,
  input: unknown,
): Record<string, unknown> {
  try {
    return validateTemplateParameters(schema, input);
  } catch (error) {
    if (error instanceof WorkflowTemplateError) {
      throw error;
    }
    throw new WorkflowTemplateError(
      "template_invalid",
      (error as Error).message,
    );
  }
}

/**
 * Deterministic `{{name}}` / `{{name.path}}` substitution using only validated
 * parameters. There is no expression evaluation: an unknown placeholder or a
 * non-scalar value is an error, so a template can never smuggle logic in.
 */
export function interpolateTemplateParameters(
  value: unknown,
  parameters: Record<string, unknown>,
  path = "template value",
): unknown {
  if (typeof value === "string") {
    return interpolateString(value, parameters, path);
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      interpolateTemplateParameters(entry, parameters, `${path}[${index}]`),
    );
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = interpolateTemplateParameters(
        entry,
        parameters,
        `${path}.${key}`,
      );
    }
    return output;
  }
  return value;
}

const PLACEHOLDER =
  /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;

function interpolateString(
  text: string,
  parameters: Record<string, unknown>,
  path: string,
): string {
  return text.replace(PLACEHOLDER, (_match, reference: string) => {
    const resolved = resolveReference(reference, parameters);
    if (resolved === undefined) {
      throw new WorkflowTemplateError(
        "template_invalid",
        `${path}: unknown parameter "${reference}"`,
      );
    }
    if (
      typeof resolved === "string" ||
      typeof resolved === "number" ||
      typeof resolved === "boolean"
    ) {
      return String(resolved);
    }
    throw new WorkflowTemplateError(
      "template_invalid",
      `${path}: parameter "${reference}" must be a string, number or boolean`,
    );
  });
}

function resolveReference(
  reference: string,
  parameters: Record<string, unknown>,
): unknown {
  let current: unknown = parameters;
  for (const segment of reference.split(".")) {
    if (!isRecord(current) || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/**
 * Expand one validated template with validated parameters. The returned
 * preview is deterministic for equivalent inputs and never admits work.
 */
export function previewWorkflowTemplate(
  template: WorkflowTemplate,
  input: unknown = {},
): WorkflowTemplatePreview {
  const parameters = validatePreviewParameters(template.parameters, input);

  const phases = interpolateTemplateParameters(
    template.phases,
    parameters,
    `template ${template.name}.phases`,
  );

  let expansion: WorkflowExpansion;
  try {
    expansion = expandWorkflow({
      phases,
      profile: template.profile,
      artifacts: template.artifacts,
      sealed: template.sealed,
    });
  } catch (error) {
    throw new WorkflowTemplateError(
      "template_invalid",
      `template ${template.name} produced an invalid plan: ${(error as Error).message}`,
    );
  }

  const templateDigest = workflowTemplateDigest(template);

  const models: Record<string, string[]> = {};
  const profiles = new Set<string>();
  for (const wave of expansion.waves) {
    for (const agent of wave.agents) {
      const model = agent.model ?? "(default)";
      models[model] ??= [];
      if (!models[model].includes(agent.id)) models[model].push(agent.id);
      if (agent.profile !== undefined) profiles.add(agent.profile);
    }
  }
  if (template.profile !== undefined) profiles.add(template.profile);

  return {
    name: template.name,
    ...(template.title === undefined ? {} : { title: template.title }),
    ...(template.description === undefined
      ? {}
      : { description: template.description }),
    revision: template.revision,
    templateDigest,
    planDigest: expansion.digest,
    source: template.source,
    ...(template.profile === undefined ? {} : { profile: template.profile }),
    sealed: template.sealed === true,
    parameters,
    phases: expansion.phases.map((phase) => ({
      id: phase.id,
      rounds: phase.rounds.map((round) => ({
        id: round.id,
        wave: round.wave,
        mode: round.mode,
        steps: round.steps.map((step) => ({
          key: step.key,
          kind: step.kind,
          ...(step.handler === undefined ? {} : { handler: step.handler }),
        })),
      })),
    })),
    models,
    profiles: [...profiles].sort(),
    artifacts: template.artifacts ?? [],
    expansion,
  };
}

export interface WorkflowTemplateRegistry {
  /** Replace the registry contents with parsed project and global sources. */
  add(template: ParsedWorkflowTemplate | WorkflowTemplate): void;
  /**
   * Resolve one template by name. Project templates override global ones;
   * two definitions at the same tier fail as ambiguous.
   */
  get(name: string): ParsedWorkflowTemplate;
  /** List every contained template without exposing duplicate resolution. */
  list(): ParsedWorkflowTemplate[];
}

function isParsedTemplate(
  value: ParsedWorkflowTemplate | WorkflowTemplate,
): value is ParsedWorkflowTemplate {
  return (
    isRecord(value) &&
    typeof value.digest === "string" &&
    isRecord(value.template)
  );
}

export function createWorkflowTemplateRegistry(
  templates: (ParsedWorkflowTemplate | WorkflowTemplate)[] = [],
): WorkflowTemplateRegistry {
  let entries: ParsedWorkflowTemplate[] = [];

  const add = (template: ParsedWorkflowTemplate | WorkflowTemplate): void => {
    let parsed: ParsedWorkflowTemplate;
    if (isParsedTemplate(template)) {
      parsed = template;
    } else {
      const { source, ...rest } = template;
      parsed = parseWorkflowTemplate(rest, source ?? "inline");
    }
    entries = [...entries, parsed].sort((left, right) =>
      left.template.name.localeCompare(right.template.name),
    );
  };

  for (const template of templates) {
    add(template);
  }

  return {
    add,
    get(name) {
      const matches = entries.filter((entry) => entry.template.name === name);
      if (matches.length === 0) {
        throw new WorkflowTemplateError(
          "template_not_found",
          `no workflow template named "${name}"`,
        );
      }
      const projects = matches.filter(
        (entry) => entry.template.source === "project",
      );
      if (projects.length > 1) {
        throw new WorkflowTemplateError(
          "template_ambiguous",
          `template "${name}" is defined twice as a project template`,
        );
      }
      const chosen = projects[0] ?? matches[0]!;
      return chosen;
    },
    list() {
      return entries.slice();
    },
  };
}

export function parseWorkflowTemplateJson(
  text: string,
  source: WorkflowTemplate["source"] = "inline",
  path = "workflow template",
): ParsedWorkflowTemplate {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail(path, "must be valid JSON");
  }
  return parseWorkflowTemplate(value, source, path);
}

export function workflowTemplateDigest(template: WorkflowTemplate): string {
  return sha256Digest({
    name: template.name,
    revision: template.revision,
    parameters: template.parameters,
    phases: template.phases,
    profile: template.profile,
    artifacts: template.artifacts,
    sealed: template.sealed,
    source: template.source,
  });
}

/**
 * Read a JSON template file as pure data. The file is never imported as a
 * module, so no top-level source can run during discovery or planning.
 */
export function readWorkflowTemplateFile(
  path: string,
  source: WorkflowTemplate["source"] = "project",
): ParsedWorkflowTemplate {
  try {
    return parseWorkflowTemplateJson(
      readFileSync(path, "utf8"),
      source,
      `workflow template ${path}`,
    );
  } catch (error) {
    if (error instanceof WorkflowTemplateError) {
      throw error;
    }
    throw new WorkflowTemplateError(
      "template_not_found",
      `cannot read workflow template ${path}`,
    );
  }
}
