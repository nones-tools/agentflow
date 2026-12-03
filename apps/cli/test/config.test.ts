import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCoreProfiles,
  defineConfig,
  discoverConfig,
  findConfigPath,
  loadConfig,
  loadConfigWithDiscovery,
  previewConfigPaths,
  profileSummaries,
  redactEndpoint,
  resolveDefaultProfile,
  resolveSocketPath,
  resolveStateDir,
  resolveStringReference,
  trustProjectConfig,
} from "../src/config";
import {
  checkConfigTrust,
  configTrustPath,
  discoverConfigGraph,
  formatFor,
  hashConfigGraph,
  loadTrustedConfigModule,
  mergeConfigLayers,
  persistedTrustChecks,
  resolveAgentflowHome,
  unsafeConfigPath,
  type ConfigSource,
} from "../src/config-discovery";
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
  test("defineConfig accepts a trusted-handler-only project without profiles", () => {
    const handler = {
      name: "builtin.collect",
      version: "1",
      kind: "script" as const,
      run: async () => ({ status: "succeeded" as const }),
    };
    const config = defineConfig({ handlers: [handler] });
    expect(config.profiles).toEqual({});
    expect(config.handlers).toEqual([handler]);
  });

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

  test("derives owner-only state and short socket defaults from the agentflow home", () => {
    const cwd = tempDir();
    // AGENTFLOW_TEST_UID keeps the fallback socket inside the temp root.
    const env = { HOME: cwd, AGENTFLOW_TEST_UID: "1000" };
    const config = { profiles: {} };
    const stateDir = resolveStateDir(config, { cwd, env });
    // The global agentflow home wins; XDG state is no longer a default.
    expect(stateDir).toBe(join(cwd, "configs/nones/agentflow"));
    // The socket stays inside <state>/runtime/ whenever it fits, otherwise a
    // short owner-private fallback is used so the path never exceeds the limit.
    const socket = resolveSocketPath(config, { cwd, env });
    expect(new TextEncoder().encode(socket).length).toBeLessThanOrEqual(100);
    expect(
      socket === join(stateDir, "runtime", "agentflow.sock") ||
        socket.includes("agentflow-1000-"),
    ).toBe(true);
    expect(
      resolveSocketPath(config, { cwd, env, flag: "/tmp/af-test.sock" }),
    ).toBe("/tmp/af-test.sock");

    const isolated = join(cwd, "isolated");
    expect(
      resolveStateDir(config, {
        cwd,
        env: { ...env, AGENTFLOW_HOME: isolated },
      }),
    ).toBe(isolated);
    // Explicit overrides still win, with the documented precedence.
    expect(
      resolveStateDir(config, {
        cwd,
        env: { ...env, AGENTFLOW_STATE_DIR: "./explicit-state" },
      }),
    ).toBe(join(cwd, "explicit-state"));
  });

  test("overlong state roots fall back to a short owner-private socket directory", () => {
    const cwd = tempDir();
    const deep = join(cwd, "a".repeat(60), "b".repeat(60), "c".repeat(60));
    const env = {
      HOME: cwd,
      AGENTFLOW_HOME: deep,
      AGENTFLOW_TEST_UID: "1000",
    };
    const socket = resolveSocketPath({ profiles: {} }, { cwd, env });
    expect(new TextEncoder().encode(socket).length).toBeLessThanOrEqual(100);
    expect(socket.startsWith(deep)).toBe(false);
    expect(socket.endsWith("agentflow.sock")).toBe(true);
    // Stable for the same root, so a restarted daemon finds the same socket.
    expect(resolveSocketPath({ profiles: {} }, { cwd, env })).toBe(socket);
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

interface LayeredFixture {
  root: string;
  home: string;
  cwd: string;
  env: Record<string, string | undefined>;
}

function layeredFixture(): LayeredFixture {
  const root = tempDir();
  const home = join(root, "home");
  const cwd = join(root, "project");
  const xdg = join(root, "xdg-config");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  return {
    root,
    home,
    cwd,
    // Isolated: no AGENTFLOW_HOME yet, so the legacy fallbacks stay reachable.
    env: { HOME: home, XDG_CONFIG_HOME: xdg },
  };
}

function writeJson(path: string, value: unknown): Promise<number> {
  mkdirSync(join(path, ".."), { recursive: true });
  return Bun.write(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe("config discovery precedence", () => {
  test("resolves AGENTFLOW_HOME to the default user root or the override", () => {
    expect(resolveAgentflowHome({ HOME: "/home/u" })).toBe(
      "/home/u/configs/nones/agentflow",
    );
    expect(
      resolveAgentflowHome({ HOME: "/home/u", AGENTFLOW_HOME: "/srv/af" }),
    ).toBe("/srv/af");
    // Empty override behaves like unset and never leaks the process HOME.
    expect(resolveAgentflowHome({ HOME: "/home/u", AGENTFLOW_HOME: "" })).toBe(
      "/home/u/configs/nones/agentflow",
    );
  });

  test("merges global then project with profile maps by ID and whole-entry replacement", async () => {
    const fixture = layeredFixture();
    await writeJson(
      join(fixture.home, "configs/nones/agentflow/config/agentflow.json"),
      {
        defaultProfile: "global-default",
        stateDir: "./global-state",
        profiles: {
          shared: { adapter: "global", model: "global/model" },
          "global-only": { adapter: "global", endpoint: "http://127.0.0.1:1" },
        },
      },
    );
    await writeJson(join(fixture.cwd, "agentflow.json"), {
      socket: "./run.sock",
      profiles: {
        // Same ID at a higher layer replaces the whole entry.
        shared: { adapter: "project" },
        "project-only": { adapter: "project" },
      },
    });

    const { loaded, discovery } = await loadConfigWithDiscovery(fixture);
    expect(loaded.path).toBe(join(fixture.cwd, "agentflow.json"));
    expect(loaded.config.defaultProfile).toBe("global-default");
    expect(loaded.config.profiles.shared).toEqual({ adapter: "project" });
    expect(loaded.config.profiles["global-only"].adapter).toBe("global");
    expect(loaded.config.profiles["project-only"].adapter).toBe("project");
    // Each relative path resolves against the file that supplied it.
    expect(loaded.config.stateDir).toBe(
      join(fixture.home, "configs/nones/agentflow/config/global-state"),
    );
    expect(loaded.config.socket).toBe(join(fixture.cwd, "run.sock"));
    expect(discovery.plan.sources.map((source) => source.origin)).toEqual([
      "agentflow-home",
      "project",
    ]);
  });

  test("prefers canonical project files over the legacy alias, and fails on ambiguity", async () => {
    const fixture = layeredFixture();
    await writeJson(join(fixture.cwd, "agentflow.config.json"), {
      profiles: { alias: { adapter: "alias" } },
    });
    const aliasOnly = await discoverConfig(fixture);
    expect(aliasOnly.effective?.origin).toBe("alias");
    expect(aliasOnly.warnings.some((w) => w.includes("rename it"))).toBe(true);

    await writeJson(join(fixture.cwd, "agentflow.json"), {
      profiles: { canonical: { adapter: "canonical" } },
    });
    const canonical = await discoverConfig(fixture);
    expect(canonical.effective?.path).toBe(join(fixture.cwd, "agentflow.json"));
    expect(canonical.effective?.origin).toBe("project");

    await Bun.write(join(fixture.cwd, "agentflow.js"), "export default {}\n");
    const ambiguous = discoverConfig(fixture);
    await expect(ambiguous).rejects.toThrow(ConfigError);
    await expect(ambiguous).rejects.toThrow(/multiple project configs/u);
  });

  test("explicit --config wins over AGENTFLOW_CONFIG, which replaces project discovery", async () => {
    const fixture = layeredFixture();
    await writeJson(join(fixture.cwd, "agentflow.json"), {
      profiles: { discovered: { adapter: "discovered" } },
    });
    const flag = join(fixture.root, "flag/agentflow.json");
    const fromEnv = join(fixture.root, "env/agentflow.json");
    await writeJson(flag, { profiles: { flagged: { adapter: "flag" } } });
    await writeJson(fromEnv, { profiles: { envd: { adapter: "env" } } });

    const envPlan = await discoverConfig({
      ...fixture,
      configEnv: fromEnv,
    });
    expect(envPlan.effective?.origin).toBe("explicit-env");

    const loaded = await loadConfig({
      ...fixture,
      env: { ...fixture.env, AGENTFLOW_CONFIG: fromEnv },
      configFlag: flag,
    });
    // The project layer is replaced by the flag, not merged with discovery.
    expect(loaded.path).toBe(flag);
    expect(Object.keys(loaded.config.profiles)).toEqual(["flagged"]);

    const envOnly = await loadConfig({
      ...fixture,
      env: { ...fixture.env, AGENTFLOW_CONFIG: fromEnv },
    });
    expect(envOnly.path).toBe(fromEnv);
    expect(Object.keys(envOnly.config.profiles)).toEqual(["envd"]);
  });

  test("uses the legacy XDG JSON only when no canonical global file exists", async () => {
    const fixture = layeredFixture();
    const legacy = join(
      fixture.env.XDG_CONFIG_HOME as string,
      "agentflow/config.json",
    );
    await writeJson(legacy, { profiles: { legacy: { adapter: "legacy" } } });
    const plan = await discoverConfig(fixture);
    expect(plan.precedence.global?.origin).toBe("legacy-xdg");
    expect(plan.warnings.some((w) => w.includes("legacy global config"))).toBe(
      true,
    );

    await writeJson(
      join(fixture.home, "configs/nones/agentflow/config/agentflow.json"),
      { profiles: { canonical: { adapter: "canonical" } } },
    );
    const canonical = await discoverConfig(fixture);
    expect(canonical.precedence.global?.origin).toBe("agentflow-home");
  });

  test("AGENTFLOW_HOME isolates tests from legacy global configs", async () => {
    const fixture = layeredFixture();
    await writeJson(
      join(fixture.env.XDG_CONFIG_HOME as string, "agentflow/config.json"),
      { profiles: { legacy: { adapter: "legacy" } } },
    );
    await writeJson(join(fixture.home, ".config/agentflow/config.json"), {
      profiles: { homed: { adapter: "homed" } },
    });
    const isolated = join(fixture.root, "agentflow-home");
    const plan = await discoverConfig({
      ...fixture,
      env: { ...fixture.env, AGENTFLOW_HOME: isolated },
    });
    expect(plan.sources).toEqual([]);

    await writeJson(join(isolated, "config/agentflow.json"), {
      profiles: { isolated: { adapter: "isolated" } },
    });
    const loaded = await loadConfig({
      ...fixture,
      env: { ...fixture.env, AGENTFLOW_HOME: isolated },
    });
    expect(Object.keys(loaded.config.profiles)).toEqual(["isolated"]);
  });

  test("does not search ancestor directories for a project config", async () => {
    const fixture = layeredFixture();
    const nested = join(fixture.cwd, "packages/app");
    mkdirSync(nested, { recursive: true });
    await writeJson(join(fixture.cwd, "agentflow.json"), {
      profiles: { root: { adapter: "root" } },
    });
    const plan = await discoverConfig({ ...fixture, cwd: nested });
    expect(plan.precedence.project).toBeUndefined();
    expect(plan.effective).toBeUndefined();
  });

  test("JSON is data; executable project configs are refused until trusted", async () => {
    const fixture = layeredFixture();
    const project = join(fixture.cwd, "agentflow.ts");
    await Bun.write(
      project,
      "await Bun.write(process.env.AGENTFLOW_TEST_SIDE_EFFECT!, 'ran');\n" +
        "export default { profiles: { trusted: { adapter: 'ts' } } };\n",
    );

    const untrusted = await discoverConfig(fixture);
    expect(untrusted.effective?.loader).toBe("module");
    expect(untrusted.effective?.trust).toBe("refused");
    const sideEffect = join(fixture.root, "side-effect.txt");
    await expect(
      loadConfig({
        ...fixture,
        env: { ...fixture.env, AGENTFLOW_TEST_SIDE_EFFECT: sideEffect },
      }),
    ).rejects.toThrow(/refusing to execute untrusted config/u);
    expect(await Bun.file(sideEffect).exists()).toBe(false);

    // A stale grant (different hash) is still refused.
    const sha256 = await hashConfigGraph(project);
    const stale = await discoverConfig({
      ...fixture,
      trust: [{ path: project, sha256: "0".repeat(64), trusted: true }],
    });
    expect(stale.effective?.trust).toBe("refused");

    const trusted = await discoverConfig({
      ...fixture,
      trust: [{ path: project, sha256, trusted: true }],
    });
    expect(trusted.effective?.trust).toBe("trusted");
  });

  test("explicit --config executes the selected module without a grant", async () => {
    const fixture = layeredFixture();
    const explicit = join(fixture.root, "explicit/agentflow.ts");
    mkdirSync(join(explicit, ".."), { recursive: true });
    await Bun.write(
      explicit,
      "export default { profiles: { explicit: { adapter: 'ts' } } };\n",
    );
    const loaded = await loadConfig({ ...fixture, configFlag: explicit });
    expect(loaded.path).toBe(explicit);
    expect(loaded.config.profiles.explicit.adapter).toBe("ts");
  });

  test("rejects non-object module exports and unsupported explicit formats", async () => {
    const fixture = layeredFixture();
    const listModule = join(fixture.root, "list/agentflow.js");
    mkdirSync(join(listModule, ".."), { recursive: true });
    await Bun.write(listModule, "export default [1, 2, 3];\n");
    await expect(
      loadConfig({ ...fixture, configFlag: listModule }),
    ).rejects.toThrow(/plain object/u);

    const unsupported = join(fixture.root, "cfg.yaml");
    await Bun.write(unsupported, "profiles: {}\n");
    await expect(
      loadConfig({ ...fixture, configFlag: unsupported }),
    ).rejects.toThrow(ConfigError);
  });

  test("findConfigPath and preview mode never evaluate executable configs", async () => {
    const fixture = layeredFixture();
    const sideEffect = join(fixture.root, "preview-ran.txt");
    await Bun.write(
      join(fixture.cwd, "agentflow.js"),
      "await Bun.write(process.env.AGENTFLOW_TEST_SIDE_EFFECT!, 'ran');\n" +
        "export default { profiles: {} };\n",
    );
    const env = { ...fixture.env, AGENTFLOW_TEST_SIDE_EFFECT: sideEffect };
    expect(await findConfigPath({ cwd: fixture.cwd, env })).toBe(
      join(fixture.cwd, "agentflow.js"),
    );
    const preview = await previewConfigPaths({ cwd: fixture.cwd, env });
    expect(preview.effective?.trust).toBe("refused");
    expect(await Bun.file(sideEffect).exists()).toBe(false);
  });

  test("trust checks and module loading refuse mismatched hashes", async () => {
    const fixture = layeredFixture();
    const path = join(fixture.cwd, "agentflow.ts");
    await Bun.write(path, "export default { profiles: {} };\n");
    const grant = { path, sha256: await hashConfigGraph(path) };
    expect((await checkConfigTrust(path, [grant])).trusted).toBe(true);
    await Bun.write(path, "export default { profiles: { later: {} } };\n");
    expect((await checkConfigTrust(path, [grant])).trusted).toBe(false);

    const source: ConfigSource = {
      layer: "project",
      path,
      directory: fixture.cwd,
      origin: "project",
      format: "ts",
      loader: "module",
      trust: "trusted",
    };
    let imported = false;
    await expect(
      loadTrustedConfigModule({
        source,
        trust: [{ ...grant, trusted: true }],
        importModule: async () => {
          imported = true;
          return {};
        },
      }),
    ).rejects.toThrow(/trust does not match/u);
    expect(imported).toBe(false);

    const current = await checkConfigTrust(path, []);
    expect(current.trusted).toBe(false);
    expect(
      await loadTrustedConfigModule({
        source,
        trust: [{ path, sha256: current.sha256, trusted: true }],
        importModule: async () => ({ default: { profiles: {} } }),
      }),
    ).toEqual({ default: { profiles: {} } });
  });

  test("merges path fields from layers without sources unchanged", () => {
    const merged = mergeConfigLayers([
      {
        value: {
          stateDir: "relative-state",
          profiles: { a: { adapter: "x", workdir: "agent-a" } },
        },
      },
    ]);
    expect(merged.stateDir).toBe("relative-state");
    expect(
      (merged.profiles as Record<string, { workdir: string }>).a.workdir,
    ).toBe("agent-a");
  });

  test("format detection is by extension only", () => {
    expect(formatFor("/x/agentflow.json")).toBe("json");
    expect(formatFor("/x/AGENTFLOW.TS")).toBe("ts");
    expect(formatFor("/x/agentflow.js")).toBe("js");
    expect(formatFor("/x/config.jsonc")).toBeUndefined();
    expect(formatFor("/x/config.yaml")).toBeUndefined();
  });
});

describe("executable config trust", () => {
  function trustFixture() {
    const fixture = layeredFixture();
    // Isolate both discovery and the default trust store inside the temp root.
    const env = {
      ...fixture.env,
      AGENTFLOW_HOME: join(fixture.root, "af-home"),
    };
    return { ...fixture, env, grantsPath: configTrustPath(env) };
  }

  test("persists a grant in the agentflow home and re-applies it on the next load", async () => {
    const fixture = trustFixture();
    const project = join(fixture.cwd, "agentflow.ts");
    await Bun.write(project, "export default { profiles: {} };\n");

    const result = await trustProjectConfig(project, { env: fixture.env });
    expect(result).toMatchObject({
      trusted: true,
      persisted: true,
      path: project,
    });
    if (!result.trusted) throw new Error("expected a trusted result");
    expect(result.sha256).toBe(await hashConfigGraph(project));
    expect(fixture.grantsPath).toBe(
      join(fixture.root, "af-home", "config", "trust.json"),
    );

    // Owner-only store, and it holds paths and digests, never file contents.
    const store = Bun.file(fixture.grantsPath);
    expect(await store.exists()).toBe(true);
    expect(lstatSync(fixture.grantsPath).mode & 0o777).toBe(0o600);
    expect(await store.text()).toContain(project);
    expect(await store.text()).not.toContain("profiles");

    // No explicit `trust` option: the default store is consulted.
    const loaded = await loadConfig({
      cwd: fixture.cwd,
      env: fixture.env,
    });
    expect(loaded.path).toBe(project);
    expect(loaded.config.profiles).toEqual({});

    // Any edit requires re-trust: the stored digest no longer matches.
    await Bun.write(
      project,
      "export default { profiles: { edited: { adapter: 'x' } } };\n",
    );
    await expect(
      loadConfig({ cwd: fixture.cwd, env: fixture.env }),
    ).rejects.toThrow(/refusing to execute untrusted config/u);
  });

  test("changed static imports invalidate the grant because the graph is hashed", async () => {
    const fixture = trustFixture();
    const project = join(fixture.cwd, "agentflow.ts");
    const imported = join(fixture.cwd, "profiles.ts");
    await Bun.write(imported, "export const local = { adapter: 'one' };\n");
    await Bun.write(
      project,
      "import { local } from './profiles';\nexport default { profiles: { local } };\n",
    );

    const graph = await discoverConfigGraph(project);
    expect(graph.dependencies).toEqual([imported]);
    const digest = await hashConfigGraph(project);
    const grant = { path: project, sha256: digest, trusted: true };

    const trusted = await discoverConfig({ ...fixture, trust: [grant] });
    expect(trusted.effective?.trust).toBe("trusted");

    await Bun.write(imported, "export const local = { adapter: 'two' };\n");
    const changedImport = await discoverConfig({ ...fixture, trust: [grant] });
    expect(changedImport.effective?.trust).toBe("refused");
    expect(await hashConfigGraph(project)).not.toBe(digest);
  });

  test("refuses dynamic imports, outside imports and unsafe paths", async () => {
    const fixture = trustFixture();
    const outside = join(fixture.root, "outside/profiles.ts");
    await Bun.write(outside, "export default {};\n");

    const dynamic = join(fixture.cwd, "dynamic.ts");
    await Bun.write(
      dynamic,
      "const name = './x.ts';\nexport default await import(name);\n",
    );
    const dynamicResult = await trustProjectConfig(dynamic, {
      grantsPath: fixture.grantsPath,
    });
    expect(dynamicResult.trusted).toBe(false);
    expect(dynamicResult).toMatchObject({
      reason: expect.stringContaining("dynamic"),
    });

    const escaped = join(fixture.cwd, "escaped.ts");
    await Bun.write(
      escaped,
      "import them from '../outside/profiles.ts';\nexport default them;\n",
    );
    const escapedResult = await trustProjectConfig(escaped, {
      grantsPath: fixture.grantsPath,
    });
    expect(escapedResult.trusted).toBe(false);
    expect(escapedResult).toMatchObject({
      reason: expect.stringContaining("outside"),
    });

    // A symlink can change out from under the tracked digests.
    const secret = join(fixture.root, "real.ts");
    await Bun.write(secret, "export default {};\n");
    const link = join(fixture.cwd, "linked.ts");
    symlinkSync(secret, link);
    expect(unsafeConfigPath(link)).toContain("not a regular file");
    const linkedResult = await trustProjectConfig(link, {
      grantsPath: fixture.grantsPath,
    });
    expect(linkedResult.trusted).toBe(false);

    // Nothing unsafe was persisted.
    expect(await Bun.file(fixture.grantsPath).exists()).toBe(false);
  });

  test("an explicit selection authorizes without writing a grant", async () => {
    const fixture = trustFixture();
    const project = join(fixture.cwd, "agentflow.ts");
    await Bun.write(project, "export default { profiles: {} };\n");
    const result = await trustProjectConfig(project, {
      explicit: true,
      grantsPath: fixture.grantsPath,
    });
    expect(result).toMatchObject({ trusted: true, persisted: false });
    expect(await Bun.file(fixture.grantsPath).exists()).toBe(false);
  });

  test("trustStore:false ignores persisted grants", async () => {
    const fixture = trustFixture();
    const project = join(fixture.cwd, "agentflow.js");
    await Bun.write(project, "export default {};\n");
    const granted = await trustProjectConfig(project, { env: fixture.env });
    expect(granted.trusted).toBe(true);

    // Sanity: the default store authorizes the module.
    const discovered = await discoverConfig({
      ...fixture,
      trust: await persistedTrustChecks(fixture.grantsPath),
    });
    expect(discovered.effective?.trust).toBe("trusted");

    // But an explicit opt-out must not read it.
    await expect(
      loadConfig({ cwd: fixture.cwd, env: fixture.env, trustStore: false }),
    ).rejects.toThrow(/refusing to execute untrusted config/u);
  });
});

test("trusted executable config retains imported provider instances and anchors context", async () => {
  const root = tempDir();
  const entry = join(root, "agentflow.ts");
  await Bun.write(
    join(root, "extension.ts"),
    `
    export const provider = new class {
      id = "configured";
      open() {}
      turn() {}
      send() {}
      cancel() {}
      doctor() {}
      listModels() { return [{ id: "configured/exact" }]; }
    };
  `,
  );
  await Bun.write(
    entry,
    `
    import { provider } from "./extension";
    export default {
      skillDirectories: ["./skills"],
      contextFiles: ["./context.md"],
      profiles: { active: { adapter: "configured", contextFiles: ["./local.md"] } },
      providers: [provider],
    };
  `,
  );
  const loaded = await loadConfig({
    cwd: root,
    explicitPath: entry,
    env: { HOME: root },
  });
  expect(typeof loaded.config.providers?.[0]?.listModels).toBe("function");
  expect(buildCoreProfiles(loaded.config).active?.settings).toEqual({
    skillDirectories: [join(root, "skills")],
    contextFiles: [join(root, "local.md")],
  });
  const json = join(root, "strict.json");
  await Bun.write(json, JSON.stringify({ providers: [] }));
  await expect(
    loadConfig({ explicitPath: json, cwd: root, env: { HOME: root } }),
  ).rejects.toThrow("requires a trusted TS/JS config");
});
