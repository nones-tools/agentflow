/**
 * CLI-facing workflow template helpers.
 *
 * This module is the seam the central CLI router calls into for
 * `agentflow workflow list|plan|run`. It exposes pure helpers plus one explicit
 * loader:
 *
 * - discovery reads `*.json` template data from a project or global
 *   directory; it never imports modules, so no template source executes;
 * - planning validates parameters and expands phases deterministically,
 *   without starting agents or mutating shared state;
 * - the returned plan digest is what an approval step should bind to.
 *
 * The workflow implementation itself is optional. It is resolved from the
 * selected project's own installation only when a `workflow` subcommand runs,
 * so profiles, help and init keep working without that package. Every exported
 * type below is structural; the CLI has no compile-time dependency on the
 * strategy package.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ArtifactDeclaration,
  RunPlan,
  WaveSpec,
} from "@nones/agentflow-core";
import { CliError } from "./errors";

export interface WorkflowTemplateSource {
  /** Directory containing `*.json` workflow templates. */
  dir: string;
  tier: "project" | "global";
}

export interface DiscoveredWorkflowTemplate {
  name: string;
  revision: number;
  source: "project" | "global";
  /** Path relative to the source directory; safe for display. */
  file: string;
  digest: string;
  invalid?: string;
}

export interface WorkflowStepProvenance {
  step: string;
  phase: string;
  round: string;
  itemKey?: string;
  source: "agent" | "script" | "gate" | "module" | "foreach";
  declaredPhase?: number;
  declaredStep?: number;
  expandedFrom?: string;
  reverseDependencies: string[];
  [key: string]: unknown;
}

export interface WorkflowExpansion {
  version: number;
  waves: WaveSpec[];
  phases: unknown[];
  steps: {
    key: string;
    kind: string;
    handler?: string;
    [key: string]: unknown;
  }[];
  provenance: WorkflowStepProvenance[];
  artifacts: string[];
  digest: string;
  [key: string]: unknown;
}

export interface WorkflowTemplatePreview {
  name: string;
  title?: string;
  description?: string;
  revision: number;
  templateDigest: string;
  /** Digest of the expanded plan, used to scope approval. */
  planDigest: string;
  source: "project" | "global" | "inline";
  profile?: string;
  sealed: boolean;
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
  expansion: WorkflowExpansion;
  [key: string]: unknown;
}

interface WorkflowTemplateShape {
  name: string;
  revision: number;
  source: "project" | "global" | "inline";
  [key: string]: unknown;
}

export interface ParsedWorkflowTemplate {
  template: WorkflowTemplateShape;
  /** SHA-256 over the normalized template, including its source. */
  digest: string;
}

/**
 * The subset of the optional workflow strategy package the CLI uses. The
 * otherwise untyped values are validated at this boundary before they reach the
 * preview and plan.
 */
export interface WorkflowTemplateModule {
  parseWorkflowTemplateJson(
    text: string,
    source?: "project" | "global" | "inline",
    path?: string,
  ): unknown;
  previewWorkflowTemplate(template: unknown, input?: unknown): unknown;
  expansionToRunPlan(
    expansion: unknown,
    options?: { profile?: string; sealed?: boolean },
  ): RunPlan;
}

export type WorkflowTemplateLoader = (options: {
  cwd: string;
}) => Promise<WorkflowTemplateModule>;

export interface WorkflowPlanPreview {
  /** Validated preview; deterministic for the same template and input. */
  preview: WorkflowTemplatePreview;
  /** The existing wave plan that would be submitted to the engine. */
  plan: RunPlan;
  /** Digest an approval must be scoped to. */
  planDigest: string;
  warnings: string[];
}

const WORKFLOW_PACKAGE = "@nones/agentflow-strategy-workflow";

/**
 * Resolve the workflow implementation from the selected project. This is the
 * explicit opt-in boundary for `agentflow workflow ...`; importing the CLI or
 * listing profiles never touches the strategy package.
 */
export async function loadWorkflowTemplateModule(options: {
  cwd: string;
}): Promise<WorkflowTemplateModule> {
  const resolved = resolveProjectModule(WORKFLOW_PACKAGE, options.cwd);
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(pathToFileURL(resolved).href)) as Record<
      string,
      unknown
    >;
  } catch (error) {
    throw new CliError(
      `cannot import ${WORKFLOW_PACKAGE} from ${options.cwd}: ${message(error)}`,
      {
        code: "RUNTIME",
        hint: `reinstall ${WORKFLOW_PACKAGE} or run the command from a project that depends on it`,
      },
    );
  }
  for (const name of [
    "parseWorkflowTemplateJson",
    "previewWorkflowTemplate",
    "expansionToRunPlan",
  ] as const) {
    if (typeof loaded[name] !== "function") {
      throw new CliError(`${WORKFLOW_PACKAGE} does not export ${name}`, {
        code: "RUNTIME",
        hint: `install a matching ${WORKFLOW_PACKAGE} version in ${options.cwd}`,
      });
    }
  }
  return loaded as unknown as WorkflowTemplateModule;
}

function resolveProjectModule(specifier: string, cwd: string): string {
  try {
    return Bun.resolveSync(specifier, resolve(cwd));
  } catch (error) {
    throw new CliError(
      `${specifier} is not installed in ${resolve(cwd)}: ${message(error)}`,
      {
        code: "RUNTIME",
        hint: `bun add ${specifier} in the project, then retry the command from that project`,
      },
    );
  }
}

/**
 * Discover JSON templates in the given sources. Project sources override
 * global ones by name. Invalid files are reported rather than thrown so
 * `workflow list` can show every candidate.
 */
export function discoverWorkflowTemplates(
  sources: readonly WorkflowTemplateSource[],
  module: WorkflowTemplateModule,
): DiscoveredWorkflowTemplate[] {
  return TemplateIndex.fromSources(sources, module).entries;
}

/**
 * One pass over every source directory. Later tiers (project) override global
 * templates with the same name; invalid files keep a readable error instead of
 * breaking the list.
 */
class TemplateIndex {
  readonly entries: DiscoveredWorkflowTemplate[] = [];
  private readonly parsed = new Map<string, ParsedWorkflowTemplate>();

  static fromSources(
    sources: readonly WorkflowTemplateSource[],
    module: WorkflowTemplateModule,
  ): TemplateIndex {
    const index = new TemplateIndex();
    for (const source of sources) {
      index.addSource(source, module);
    }
    return index;
  }

  get(name: string): ParsedWorkflowTemplate | undefined {
    return this.parsed.get(name);
  }

  private addSource(
    source: WorkflowTemplateSource,
    module: WorkflowTemplateModule,
  ): void {
    for (const file of listTemplateFiles(source.dir)) {
      const path = join(source.dir, file);
      let entry: ParsedWorkflowTemplate;
      try {
        entry = parsedTemplate(
          module.parseWorkflowTemplateJson(
            readTemplateText(path),
            source.tier,
            `workflow template ${path}`,
          ),
          path,
        );
      } catch (error) {
        this.entries.push({
          name: file.replace(/\.json$/i, ""),
          revision: 0,
          source: source.tier,
          file,
          digest: "",
          invalid: (error as Error).message,
        });
        continue;
      }
      const { name, revision } = entry.template;
      if (
        this.entries.some(
          (existing) =>
            existing.name === name && existing.source === source.tier,
        )
      ) {
        throw new TemplateError(
          "template_ambiguous",
          `template "${name}" is defined twice in ${source.tier} templates`,
        );
      }
      this.parsed.set(name, entry);
      this.entries.push({
        name,
        revision,
        source: source.tier,
        file,
        digest: entry.digest,
      });
    }
    this.entries.sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        left.source.localeCompare(right.source),
    );
  }
}

/**
 * Load and preview one template by name, applying project-over-global
 * resolution. Returns the plan that `workflow run` would submit and the
 * digest an approval binds to.
 */
export function planWorkflowTemplate(options: {
  sources: readonly WorkflowTemplateSource[];
  name: string;
  /** Raw `--input` JSON already parsed by the CLI, or `{}`. */
  input?: unknown;
  /** Explicitly loaded workflow implementation. */
  module: WorkflowTemplateModule;
}): WorkflowPlanPreview {
  let entry: ParsedWorkflowTemplate | undefined;
  try {
    entry = TemplateIndex.fromSources(options.sources, options.module).get(
      options.name,
    );
  } catch (error) {
    throw asCliTemplateError(error);
  }

  if (entry === undefined) {
    throw new CliError(`workflow template "${options.name}" was not found`, {
      code: "NOT_FOUND",
      hint: "run `agentflow workflow list` to see available templates",
    });
  }

  try {
    const preview = assertPreview(
      options.module.previewWorkflowTemplate(
        entry.template,
        options.input ?? {},
      ),
      options.name,
    );
    const plan = options.module.expansionToRunPlan(preview.expansion, {
      ...(preview.profile === undefined ? {} : { profile: preview.profile }),
      sealed: preview.sealed,
    });
    if (!isRecord(plan) || !Array.isArray(plan.waves)) {
      throw new Error("workflow plan must contain a waves array");
    }
    return {
      preview,
      plan: plan as RunPlan,
      planDigest: preview.planDigest,
      warnings: planWarnings(preview),
    };
  } catch (error) {
    throw asCliTemplateError(error);
  }
}

function planWarnings(preview: WorkflowTemplatePreview): string[] {
  const warnings: string[] = [];
  if (!preview.sealed) {
    warnings.push("plan is unsealed; `workflow run` will keep admission open");
  }
  const missing = preview.expansion.provenance.filter(
    (entry) =>
      entry.source === "agent" &&
      Array.isArray(entry.reverseDependencies) &&
      entry.reverseDependencies.length === 0,
  );
  if (missing.length > 0) {
    warnings.push(
      `${missing.length} agent step(s) have no downstream dependency`,
    );
  }
  return warnings;
}

function parsedTemplate(value: unknown, path: string): ParsedWorkflowTemplate {
  if (!isRecord(value) || !isRecord(value.template)) {
    throw new Error(`workflow template ${path} did not parse to a template`);
  }
  const template = value.template;
  if (typeof template.name !== "string" || template.name.length === 0) {
    throw new Error(`workflow template ${path} is missing a name`);
  }
  if (typeof template.revision !== "number") {
    throw new Error(`workflow template ${path} is missing a revision`);
  }
  if (typeof value.digest !== "string" || value.digest.length === 0) {
    throw new Error(`workflow template ${path} is missing a digest`);
  }
  return value as unknown as ParsedWorkflowTemplate;
}

function assertPreview(value: unknown, name: string): WorkflowTemplatePreview {
  if (!isRecord(value)) {
    throw new Error(`workflow template "${name}" produced no preview`);
  }
  if (
    typeof value.planDigest !== "string" ||
    typeof value.sealed !== "boolean" ||
    !isRecord(value.expansion) ||
    !Array.isArray(value.expansion.provenance)
  ) {
    throw new Error(
      `workflow template "${name}" produced an invalid preview; install a matching ${WORKFLOW_PACKAGE}`,
    );
  }
  return value as unknown as WorkflowTemplatePreview;
}

function asCliTemplateError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const code =
    isRecord(error) && typeof error.code === "string"
      ? error.code
      : "template_invalid";
  return new CliError(`${(error as Error).message}`, {
    code: code === "template_input_invalid" ? "USAGE" : "CONFIG",
    hint:
      code === "template_input_invalid"
        ? "pass typed parameters with --input '<json>' or --input @file"
        : undefined,
  });
}

class TemplateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowTemplateError";
    this.code = code;
  }
}

function listTemplateFiles(dir: string): string[] {
  try {
    if (!statSync(dir).isDirectory()) return [];
  } catch {
    return [];
  }
  return readdirSync(dir)
    .filter((file) => extname(file).toLowerCase() === ".json")
    .sort();
}

function readTemplateText(path: string): string {
  return readFileSync(path, "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
