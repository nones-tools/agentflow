import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCoreProfiles,
  findConfigPath,
  loadConfig,
  profileSummaries,
  redactEndpoint,
  resolveDefaultProfile,
  resolveSocketPath,
  resolveStateDir,
  resolveStringReference,
} from "../src/config";
import { ConfigError } from "../src/errors";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-config-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("config", () => {
  test("loads the default config file and validates profiles", async () => {
    const cwd = tempDir();
    await Bun.write(
      join(cwd, "agentflow.config.json"),
      JSON.stringify({
        defaultProfile: "local",
        profiles: {
          local: {
            adapter: "opencode",
            endpoint: {
              env: "OPENCODE_ENDPOINT",
              fallback: "http://127.0.0.1:1",
            },
            auth: { type: "header", name: "Authorization", ref: "env:TOKEN" },
            quotaGroup: "g",
            maxConcurrent: 2,
          },
        },
      }),
    );

    const found = await findConfigPath({ cwd, env: { HOME: cwd } });
    expect(found).toBe(join(cwd, "agentflow.config.json"));
    const loaded = await loadConfig({ cwd, env: { HOME: cwd } });
    expect(loaded.path).toBe(found);
    expect(resolveDefaultProfile(loaded.config, { env: { HOME: cwd } })).toBe(
      "local",
    );

    const profiles = buildCoreProfiles(loaded.config, {
      OPENCODE_ENDPOINT: "http://127.0.0.1:7777",
      TOKEN: "not-printed",
    });
    expect(profiles.local?.settings.endpoint).toBe("http://127.0.0.1:7777");
    expect(profiles.local?.settings.auth).toEqual({
      type: "header",
      name: "Authorization",
      ref: "env:TOKEN",
    });
    expect(profiles.local?.maxConcurrent).toBe(2);
  });

  test("default profile precedence is flag, env, config reference, single profile", async () => {
    const config = {
      defaultProfile: "config-default",
      profiles: {
        "config-default": { adapter: "opencode" },
        "env-default": { adapter: "opencode" },
        "flag-default": { adapter: "opencode" },
      },
    };
    expect(
      resolveDefaultProfile(config, {
        flag: "flag-default",
        env: { AGENTFLOW_PROFILE: "env-default" },
      }),
    ).toBe("flag-default");
    expect(
      resolveDefaultProfile(config, {
        env: { AGENTFLOW_PROFILE: "env-default" },
      }),
    ).toBe("env-default");
    expect(resolveDefaultProfile(config, { env: {} })).toBe("config-default");

    expect(
      resolveDefaultProfile(
        {
          defaultProfile: { env: "MISSING", fallback: "env-default" },
          profiles: config.profiles,
        },
        { env: {} },
      ),
    ).toBe("env-default");
    expect(() =>
      resolveDefaultProfile(config, { flag: "missing", env: {} }),
    ).toThrow(ConfigError);
  });

  test("resolves env references without reading anything else", () => {
    const env = { A: "one", B: "two" };
    expect(resolveStringReference("plain", env)).toBe("plain");
    expect(resolveStringReference("env:A", env)).toBe("one");
    expect(resolveStringReference("$B", env)).toBe("two");
    expect(
      resolveStringReference({ env: "MISSING", fallback: "fallback" }, env),
    ).toBe("fallback");
    expect(resolveStringReference("env:MISSING", env)).toBeUndefined();
  });

  test("derives owner-only state and short socket defaults from XDG", () => {
    const cwd = tempDir();
    const env = { HOME: cwd, XDG_STATE_HOME: join(cwd, "state-home") };
    const config = { profiles: {} };
    const stateDir = resolveStateDir(config, { cwd, env });
    expect(stateDir).toBe(join(cwd, "state-home", "agentflow"));
    expect(resolveSocketPath(config, { cwd, env })).toBe(
      join(stateDir, "agentflow.sock"),
    );
    expect(
      resolveSocketPath(config, { cwd, env, flag: "/tmp/af-test.sock" }),
    ).toBe("/tmp/af-test.sock");
  });

  test("provider summaries redact endpoint credentials and never include settings", () => {
    const config = {
      profiles: {
        local: {
          adapter: "opencode",
          endpoint: "http://user:secret@localhost:4096/path?token=hidden",
          model: "provider/model",
          settings: { auth: { ref: "env:SECRET" }, other: "value" },
        },
      },
    };
    const summaries = profileSummaries(config, "local", {});
    expect(summaries).toEqual([
      {
        id: "local",
        adapter: "opencode",
        model: "provider/model",
        endpoint: "http://localhost:4096",
        quotaGroup: null,
        maxConcurrent: null,
        initialConcurrent: null,
        startsPerSecond: null,
        default: true,
      },
    ]);
    expect(JSON.stringify(summaries)).not.toContain("secret");
    expect(JSON.stringify(summaries)).not.toContain("env:SECRET");
    expect(redactEndpoint("http://u:p@h:1/x?y=z")).toBe("http://h:1");
  });

  test("rejects malformed profiles and missing explicit config", async () => {
    const cwd = tempDir();
    await Bun.write(
      join(cwd, "bad.json"),
      JSON.stringify({ profiles: { local: { settings: {} } } }),
    );
    await expect(
      loadConfig({ cwd, env: {}, explicitPath: join(cwd, "bad.json") }),
    ).rejects.toThrow(ConfigError);
    await expect(
      loadConfig({ cwd, env: {}, explicitPath: join(cwd, "missing.json") }),
    ).rejects.toThrow(ConfigError);
  });
});
