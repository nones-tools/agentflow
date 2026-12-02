import { describe, expect, test } from "bun:test";
import { runCli, type CliDeps } from "../src/cli";
import type { CliConfig } from "../src/config";
import type { ClientLike, Writer } from "../src/types";

interface Collector extends Writer {
  text: string;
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

const config: CliConfig = {
  defaultProfile: "local",
  profiles: {
    local: {
      adapter: "opencode",
      endpoint: "http://user:pass@127.0.0.1:4096/path?token=hidden",
      model: "provider/model",
      settings: {
        auth: { type: "header", name: "Authorization", ref: "env:SECRET" },
      },
    },
  },
};

function fakeClient(overrides: Partial<ClientLike> = {}): ClientLike {
  return {
    start: async () => ({ id: "run-new" }),
    runs: async () => [],
    status: async (id: string) => ({ id, status: "completed", waves: [] }),
    events: async () => [],
    append: async (id: string) => ({ id, status: "running" }),
    send: async () => ({ receipt: "receipt-1" }),
    seal: async (id: string) => ({ id, sealed: true }),
    cancel: async (id: string) => ({ id, status: "cancelled" }),
    resume: async (id: string) => ({ id, status: "running" }),
    limits: async () => ({ groups: [] }),
    output: async () => ({ type: "json", value: { ok: true } }),
    close: async () => undefined,
    ...overrides,
  };
}

interface RunOptions {
  argv: string[];
  client?: Partial<ClientLike>;
  deps?: Partial<CliDeps>;
}

async function invoke(options: RunOptions): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const stdout = collector();
  const stderr = collector();
  const code = await runCli({
    argv: options.argv,
    cwd: "/tmp",
    env: { HOME: "/tmp" },
    stdout,
    stderr,
    loadConfig: async () => ({ config, path: "/tmp/agentflow.config.json" }),
    connect: async () => fakeClient(options.client),
    ...options.deps,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

describe("CLI dispatch", () => {
  test("help is rendered before config is loaded", async () => {
    const stdout = collector();
    let loaded = false;
    const code = await runCli({
      argv: ["--help"],
      stdout,
      stderr: collector(),
      loadConfig: async () => {
        loaded = true;
        throw new Error("must not load config");
      },
    });
    expect(code).toBe(0);
    expect(loaded).toBe(false);
    expect(stdout.text).toContain("Usage: agentflow <command> [options]");
    expect(stdout.text).toContain("Exit codes:");
  });

  test("command help is also available before config loading", async () => {
    const result = await invoke({
      argv: ["serve", "--help"],
      deps: {
        loadConfig: async () => {
          throw new Error("must not load config");
        },
      },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: agentflow serve");
  });

  test("unknown commands and options use exit code 2", async () => {
    expect((await invoke({ argv: ["nope"] })).code).toBe(2);
    expect((await invoke({ argv: ["runs", "--nope"] })).code).toBe(2);
  });

  test("runs sorts deterministically and applies --limit", async () => {
    const result = await invoke({
      argv: ["runs", "--limit", "2"],
      client: {
        runs: async () => [
          { id: "b", startedAt: 20 },
          { id: "a", startedAt: 10 },
          { id: "c", startedAt: 30 },
        ],
      },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id: "a", startedAt: 10 },
      { id: "b", startedAt: 20 },
    ]);
  });

  test("append reads JSON and forwards waves", async () => {
    const calls: unknown[] = [];
    const result = await invoke({
      argv: ["append", "run-1", "--json", '{"waves":[{"id":"w","agents":[]}]}'],
      client: {
        append: async (id, request) => {
          calls.push([id, request]);
          return { id, status: "running" };
        },
      },
    });
    expect(result.code).toBe(0);
    expect(calls).toEqual([["run-1", { waves: [{ id: "w", agents: [] }] }]]);
  });

  test("send uses a deterministic message ID and queue delivery", async () => {
    const result = await invoke({
      argv: ["send", "run-1", "worker", "--message", "hello"],
      deps: { randomUUID: () => "message-fixed" },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      runId: "run-1",
      agentId: "worker",
      delivery: "queue",
      messageId: "message-fixed",
      receipt: "receipt-1",
    });
  });

  test("providers never prints settings or credential references", async () => {
    const result = await invoke({ argv: ["providers"] });
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.defaultProfile).toBe("local");
    expect(parsed.profiles[0].endpoint).toBe("http://127.0.0.1:4096");
    expect(result.stdout).not.toContain("password");
    expect(result.stdout).not.toContain("env:SECRET");
    expect(result.stdout).not.toContain("auth");
  });

  test("output writes only the selected artifact to stdout", async () => {
    const result = await invoke({ argv: ["output", "run-1", "artifact-1"] });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('{\n  "ok": true\n}\n');
    expect(result.stderr).toBe("");
  });

  test("doctor forwards the known --no-provider flag", async () => {
    let received: { noProvider?: boolean; requireServer?: boolean } = {};
    const result = await invoke({
      argv: ["doctor", "--no-provider"],
      deps: {
        runDoctor: async (options) => {
          received = options;
          return { ok: true, checks: [] };
        },
      },
    });
    expect(result.code).toBe(0);
    expect(received.noProvider).toBe(true);
    expect(received.requireServer).toBe(false);
  });

  test("serve starts first and reports the actual ready socket", async () => {
    const calls: string[] = [];
    const stderr = collector();
    const code = await runCli({
      argv: ["serve"],
      cwd: "/tmp",
      env: { HOME: "/tmp", AGENTFLOW_SOCKET: "/tmp/agentflow-cli-test.sock" },
      stdout: collector(),
      stderr: {
        write(chunk: string | Uint8Array) {
          calls.push("diagnostic");
          stderr.write(chunk);
        },
      },
      loadConfig: async () => ({ config, path: "/tmp/agentflow.config.json" }),
      startServer: async () => {
        calls.push("start");
        return {
          socketPath: "/tmp/agentflow-cli-test.sock",
          stateDir: "/tmp/agentflow-state",
          defaultProfile: "local",
          adapterIds: ["opencode"],
          server: {},
          close: async () => undefined,
        };
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["start", "diagnostic"]);
    expect(stderr.text).toContain("serving on /tmp/agentflow-cli-test.sock");
  });
});

describe("CLI lifecycle dispatch", () => {
  const receipt = (kind: string) => ({
    id: `op_${kind}`,
    runId: "run_1",
    kind,
    actor: "cli",
    at: 1,
    duplicate: false,
  });

  test("pause and stop share the pause operator", async () => {
    for (const command of ["pause", "stop"]) {
      const result = await invoke({
        argv: [command, "run_1"],
        client: { pauseRun: async () => receipt("pause") },
      });
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.action).toBe(command);
      expect(parsed.receipt.kind).toBe("pause");
    }
  });

  test("continue, retry and limit reach the daemon", async () => {
    const seen: Record<string, unknown[]> = {};
    const record =
      (name: string) =>
      (...args: unknown[]) => {
        seen[name] = args;
        return Promise.resolve(receipt(name));
      };
    const client = {
      continueRun: record("continue"),
      retryRun: record("retry"),
      limitRun: record("limit"),
    };

    expect((await invoke({ argv: ["continue", "run_1"], client })).code).toBe(
      0,
    );
    const retry = await invoke({
      argv: ["retry", "run_1", "--failed"],
      client,
    });
    expect(retry.code).toBe(0);
    expect(JSON.parse(retry.stdout).selection).toBe("failed");
    const limit = await invoke({
      argv: ["limit", "run_1", "--concurrency", "3"],
      client,
    });
    expect(limit.code).toBe(0);
    expect(JSON.parse(limit.stdout).maxConcurrent).toBe(3);

    // The daemon call keeps the CLI's argument order and never invents a
    // status filter the client cannot express.
    expect(seen.retry).toEqual(["run_1"]);
    expect(seen.limit).toEqual(["run_1", 3]);
  });

  test("amend previews without --apply and applies with it", async () => {
    const seen: unknown[][] = [];
    const client = {
      amendRun: async (...args: unknown[]) => {
        seen.push(args);
        return { ...receipt("amend"), applied: false };
      },
    };
    const preview = await invoke({
      argv: ["amend", "run_1", "--json", '{"wave":2}'],
      client,
    });
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout).applied).toBe(false);
    expect(seen[0]).toEqual(["run_1", { input: { wave: 2 }, apply: false }]);

    const apply = await invoke({
      argv: ["amend", "run_1", "--json", '{"wave":2}', "--apply"],
      client,
    });
    expect(apply.code).toBe(0);
    expect(seen[1]).toEqual(["run_1", { input: { wave: 2 }, apply: true }]);

    const bad = await invoke({ argv: ["amend", "run_1", "--new-run-id", "x"] });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--apply");
  });

  test("a daemon without operator support is a capability error", async () => {
    const result = await invoke({ argv: ["pause", "run_1"] });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("pauseRun");
  });

  test("retry demands exactly one selection flag", async () => {
    const client = { retryRun: async () => receipt("retry") };
    expect((await invoke({ argv: ["retry", "run_1"], client })).code).toBe(2);
    expect(
      (await invoke({ argv: ["retry", "run_1", "--failed", "--all"], client }))
        .code,
    ).toBe(2);
  });

  test("shutdown maps a grace timeout to exit code 4", async () => {
    const complete = await invoke({
      argv: ["shutdown", "--grace", "2s"],
      client: {
        drain: async () => ({
          outcome: "complete",
          closed: true,
          settled: 0,
          interrupted: 0,
          graceMs: 2000,
        }),
      },
    });
    expect(complete.code).toBe(0);
    expect(JSON.parse(complete.stdout).outcome).toBe("complete");

    const timeout = await invoke({
      argv: ["shutdown"],
      client: {
        drain: async () => ({
          outcome: "timeout",
          closed: false,
          settled: 1,
          interrupted: 1,
          graceMs: 0,
        }),
      },
    });
    expect(timeout.code).toBe(4);
    expect(JSON.parse(timeout.stdout).outcome).toBe("timeout");
  });

  test("shutdown rejects a bare duration", async () => {
    const result = await invoke({ argv: ["shutdown", "--grace", "10"] });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unit");
  });

  test("inspect reports missing local state without connecting to a daemon", async () => {
    let connected = false;
    const result = await invoke({
      argv: [
        "inspect",
        "--state-dir",
        `/tmp/agentflow-missing-${crypto.randomUUID()}`,
      ],
      deps: {
        connect: async () => {
          connected = true;
          return fakeClient();
        },
      },
    });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("no AgentFlow state database");
    expect(connected).toBe(false);
  });
});

test("models retains the configured default and surfaces active versus unavailable catalogues", async () => {
  const configWithCatalogues = {
    profiles: {
      default: { adapter: "custom", model: "runtime/preferred" },
      other: { adapter: "offline" },
      opencode: {
        adapter: "opencode",
        settings: { model: { providerID: "runtime", id: "preferred" } },
      },
    },
    defaultProfile: "default",
    providers: [
      {
        id: "custom",
        async listModels() {
          return [{ id: "runtime/preferred" }, { id: "runtime/other" }];
        },
      },
      {
        id: "offline",
        async listModels() {
          throw new Error("private provider details");
        },
      },
      {
        id: "opencode",
        async listModels() {
          return [{ id: "runtime/preferred" }];
        },
      },
    ],
  } as unknown as CliConfig;
  const deps = { loadConfig: async () => ({ config: configWithCatalogues }) };
  const preferred = await invoke({ argv: ["models"], deps });
  expect(preferred.code).toBe(0);
  expect(JSON.parse(preferred.stdout).profiles[0]).toMatchObject({
    profile: "default",
    configuredModel: "runtime/preferred",
    status: "ok",
    models: [{ id: "runtime/preferred" }, { id: "runtime/other" }],
  });
  const all = await invoke({ argv: ["models", "--all"], deps });
  expect(all.code).toBe(5);
  const catalogues = JSON.parse(all.stdout).profiles;
  expect(
    catalogues.find((entry: { profile: string }) => entry.profile === "other"),
  ).toMatchObject({
    status: "unavailable",
    models: [],
  });
  expect(all.stdout).not.toContain("private provider details");
  expect(
    catalogues.find(
      (entry: { profile: string }) => entry.profile === "opencode",
    ),
  ).toMatchObject({
    profile: "opencode",
    configuredModel: "runtime/preferred",
  });
});

test("workflow run explains an unregistered workflow strategy", async () => {
  const module = {
    parseWorkflowTemplateJson: () => {
      throw new Error("unexpected parse");
    },
    previewWorkflowTemplate: () => {
      throw new Error("unexpected preview");
    },
    expansionToRunPlan: () => {
      throw new Error("unexpected expansion");
    },
  };
  const preview = {
    preview: {
      source: "project",
      revision: 1,
      planDigest: "digest",
      sealed: true,
      expansion: { provenance: [] },
    },
    plan: { waves: [] },
    planDigest: "digest",
    warnings: [],
  };
  const result = await invoke({
    argv: ["workflow", "run", "demo", "--approve", "digest"],
    client: {
      start: async () => {
        throw new Error("strategy workflow is not registered");
      },
    },
    deps: {
      loadWorkflowTemplateModule: async () => module,
      planWorkflowTemplate: () => preview,
    },
  });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("no workflow strategy registered");
  expect(result.stderr).toContain("@nones/agentflow-strategy-workflow");
});
