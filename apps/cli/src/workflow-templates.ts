/**
 * CLI-facing workflow template helpers.
 *
 * This module is the seam the central CLI router calls into for
 * `agentflow workflow list|plan|run`. It exposes pure helpers only:
 *
 * - discovery reads `*.json` template data from a project or global
 *   directory; it never imports modules, so no template source executes;
 * - planning validates parameters and expands phases deterministically,
 *   without starting agents or mutating shared state;
 * - the returned plan digest is what an approval step should bind to.
 *
 * Actual run admission, approval persistence and RPC wiring stay with the
 * central CLI/core owners.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import type { RunPlan } from "@nones/agentflow-core";
import {
  expansionToRunPlan,
  parseWorkflowTemplateJson,
  previewWorkflowTemplate,
  WorkflowTemplateError,
  type ParsedWorkflowTemplate,
  type WorkflowTemplatePreview,
} from "@nones/agentflow-strategy-workflow";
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

export interface WorkflowPlanPreview {
  /** Validated preview; deterministic for the same template and input. */
  preview: WorkflowTemplatePreview;
  /** The existing wave plan that would be submitted to the engine. */
  plan: RunPlan;
  /** Digest an approval must be scoped to. */
  planDigest: string;
  warnings: string[];
}

/**
 * Discover JSON templates in the given sources. Project sources override
 * global ones by name. Invalid files are reported rather than thrown so
 * `workflow list` can show every candidate.
 */
export function discoverWorkflowTemplates(
  sources: readonly WorkflowTemplateSource[],
): DiscoveredWorkflowTemplate[] {
  return TemplateIndex.fromSources(sources).entries;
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
  ): TemplateIndex {
    const index = new TemplateIndex();
    for (const source of sources) {
      index.addSource(source);
    }
    return index;
  }

  get(name: string): ParsedWorkflowTemplate | undefined {
    return this.parsed.get(name);
  }

  private addSource(source: WorkflowTemplateSource): void {
    for (const file of listTemplateFiles(source.dir)) {
      const path = join(source.dir, file);
      let entry: ParsedWorkflowTemplate;
      try {
        entry = parseWorkflowTemplateJson(
          readTemplateText(path),
          source.tier,
          `workflow template ${path}`,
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
        throw new WorkflowTemplateError(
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
}): WorkflowPlanPreview {
  let entry: ParsedWorkflowTemplate | undefined;
  try {
    entry = TemplateIndex.fromSources(options.sources).get(options.name);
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
    const preview = previewWorkflowTemplate(
      entry.template,
      options.input ?? {},
    );
    const plan = expansionToRunPlan(preview.expansion, {
      ...(preview.profile === undefined ? {} : { profile: preview.profile }),
      sealed: preview.sealed,
    });
    return {
      preview,
      plan,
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
      entry.source === "agent" && entry.reverseDependencies.length === 0,
  );
  if (missing.length > 0) {
    warnings.push(
      `${missing.length} agent step(s) have no downstream dependency`,
    );
  }
  return warnings;
}

function asCliTemplateError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const code =
    error instanceof WorkflowTemplateError ? error.code : "template_invalid";
  return new CliError(`${(error as Error).message}`, {
    code: code === "template_input_invalid" ? "USAGE" : "CONFIG",
    hint:
      code === "template_input_invalid"
        ? "pass typed parameters with --input '<json>' or --input @file"
        : undefined,
  });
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
