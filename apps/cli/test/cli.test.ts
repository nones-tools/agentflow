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
