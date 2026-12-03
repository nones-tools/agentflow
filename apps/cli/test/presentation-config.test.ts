import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigWithDiscovery, validateConfig } from "../src/config";
import { mergeConfigLayers } from "../src/config-discovery";
import { ConfigError } from "../src/errors";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-presentation-test-"));
  tempDirs.push(dir);
  return dir;
}

function layeredFixture() {
  const root = tempDir();
  const home = join(root, "home");
  const cwd = join(root, "project");
  const xdg = join(root, "xdg-config");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  return {
    root,
    cwd,
    env: { HOME: home, XDG_CONFIG_HOME: xdg },
  };
}

function writeJson(path: string, value: unknown): Promise<number> {
  mkdirSync(join(path, ".."), { recursive: true });
  return Bun.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe("presentation configuration", () => {
  test("merges global then project by strategy ID and replaces sections arrays", async () => {
    const fixture = layeredFixture();
    await writeJson(
      join(fixture.env.HOME!, "configs/nones/agentflow/config/agentflow.json"),
      {
        profiles: {},
        presentationConfiguration: {
          workflow: {
            title: "Global workflow",
            layout: "workflow",
            sections: [
              { id: "overview", title: "Overview", kind: "overview" },
              { id: "timeline", title: "Timeline", kind: "timeline" },
            ],
          },
          agent: { title: "Global agent" },
        },
      },
    );
    await writeJson(join(fixture.cwd, "agentflow.json"), {
      profiles: {},
      presentationConfiguration: {
        // A supplied sections array replaces the earlier one even when empty.
        workflow: { sections: [] },
        goal: {
          title: "Project goal",
          layout: "goals",
          sections: [{ id: "progress", title: "Progress", kind: "goals" }],
        },
      },
    });

    const { loaded, discovery } = await loadConfigWithDiscovery(fixture);
    expect(discovery.plan.sources.map((source) => source.origin)).toEqual([
      "agentflow-home",
      "project",
    ]);
    expect(loaded.config.presentationConfiguration).toEqual({
      workflow: {
        title: "Global workflow",
        layout: "workflow",
        sections: [],
      },
      agent: { title: "Global agent" },
      goal: {
        title: "Project goal",
        layout: "goals",
        sections: [{ id: "progress", title: "Progress", kind: "goals" }],
      },
    });
  });

  test("replaces a populated sections array without touching other strategies", () => {
    const merged = mergeConfigLayers([
      {
        value: {
          presentationConfiguration: {
            workflow: {
              title: "Before",
              sections: [{ id: "one", title: "One", kind: "overview" }],
            },
            goal: { title: "Goal" },
          },
        },
      },
      {
        value: {
          presentationConfiguration: {
            workflow: {
              sections: [{ id: "two", title: "Two", kind: "tasks" }],
            },
          },
        },
      },
    ]);
    expect(merged.presentationConfiguration).toEqual({
      workflow: {
        title: "Before",
        sections: [{ id: "two", title: "Two", kind: "tasks" }],
      },
      goal: { title: "Goal" },
    });
  });

  test("rejects unsafe IDs from an overriding configuration layer", () => {
    expect(() =>
      mergeConfigLayers([
        { value: { presentationConfiguration: { workflow: {} } } },
        { value: JSON.parse('{"presentationConfiguration":{"__proto__":{}}}') },
      ]),
    ).toThrow(ConfigError);
  });

  test("validates the map and section shape without rejecting data configs", () => {
    const valid = {
      profiles: {},
      presentationConfiguration: {
        workflow: {
          title: "Flow",
          layout: "workflow",
          sections: [
            { id: "logs", title: "Logs", kind: "diagnostics" },
            { id: "ext", title: "Extension", kind: "module", module: "ext" },
          ],
        },
      },
    };
    expect(validateConfig(valid).presentationConfiguration).toEqual(
      valid.presentationConfiguration,
    );

    const base = { profiles: {} };
    const invalid: unknown[] = [
      { ...base, presentationConfiguration: [] },
      { ...base, presentationConfiguration: { "": { title: "x" } } },
      { ...base, presentationConfiguration: { workflow: { layout: "other" } } },
      { ...base, presentationConfiguration: { workflow: { title: "" } } },
      { ...base, presentationConfiguration: { workflow: { extra: true } } },
      { ...base, presentationConfiguration: { workflow: { sections: {} } } },
      {
        ...base,
        presentationConfiguration: {
          workflow: { sections: [{ id: "x", title: "X", kind: "other" }] },
        },
      },
      {
        ...base,
        presentationConfiguration: {
          workflow: { sections: [{ id: "", title: "X", kind: "tasks" }] },
        },
      },
      {
        ...base,
        presentationConfiguration: {
          workflow: {
            sections: [{ id: "x", title: "X", kind: "module", module: 1 }],
          },
        },
      },
      {
        ...base,
        presentationConfiguration: {
          workflow: {
            sections: [{ id: "x", title: "X", kind: "module" }],
          },
        },
      },
      {
        ...base,
        presentationConfiguration: {
          workflow: {
            sections: [
              { id: "x", title: "X", kind: "agents" },
              { id: "x", title: "Y", kind: "activity" },
            ],
          },
        },
      },
      {
        ...base,
        presentationConfiguration: JSON.parse('{"__proto__":{"title":"x"}}'),
      },
    ];
    for (const config of invalid) {
      expect(() => validateConfig(config)).toThrow(ConfigError);
    }
  });
});
