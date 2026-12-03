import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkflowTemplateRegistry,
  interpolateTemplateParameters,
  parseWorkflowTemplate,
  parseWorkflowTemplateJson,
  previewWorkflowTemplate,
  readWorkflowTemplateFile,
  validateTemplateParameters,
  WorkflowTemplateError,
} from "../src/index";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-workflow-template-test-"));
  tempDirs.push(dir);
  return dir;
}

function templateValue(extra: Record<string, unknown> = {}): any {
  return {
    name: "review",
    title: "Review",
    revision: 2,
    parameters: {
      type: "object",
      required: ["target"],
      additionalProperties: false,
      properties: {
        target: { type: "string", minLength: 1 },
        model: { type: "string", default: "default-model" },
        items: { type: "array", items: { type: "string" }, maxItems: 3 },
      },
    },
    phases: [
      {
        id: "inspect",
        cwd: "/tmp/project",
        rounds: [
          {
            id: "scan",
            agents: [{ id: "reviewer", prompt: "Review", model: "m-1" }],
            gates: [
              {
                id: "ok",
                gate: "builtin.all-succeeded",
                dependsOn: ["reviewer"],
              },
            ],
          },
        ],
      },
    ],
    artifacts: [{ id: "report", type: "json", required: true }],
    profile: "local",
    ...extra,
  };
}

describe("parseWorkflowTemplate", () => {
  test("normalizes a valid template as data with a stable source", () => {
    const template = parseWorkflowTemplate(templateValue(), "project").template;
    expect(template.name).toBe("review");
    expect(template.revision).toBe(2);
    expect(template.source).toBe("project");
    expect(template.profile).toBe("local");
  });

  test("rejects unknown fields and invalid revisions", () => {
    expect(() =>
      parseWorkflowTemplate(templateValue({ handler: "runCode" })),
    ).toThrow(/handler/);
    expect(() => parseWorkflowTemplate(templateValue({ revision: 0 }))).toThrow(
      /positive integer/,
    );
    expect(() =>
      parseWorkflowTemplate(templateValue({ phases: "nope" })),
    ).toThrow(/phases: must be an array/);
  });

  test("parses JSON text and file contents without importing modules", () => {
    const dir = tempDir();
    const file = join(dir, "review.json");
    writeFileSync(file, JSON.stringify(templateValue()));

    const fromText = parseWorkflowTemplateJson(
      JSON.stringify(templateValue()),
      "global",
    );
    expect(fromText.template.source).toBe("global");
    expect(fromText.digest).toMatch(/^[0-9a-f]{64}$/);

    const fromFile = readWorkflowTemplateFile(file);
    expect(fromFile.template.source).toBe("project");
    expect(fromFile.template.revision).toBe(2);

    expect(() => parseWorkflowTemplateJson("{")).toThrow(/valid JSON/);
    expect(() => readWorkflowTemplateFile(join(dir, "missing.json"))).toThrow(
      /cannot read workflow template/,
    );
  });
});

describe("validateTemplateParameters", () => {
  test("applies defaults and rejects unknown parameters", () => {
    const schema = templateValue().parameters;
    expect(validateTemplateParameters(schema, { target: "src" })).toEqual({
      target: "src",
      model: "default-model",
    });
    expect(() => validateTemplateParameters(schema, {})).toThrow(
      /target: is required/,
    );
    expect(() =>
      validateTemplateParameters(schema, { target: "src", extra: 1 }),
    ).toThrow(/extra: is not allowed/);
    expect(() =>
      validateTemplateParameters(schema, {
        target: "src",
        items: ["a", "b", "c", "d"],
      }),
    ).toThrow(/maxItems|at most 3 items/);
  });

  test("checks nested types and string bounds", () => {
    const schema = templateValue().parameters;
    expect(() => validateTemplateParameters(schema, { target: "" })).toThrow(
      /at least 1 characters/,
    );
    expect(() =>
      validateTemplateParameters(schema, { target: "src", items: [1] }),
    ).toThrow(/expected string/);
  });
});

describe("previewWorkflowTemplate", () => {
  test("previews phases, models, profile and a plan digest without admitting work", () => {
    const template = parseWorkflowTemplate(templateValue(), "project").template;
    const preview = previewWorkflowTemplate(template, { target: "src" });

    expect(preview).not.toHaveProperty("runId");
    expect(preview.planDigest).toBe(preview.expansion.digest);
    expect(preview.templateDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.phases).toEqual([
      {
        id: "inspect",
        rounds: [
          {
            id: "scan",
            wave: "inspect/scan",
            mode: "barrier",
            steps: [
              { key: "inspect/scan/reviewer", kind: "agent" },
              {
                key: "inspect/scan/ok",
                kind: "gate",
                handler: "builtin.all-succeeded",
              },
            ],
          },
        ],
      },
    ]);
    expect(preview.models).toEqual({ "m-1": ["reviewer"] });
    expect(preview.profiles).toEqual(["local"]);
    expect(preview.artifacts).toEqual([
      { id: "report", type: "json", required: true },
    ]);
    expect(preview.sealed).toBe(false);
  });

  test("is deterministic for equivalent parameters", () => {
    const template = parseWorkflowTemplate(templateValue(), "project").template;
    const first = previewWorkflowTemplate(template, { target: "src" });
    const second = previewWorkflowTemplate(template, { target: "src" });
    expect(second.planDigest).toBe(first.planDigest);
    expect(second.templateDigest).toBe(first.templateDigest);
  });

  test("interpolates declared parameters into the plan without eval", () => {
    const template = parseWorkflowTemplate(
      templateValue({
        phases: [
          {
            id: "inspect",
            cwd: "/tmp/project",
            rounds: [
              {
                id: "scan",
                agents: [{ id: "reviewer", prompt: "Review {{target}}" }],
              },
            ],
          },
        ],
      }),
      "project",
    ).template;

    const preview = previewWorkflowTemplate(template, { target: "src/app" });
    const agent = preview.expansion.waves[0]!.agents[0]!;
    expect(agent.prompt).toBe("Review src/app");
    expect(preview.parameters).toEqual({
      target: "src/app",
      model: "default-model",
    });
  });

  test("covers resolved arguments in the plan digest", () => {
    const template = parseWorkflowTemplate(
      templateValue({
        phases: [
          {
            id: "inspect",
            cwd: "/tmp/project",
            rounds: [
              {
                id: "scan",
                agents: [{ id: "reviewer", prompt: "Review {{target}}" }],
              },
            ],
          },
        ],
      }),
      "project",
    ).template;

    const first = previewWorkflowTemplate(template, { target: "a" });
    const second = previewWorkflowTemplate(template, { target: "b" });
    const same = previewWorkflowTemplate(template, { target: "a" });
    expect(second.planDigest).not.toBe(first.planDigest);
    expect(same.planDigest).toBe(first.planDigest);
    expect(same.templateDigest).toBe(first.templateDigest);
  });

  test("rejects unknown or non-scalar placeholders as template errors", () => {
    const template = parseWorkflowTemplate(
      templateValue({
        phases: [
          {
            id: "inspect",
            cwd: "/tmp/project",
            rounds: [
              {
                id: "scan",
                agents: [{ id: "reviewer", prompt: "Review {{missing}}" }],
              },
            ],
          },
        ],
      }),
      "project",
    ).template;
    expect(() => previewWorkflowTemplate(template, { target: "a" })).toThrow(
      WorkflowTemplateError,
    );

    expect(() =>
      interpolateTemplateParameters(
        { prompt: "x {{items}}" },
        { items: ["a"] },
      ),
    ).toThrow(/must be a string, number or boolean/);
  });

  test("previews a non-agent-only round with trusted steps", () => {
    const template = parseWorkflowTemplate(
      templateValue({
        phases: [
          {
            id: "inspect",
            cwd: "/tmp/project",
            rounds: [
              {
                id: "checks",
                scripts: [{ id: "collect", handler: "builtin.collect" }],
                gates: [{ id: "ok", gate: "builtin.ok" }],
              },
            ],
          },
        ],
      }),
      "project",
    ).template;

    const preview = previewWorkflowTemplate(template, { target: "src" });
    expect(preview.expansion.waves).toEqual([
      { id: "inspect/checks", agents: [] },
    ]);
    expect(preview.phases[0]!.rounds[0]!.steps).toEqual([
      {
        key: "inspect/checks/collect",
        kind: "script",
        handler: "builtin.collect",
      },
      { key: "inspect/checks/ok", kind: "gate", handler: "builtin.ok" },
    ]);
    expect(preview.models).toEqual({});
  });

  test("wraps an invalid phase document as a template error", () => {
    const template = parseWorkflowTemplate(
      templateValue({
        phases: [
          {
            id: "inspect",
            cwd: "/tmp/project",
            rounds: [
              {
                id: "scan",
                scripts: [{ id: "s", handler: "h", dependsOn: ["nope"] }],
              },
            ],
          },
        ],
      }),
    );
    expect(() => previewWorkflowTemplate(template)).toThrow(
      WorkflowTemplateError,
    );
    try {
      previewWorkflowTemplate(template);
    } catch (error) {
      expect((error as WorkflowTemplateError).code).toBe("template_invalid");
    }
  });
});

describe("createWorkflowTemplateRegistry", () => {
  test("lets project templates override global names", () => {
    const registry = createWorkflowTemplateRegistry([
      parseWorkflowTemplate(templateValue({ revision: 1 }), "global"),
      parseWorkflowTemplate(templateValue({ revision: 3 }), "project"),
    ]);
    expect(registry.get("review").template.revision).toBe(3);
    expect(registry.get("review").template.source).toBe("project");
    expect(registry.list().map((entry) => entry.template.source)).toEqual([
      "global",
      "project",
    ]);
  });

  test("reports missing and ambiguous templates", () => {
    const registry = createWorkflowTemplateRegistry([
      parseWorkflowTemplate(templateValue(), "project"),
      parseWorkflowTemplate(templateValue(), "project"),
    ]);
    expect(() => registry.get("review")).toThrow(/defined twice/);
    expect(() => registry.get("missing")).toThrow(/no workflow template named/);
    try {
      registry.get("review");
    } catch (error) {
      expect((error as WorkflowTemplateError).code).toBe("template_ambiguous");
    }
  });

  test("accepts plain template values through add", () => {
    const registry = createWorkflowTemplateRegistry();
    registry.add({ ...templateValue(), source: "inline" } as any);
    expect(registry.get("review").template.source).toBe("inline");
  });
});
