import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, validateConfig, type AgentDefaults } from "../src/config";
import { mergeConfigLayers } from "../src/config-discovery";
import { ConfigError } from "../src/errors";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-defaults-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): Promise<number> {
  mkdirSync(join(path, ".."), { recursive: true });
  return Bun.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe("agent defaults config", () => {
  test("merges global and project defaults and presets with anchored paths", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const cwd = join(root, "project");
    const globalDir = join(home, "configs/nones/agentflow/config");
    mkdirSync(cwd, { recursive: true });
    const env = { HOME: home };

    await writeJson(join(globalDir, "agentflow.json"), {
      defaultProfile: "main",
      profiles: { main: { adapter: "fake", model: "global/model" } },
      agentDefaults: {
        model: "global-default-model",
        settings: {
          contextFiles: ["./global.md", "/abs/context.md"],
          retries: 2,
        },
      },
      subagents: {
        reviewer: {
          model: "global-review-model",
          settings: { skillDirectories: ["./global-skills"] },
        },
      },
    });
    await writeJson(join(cwd, "agentflow.json"), {
      profiles: { main: { adapter: "fake" } },
      agentDefaults: {
        settings: { skillDirectories: ["./skills"], retries: 3 },
      },
      subagents: {
        reviewer: { settings: { contextFiles: ["./review.md"] } },
        scout: { model: "scout-model" },
      },
    });

    const loaded = await loadConfig({ cwd, env });
    expect(loaded.config.agentDefaults).toEqual({
      model: "global-default-model",
      settings: {
        contextFiles: [join(globalDir, "global.md"), "/abs/context.md"],
        retries: 3,
        skillDirectories: [join(cwd, "skills")],
      },
    });
    expect(loaded.config.subagents).toEqual({
      reviewer: {
        model: "global-review-model",
        settings: {
          skillDirectories: [join(globalDir, "global-skills")],
          contextFiles: [join(cwd, "review.md")],
        },
      },
      scout: { model: "scout-model" },
    });
  });

  test("accepts agentDefaults and subagents in JSON, TS and JS formats", async () => {
    const root = tempDir();
    const expected = (fileDir: string) => ({
      model: "defaults/model",
      settings: { contextFiles: [join(fileDir, "context.md")] },
    });
    const cases = [
      {
        name: "json",
        path: join(root, "json", "agentflow.json"),
        contents: JSON.stringify({
          profiles: { main: { adapter: "fake" } },
          agentDefaults: {
            model: "defaults/model",
            settings: { contextFiles: ["./context.md"] },
          },
          subagents: { reviewer: { settings: { retries: 1 } } },
        }),
      },
      {
        name: "ts",
        path: join(root, "ts", "agentflow.ts"),
        contents:
          'export default { profiles: { main: { adapter: "fake" } }, ' +
          'agentDefaults: { model: "defaults/model", settings: { contextFiles: ["./context.md"] } }, ' +
          "subagents: { reviewer: { settings: { retries: 1 } } } };\n",
      },
      {
        name: "js",
        path: join(root, "js", "agentflow.js"),
        contents:
          'export default { profiles: { main: { adapter: "fake" } }, ' +
          'agentDefaults: { model: "defaults/model", settings: { contextFiles: ["./context.md"] } }, ' +
          "subagents: { reviewer: { settings: { retries: 1 } } } };\n",
      },
    ];
    for (const testCase of cases) {
      mkdirSync(join(testCase.path, ".."), { recursive: true });
      await Bun.write(testCase.path, testCase.contents);
      const loaded = await loadConfig({
        cwd: root,
        env: { HOME: root },
        configFlag: testCase.path,
      });
      expect(loaded.config.agentDefaults, testCase.name).toEqual(
        expected(join(testCase.path, "..")),
      );
      expect(loaded.config.subagents, testCase.name).toEqual({
        reviewer: { settings: { retries: 1 } },
      });
    }
  });

  test("rejects malformed defaults and unsafe preset names", () => {
    const base = { profiles: {} };
    const invalid: unknown[] = [
      { ...base, agentDefaults: [] },
      { ...base, agentDefaults: { settings: { skillDirectories: [1] } } },
      { ...base, agentDefaults: { unknown: true } },
      { ...base, agentDefaults: { model: "" } },
      { ...base, subagents: { "": {} } },
      { ...base, subagents: JSON.parse('{"__proto__":{"model":"x"}}') },
    ];
    for (const config of invalid) {
      expect(() => validateConfig(config)).toThrow(ConfigError);
    }
  });

  test("never re-anchors merged layers or lets a data key change prototypes", () => {
    const root = tempDir();
    const globalDir = join(root, "global");
    const projectDir = join(root, "project");
    const merged = mergeConfigLayers([
      {
        source: {
          layer: "global",
          path: join(globalDir, "agentflow.json"),
          directory: globalDir,
          origin: "agentflow-home",
          format: "json",
          loader: "json",
          trust: "deferred",
        },
        value: {
          agentDefaults: {
            settings: {
              contextFiles: ["./global.md", "/absolute/global.md"],
              base: true,
              model: { providerID: "global" },
            },
          },
        },
      },
      {
        source: {
          layer: "project",
          path: join(projectDir, "agentflow.json"),
          directory: projectDir,
          origin: "project",
          format: "json",
          loader: "json",
          trust: "deferred",
        },
        value: {
          agentDefaults: {
            settings: {
              skillDirectories: ["./skills"],
              // A path already anchored by the project layer must stay put.
              contextFiles: [join(projectDir, "context.md")],
              // Object-form models replace whole; they never mix fields.
              model: { modelID: "project" },
            },
          },
        },
      },
    ]);
    const defaults = merged.agentDefaults as AgentDefaults;
    expect(defaults.settings).toEqual({
      contextFiles: [join(projectDir, "context.md")],
      base: true,
      skillDirectories: [join(projectDir, "skills")],
      model: { modelID: "project" },
    });

    const dangerous = JSON.parse(
      '{"__proto__":{"polluted":true},"safe":true}',
    ) as Record<string, unknown>;
    const mergedDanger = mergeConfigLayers([
      { value: { agentDefaults: { settings: { base: true } } } },
      { value: { agentDefaults: { settings: dangerous } } },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((mergedDanger.agentDefaults as AgentDefaults).settings?.safe).toBe(
      true,
    );
  });
});
