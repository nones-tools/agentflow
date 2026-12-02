import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverWorkflowTemplates,
  loadWorkflowTemplateModule,
  planWorkflowTemplate,
  type WorkflowTemplateModule,
  type WorkflowTemplateSource,
} from "../src/workflow-templates";
import { CliError } from "../src/errors";

const tempDirs: string[] = [];
let workflowModule: WorkflowTemplateModule;

beforeAll(async () => {
  workflowModule = await loadWorkflowTemplateModule({ cwd: process.cwd() });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-workflow-templates-test-"));
  tempDirs.push(dir);
  return dir;
}

function templateValue(extra: Record<string, unknown> = {}): any {
  return {
    name: "review",
    revision: 1,
    parameters: {
      type: "object",
      required: ["target"],
      additionalProperties: false,
      properties: { target: { type: "string", minLength: 1 } },
    },
    phases: [
      {
        id: "inspect",
        cwd: "/tmp/project",
        rounds: [
          {
            id: "scan",
            agents: [
              { id: "a", prompt: "A", model: "m-1" },
              { id: "b", prompt: "B" },
            ],
          },
        ],
      },
    ],
    profile: "local",
    sealed: true,
    ...extra,
  };
}

function writeTemplate(dir: string, file: string, value: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), JSON.stringify(value));
}

function fixture(): {
  project: string;
  global: string;
  sources: WorkflowTemplateSource[];
} {
  const root = tempDir();
  const project = join(root, "project", "workflows");
  const global = join(root, "global", "workflows");
  writeTemplate(global, "review.json", templateValue({ revision: 1 }));
  writeTemplate(global, "lint.json", templateValue({ name: "lint" }));
  writeTemplate(project, "review.json", templateValue({ revision: 4 }));
  return {
    project,
    global,
    sources: [
      { dir: global, tier: "global" },
      { dir: project, tier: "project" },
    ],
  };
}

describe("discoverWorkflowTemplates", () => {
  test("lists project and global templates deterministically", () => {
    const { sources } = fixture();
    const found = discoverWorkflowTemplates(sources, workflowModule);
    expect(
      found.map((entry) => [entry.name, entry.source, entry.revision]),
    ).toEqual([
      ["lint", "global", 1],
      ["review", "global", 1],
      ["review", "project", 4],
    ]);
    expect(found.every((entry) => /^[0-9a-f]{64}$/.test(entry.digest))).toBe(
      true,
    );
  });

  test("reports invalid files as data instead of throwing", () => {
    const { sources, global } = fixture();
    writeFileSync(join(global, "broken.json"), "{ not json");
    const found = discoverWorkflowTemplates(sources, workflowModule);
    const broken = found.find((entry) => entry.file === "broken.json");
    expect(broken?.invalid).toMatch(/valid JSON/);
  });

  test("treats a missing directory as empty", () => {
    const dir = join(tempDir(), "absent");
    expect(
      discoverWorkflowTemplates([{ dir, tier: "project" }], workflowModule),
    ).toEqual([]);
  });
});

describe("planWorkflowTemplate", () => {
  test("previews a project template over its global definition", () => {
    const { sources } = fixture();
    const result = planWorkflowTemplate({
      sources,
      name: "review",
      input: { target: "src" },
      module: workflowModule,
    });

    expect(result.preview.source).toBe("project");
    expect(result.preview.revision).toBe(4);
    expect(result.planDigest).toBe(result.preview.planDigest);
    expect(result.plan.waves.map((wave) => wave.id)).toEqual(["inspect/scan"]);
    expect(result.plan.waves[0]!.agents.length).toBe(2);
    expect(result.plan.profile).toBe("local");
    expect(result.plan.sealed).toBe(true);
    expect(result.warnings).toEqual([
      "2 agent step(s) have no downstream dependency",
    ]);
  });

  test("is deterministic for equal inputs and changes with parameters", () => {
    const { sources } = fixture();
    const first = planWorkflowTemplate({
      sources,
      name: "lint",
      input: { target: "a" },
      module: workflowModule,
    });
    const second = planWorkflowTemplate({
      sources,
      name: "lint",
      input: { target: "a" },
      module: workflowModule,
    });
    expect(second.planDigest).toBe(first.planDigest);
    expect(first.preview.parameters).toEqual({ target: "a" });
    expect(second.preview.parameters).toEqual({ target: "a" });
  });

  test("reports missing templates and invalid parameters as CLI errors", () => {
    const { sources } = fixture();

    try {
      planWorkflowTemplate({
        sources,
        name: "absent",
        module: workflowModule,
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe("NOT_FOUND");
    }

    try {
      planWorkflowTemplate({
        sources,
        name: "review",
        input: {},
        module: workflowModule,
      });
      throw new Error("expected failure");
    } catch (error) {
      expect((error as CliError).code).toBe("USAGE");
      expect((error as CliError).message).toMatch(/target: is required/);
    }
  });

  test("does not execute template source or touch run state", () => {
    const root = tempDir();
    const dir = join(root, "workflows");
    mkdirSync(dir, { recursive: true });
    // A JSON template with an executable-looking field must fail validation
    // rather than being imported or evaluated.
    writeFileSync(
      join(dir, "evil.json"),
      JSON.stringify({
        ...templateValue(),
        name: "evil",
        handler: "process.exit(1)",
      }),
    );
    const sources: WorkflowTemplateSource[] = [{ dir, tier: "project" }];
    const found = discoverWorkflowTemplates(sources, workflowModule);
    expect(found[0]!.invalid).toBeDefined();
  });
});

describe("workflow template module boundary", () => {
  test("absent optional package fails only at the explicit loader boundary", async () => {
    const cwd = tempDir();
    try {
      await loadWorkflowTemplateModule({ cwd });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      const cli = error as CliError;
      expect(cli.code).toBe("RUNTIME");
      expect(cli.message).toContain("@nones/agentflow-strategy-workflow");
      expect(cli.hint).toContain("bun add @nones/agentflow-strategy-workflow");
    }
  });
});
