import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli";
import type { Writer } from "../src/types";

interface Collector extends Writer {
  text: string;
}

const tempDirs: string[] = [];
const MAIN = resolve(import.meta.dir, "../src/main.ts");
const BEGIN = "<!-- agentflow:init:begin -->";
const END = "<!-- agentflow:init:end -->";

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-init-test-"));
  tempDirs.push(dir);
  return dir;
}

function collector(): Collector {
  return {
    text: "",
    write(chunk: string | Uint8Array) {
      this.text +=
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    },
  };
}

async function invoke(
  cwd: string,
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = collector();
  const stderr = collector();
  const code = await runCli({ argv, cwd, env: { HOME: cwd }, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

async function init(
  cwd: string,
  ...args: string[]
): Promise<{ code: number; result: Record<string, any>; stderr: string }> {
  const run = await invoke(cwd, ["init", ...args]);
  const result = run.stdout.trim() === "" ? {} : JSON.parse(run.stdout);
  return { code: run.code, result, stderr: run.stderr };
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

const REPO_ROOT = resolve(import.meta.dir, "../../..");

/**
 * Link the workspace packages the generated config and script import, the way
 * a project that ran `bun add -D` would resolve them. The generated files stay
 * exactly what a user receives; only module resolution is supplied here.
 */
function linkStarterPackages(project: string): void {
  const scope = join(project, "node_modules", "@nones");
  mkdirSync(scope, { recursive: true });
  const packages: Record<string, string> = {
    agentflow: "apps/cli",
    "agentflow-core": "apps/core",
    "agentflow-opencode": "providers/opencode",
    "agentflow-strategy-workflow": "strategy/workflow",
  };
  for (const [name, directory] of Object.entries(packages)) {
    symlinkSync(join(REPO_ROOT, directory), join(scope, name), "dir");
  }
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function statusOf(result: Record<string, any>, role: string): string {
  const file = (result.files as Array<{ role: string; status: string }>).find(
    (entry) => entry.role === role,
  );
  return file?.status ?? "missing";
}

describe("agentflow init", () => {
  test("defaults to TypeScript and writes a standalone starter project", async () => {
    const cwd = tempDir();
    const { code, result } = await init(cwd);
    expect(code).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.format).toBe("ts");
    expect(result.config).toMatchObject({
      path: join(cwd, "agentflow.ts"),
      format: "ts",
      status: "created",
    });
    expect(statusOf(result, "config")).toBe("created");
    expect(statusOf(result, "workflow")).toBe("created");
    expect(statusOf(result, "agent-guide")).toBe("created");
    expect(statusOf(result, "agents-link")).toBe("created");

    const config = read(join(cwd, "agentflow.ts"));
    expect(config).toContain("agentDefaults");
    expect(config).toContain("subagents");
    expect(config).toContain("reviewer");
    expect(config).toContain('defaultProfile: "local"');
    expect(config).toContain("providers: [createOpenCodeAdapter()]");
    expect(config).toContain("strategies: [workflowStrategy]");
    expect(config).toContain(
      'import { createOpenCodeAdapter } from "@nones/agentflow-opencode";',
    );
    expect(config).toContain(
      'import { workflowStrategy } from "@nones/agentflow-strategy-workflow";',
    );
    expect(config).toContain("bun add -D @nones/agentflow");
    expect(config).not.toContain("goalStrategy");
    expect(config).not.toContain("createBeadsModule");
    linkStarterPackages(cwd);
    const loaded = await import(join(cwd, "agentflow.ts"));
    expect(Object.keys(loaded.default).sort()).toEqual([
      "agentDefaults",
      "defaultProfile",
      "profiles",
      "providers",
      "strategies",
      "subagents",
    ]);
    expect(loaded.default.subagents.reviewer).toBeDefined();
    expect(
      loaded.default.providers.map((entry: { id: string }) => entry.id),
    ).toEqual(["opencode"]);
    expect(
      loaded.default.strategies.map((entry: { id: string }) => entry.id),
    ).toEqual(["workflow"]);

    const workflow = read(join(cwd, "workflow.ts"));
    expect(workflow).toContain(
      'import type { FlowFacade } from "@nones/agentflow";',
    );
    expect(workflow).toContain(
      'import { workflowStrategy } from "@nones/agentflow-strategy-workflow";',
    );
    expect(workflow).toContain('preset: "reviewer"');
    expect(workflow).toContain("strategy: workflowStrategy");
    expect(workflow).not.toContain('strategy: "workflow"');
    expect(workflow).toContain('waitWave(runId, "review", {');
    expect(workflow).toContain("timeoutMs: 10 * 60_000");

    const guide = read(join(cwd, ".agentflow/AGENTS.md"));
    expect(guide).toContain("# AgentFlow project guide");
    expect(guide).toContain("workflow.ts");
    expect(guide).toContain(
      "bun add -D @nones/agentflow @nones/agentflow-opencode @nones/agentflow-strategy-workflow",
    );
    expect(guide).toContain("providers: [createOpenCodeAdapter()]");
    expect(guide).toContain("strategies: [workflowStrategy]");

    const instructions = read(join(cwd, "AGENTS.md"));
    expect(count(instructions, BEGIN)).toBe(1);
    expect(count(instructions, END)).toBe(1);
    expect(instructions).toContain("(.agentflow/AGENTS.md)");
  });

  test("writes usable JS and JSON configs with a JS starter workflow", async () => {
    const jsDir = tempDir();
    const js = await init(jsDir, "--format", "js");
    expect(js.code).toBe(0);
    expect(js.result.format).toBe("js");
    expect(read(join(jsDir, "agentflow.js"))).toContain(
      "export default defineConfig({",
    );
    expect(read(join(jsDir, "workflow.js"))).not.toContain("import type");
    expect(read(join(jsDir, "workflow.js"))).toContain('preset: "reviewer"');
    linkStarterPackages(jsDir);
    const jsConfig = await import(join(jsDir, "agentflow.js"));
    expect(Object.keys(jsConfig.default).sort()).toEqual([
      "agentDefaults",
      "defaultProfile",
      "profiles",
      "providers",
      "strategies",
      "subagents",
    ]);
    expect(jsConfig.default.subagents.reviewer).toBeDefined();

    const jsonDir = tempDir();
    const json = await init(jsonDir, "--format", "json");
    expect(json.code).toBe(0);
    expect(json.result.format).toBe("json");
    expect(json.result.config.path).toBe(join(jsonDir, "agentflow.json"));
    const parsed = JSON.parse(read(join(jsonDir, "agentflow.json")));
    expect(Object.keys(parsed).sort()).toEqual([
      "agentDefaults",
      "defaultProfile",
      "profiles",
      "subagents",
    ]);
    expect(parsed.profiles.local.adapter).toBe("opencode");
    expect(parsed.subagents.reviewer.settings.contextFiles).toEqual([
      "./.agentflow/AGENTS.md",
    ]);
    expect(read(join(jsonDir, "workflow.js"))).toContain('preset: "reviewer"');
  });

  test("--dry-run reports the plan and performs no writes", async () => {
    const cwd = tempDir();
    const { code, result } = await init(cwd, "--dry-run");
    expect(code).toBe(0);
    expect(result.dryRun).toBe(true);
    expect(result.config.status).toBe("would-create");
    expect(statusOf(result, "workflow")).toBe("would-create");
    expect(statusOf(result, "agent-guide")).toBe("would-create");
    expect(statusOf(result, "agents-link")).toBe("would-create");
    expect(listFiles(cwd)).toEqual([]);

    const again = await init(cwd, "--format", "js", "--dry-run");
    expect(again.result.format).toBe("js");
    expect(again.result.config.status).toBe("would-create");
    expect(listFiles(cwd)).toEqual([]);
  });

  test("repeated invocations preserve edited files and add one marker block", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "AGENTS.md"), "# Project rules\n\nKeep me.\n");
    expect((await init(cwd)).code).toBe(0);

    writeFileSync(join(cwd, "workflow.ts"), "// edited workflow\n");
    const beforeInstructions = read(join(cwd, "AGENTS.md"));
    expect(beforeInstructions).toContain("# Project rules");
    expect(count(beforeInstructions, BEGIN)).toBe(1);

    const second = await init(cwd, "--format", "json");
    expect(second.code).toBe(0);
    expect(second.result.config.status).toBe("preserved");
    expect(statusOf(second.result, "config")).toBe("preserved");
    expect(statusOf(second.result, "workflow")).toBe("preserved");
    expect(statusOf(second.result, "agent-guide")).toBe("preserved");
    expect(statusOf(second.result, "agents-link")).toBe("preserved");
    expect(read(join(cwd, "workflow.ts"))).toBe("// edited workflow\n");
    const afterInstructions = read(join(cwd, "AGENTS.md"));
    expect(afterInstructions).toBe(beforeInstructions);
    expect(count(afterInstructions, BEGIN)).toBe(1);
    expect(count(afterInstructions, END)).toBe(1);
  });

  test("preserves an existing project config without presets", async () => {
    const cwd = tempDir();
    const original = `${JSON.stringify(
      {
        defaultProfile: "local",
        profiles: { local: { adapter: "opencode" } },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(cwd, "agentflow.json"), original);

    const preview = await init(cwd, "--dry-run");
    expect(preview.result.config.status).toBe("preserved");
    expect(preview.result.warnings).toEqual([]);
    expect(statusOf(preview.result, "workflow")).toBe("would-create");

    const { code, result } = await init(cwd, "--format", "ts");
    expect(code).toBe(0);
    expect(result.format).toBe("json");
    expect(result.config).toMatchObject({
      path: join(cwd, "agentflow.json"),
      format: "json",
      status: "preserved",
    });
    expect(read(join(cwd, "agentflow.json"))).toBe(original);
    expect(result.warnings.join(" ")).toContain("--format ts was not written");
    const workflow = read(join(cwd, "workflow.js"));
    expect(workflow).not.toContain("preset:");
    expect(workflow).toContain('id: "reviewer"');
  });

  test("refuses ambiguous or linked configs before writing", async () => {
    const multiple = tempDir();
    writeFileSync(join(multiple, "agentflow.json"), "{}\n");
    writeFileSync(join(multiple, "agentflow.ts"), "export default {};\n");
    const ambiguous = await init(multiple);
    expect(ambiguous.code).toBe(2);
    expect(ambiguous.stderr).toContain("multiple project configs");
    expect(listFiles(multiple).sort()).toEqual(
      ["agentflow.json", "agentflow.ts"].sort(),
    );

    const linked = tempDir();
    const outside = tempDir();
    const outsideConfig = join(outside, "agentflow.ts");
    writeFileSync(outsideConfig, "export default {};\n");
    symlinkSync(outsideConfig, join(linked, "agentflow.ts"));
    const symlinked = await init(linked);
    expect(symlinked.code).toBe(2);
    expect(symlinked.stderr).toContain("symbolic link");
    expect(read(outsideConfig)).toBe("export default {};\n");
    expect(listFiles(linked)).toEqual(["agentflow.ts"]);

    const linkedDirectory = tempDir();
    const outsideDirectory = tempDir();
    symlinkSync(outsideDirectory, join(linkedDirectory, "linked-project"));
    const throughLink = await init(linkedDirectory, "linked-project");
    expect(throughLink.code).toBe(2);
    expect(throughLink.stderr).toContain("symbolic link");
    expect(listFiles(outsideDirectory)).toEqual([]);
  });

  test("creates a nested target and rejects paths outside the workspace", async () => {
    const cwd = tempDir();
    const { code, result } = await init(
      cwd,
      "nested/project",
      "--format",
      "js",
    );
    expect(code).toBe(0);
    expect(result.directory).toBe(join(cwd, "nested/project"));
    expect(read(join(cwd, "nested/project/workflow.js"))).toContain(
      "starterWorkflow",
    );

    const escape = tempDir();
    const rejected = await init(cwd, `../${escape.split("/").pop()}`);
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain("current directory or below it");
    expect(listFiles(escape)).toEqual([]);
  });

  test("bootstraps through the CLI entrypoint from an unrelated cwd", async () => {
    const cwd = tempDir();
    const child = Bun.spawn(
      [process.execPath, MAIN, "init", "--format", "json"],
      {
        cwd,
        env: { ...Bun.env, HOME: cwd },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout);
    expect(result.ok).toBe(true);
    expect(result.format).toBe("json");
    const config = JSON.parse(read(join(cwd, "agentflow.json")));
    expect(config.profiles.local.adapter).toBe("opencode");
    expect(config.providers).toBeUndefined();
    expect(config.strategies).toBeUndefined();
    expect(read(join(cwd, "workflow.js"))).toContain("starterWorkflow");
  });

  test("documents init help through the same command definitions", async () => {
    const run = await invoke(tempDir(), ["init", "--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("agentflow init [directory]");
    expect(run.stdout).toContain("--format <name>");
    expect(run.stdout).toContain("--dry-run");
  });
});

/** List files relative to a directory; used to prove dry-run wrote nothing. */
function listFiles(root: string): string[] {
  const entries: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else entries.push(relativeFrom(root, path));
    }
  };
  walk(root);
  return entries.sort();
}

function relativeFrom(root: string, path: string): string {
  return path.slice(root.length + 1);
}
