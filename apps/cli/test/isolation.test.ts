import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { Store } from "@nones/agentflow-core";
import { runCli, type CliDeps } from "../src/cli";
import type { CliConfig } from "../src/config";
import type {
  ClientLike,
  FlowFacade,
  LoadedScript,
  Writer,
} from "../src/types";

/**
 * Two parallel daemons and the script service record are exercised through the
 * real CLI dispatch with a fake server/client boundary: allocation, option
 * wiring, the single stdout envelope and scoped debug output are all real.
 */

interface Collector extends Writer {
  text: string;
}

function collect(): Collector {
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
  profiles: { local: { adapter: "opencode", model: "provider/model" } },
};

const roots: string[] = [];

function home(): string {
  const root = mkdtempSync(join(tmpdir(), "agentflow-isolation-test-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop() as string, { recursive: true, force: true });
  }
});

function fakeClient(overrides: Partial<ClientLike> = {}): ClientLike {
  return {
    start: async () => ({ id: "run-new", status: "running", waves: [] }),
    runs: async () => [],
    status: async (id: string) => ({
      id,
      status: "completed",
      waves: [],
    }),
    append: async (id: string) => ({ id, status: "running" }),
    send: async () => ({ receipt: "receipt-1" }),
    seal: async (id: string) => ({ id, sealed: true }),
    cancel: async (id: string) => ({ id, status: "cancelled" }),
    resume: async (id: string) => ({ id, status: "running" }),
    limits: async () => ({ groups: [] }),
    output: async () => ({ type: "json", value: {} }),
    close: async () => undefined,
    ...overrides,
  };
}

interface InvokeOptions {
  argv: string[];
  env: Record<string, string | undefined>;
  client?: Partial<ClientLike>;
  deps?: Partial<CliDeps>;
}

async function invoke(options: InvokeOptions): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const stdout = collect();
  const stderr = collect();
  const code = await runCli({
    argv: options.argv,
    cwd: "/tmp",
    env: options.env,
    stdout,
    stderr,
    loadConfig: async () => ({ config, path: "/tmp/agentflow.config.json" }),
    connect: async () => fakeClient(options.client),
    ...options.deps,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function script(
  fn: (flow: FlowFacade) => unknown | Promise<unknown>,
): CliDeps["loadScript"] {
  return (async () =>
    ({ path: "/tmp/script.ts", fn }) as LoadedScript) as CliDeps["loadScript"];
}

describe("parallel isolated daemons", () => {
  it("allocates one private instance directory and a short socket per daemon", async () => {
    const root = home();
    const env = { HOME: root, AGENTFLOW_HOME: root };
    const launched: Array<{ socketPath: string; stateDir: string }> = [];
    const startServer: CliDeps["startServer"] = async (options) => {
      const socketPath = options.socketPath as string;
      const stateDir = options.stateDir as string;
      launched.push({ socketPath, stateDir });
      return {
        socketPath,
        stateDir,
        defaultProfile: "local",
        adapterIds: ["opencode"],
        server: {},
        close: async () => undefined,
      };
    };

    const first = await invoke({
      argv: ["serve", "--isolate", "--compact"],
      env,
      deps: { startServer },
    });
    const second = await invoke({
      argv: ["serve", "--isolate", "--compact"],
      env,
      deps: { startServer },
    });
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);

    const record = JSON.parse(first.stdout);
    expect(record.pid).toBe(process.pid);
    expect(record.isolated).toBe(true);
    expect(record.defaultProfile).toBe("local");
    expect(record.profiles).toEqual(["local"]);
    expect(record.stateDir.startsWith(join(root, "instances"))).toBe(true);
    expect(statSync(record.stateDir).mode & 0o777).toBe(0o700);
    expect(record.socketPath).toBe(launched[0]?.socketPath);
    expect(record.stateDir).toBe(launched[0]?.stateDir);
    expect(
      new TextEncoder().encode(record.socketPath).length,
    ).toBeLessThanOrEqual(100);

    const other = JSON.parse(second.stdout);
    expect(other.stateDir).not.toBe(record.stateDir);
    expect(other.socketPath).not.toBe(record.socketPath);
    // Both daemons stay under the same agentflow home and never collide.
    expect(other.stateDir.startsWith(join(root, "instances"))).toBe(true);
  });

  it("reopens diagnostics from the startup state directory", async () => {
    const root = home();
    const env = { HOME: root, AGENTFLOW_HOME: root };
    const startServer: CliDeps["startServer"] = async (options) => {
      const stateDir = options.stateDir as string;
      const dbPath = join(stateDir, "state.db");
      const store = new Store(dbPath);
      chmodSync(dbPath, 0o600);
      store.insertRun({
        id: "run-restart",
        strategy: "wave",
        requestJson: "{}",
        adapter: "fake",
        sealed: false,
        status: "completed",
        createdAt: 1_000,
      });
      store.emit({ runId: "run-restart", type: "run.completed", at: 2_000 });
      store.close();
      return {
        socketPath: options.socketPath as string,
        stateDir,
        defaultProfile: "local",
        adapterIds: ["opencode"],
        server: {},
        close: async () => undefined,
      };
    };

    const started = await invoke({
      argv: ["serve", "--isolate", "--compact"],
      env,
      deps: { startServer },
    });
    const record = JSON.parse(started.stdout);

    // The daemon has stopped; a new process reopens the same durable state
    // using only the socket/state pair from the startup record.
    const logs = await invoke({
      argv: [
        "--state-dir",
        record.stateDir,
        "logs",
        "run-restart",
        "--json",
        "--compact",
      ],
      env,
    });
    expect(logs.code).toBe(0);
    const page = JSON.parse(logs.stdout);
    expect(page.scope).toBe("run");
    expect(page.runId).toBe("run-restart");
    expect(page.records.map((entry: { type: string }) => entry.type)).toEqual([
      "run.completed",
    ]);
  });

  it("rejects --isolate combined with an explicit path", async () => {
    const root = home();
    const result = await invoke({
      argv: ["serve", "--isolate", "--state-dir", join(root, "explicit")],
      env: { HOME: root, AGENTFLOW_HOME: root },
      deps: {
        startServer: async () => {
          throw new Error("must not start");
        },
      },
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--isolate");
  });
});

describe("run --service-info", () => {
  it("wraps an array result without changing the plain default output", async () => {
    const root = home();
    const env = { HOME: root, AGENTFLOW_HOME: root };
    let next = 0;
    const client = {
      start: async () => {
        next += 1;
        return { id: `run-${next}`, status: "running", waves: [] };
      },
    };
    const loader = script(async (flow) => [
      await flow.start({ strategy: "wave" }),
      await flow.start({ strategy: "wave" }),
    ]);

    const envelope = await invoke({
      argv: ["run", "/tmp/script.ts", "--service-info", "--compact"],
      env,
      client,
      deps: { loadScript: loader },
    });
    expect(envelope.code).toBe(0);
    const parsed = JSON.parse(envelope.stdout);
    expect(parsed.runIds).toEqual(["run-1", "run-2"]);
    expect(typeof parsed.invocationId).toBe("string");
    expect(parsed.socketPath).toContain("agentflow");
    expect(parsed.stateDir).toBe(root);
    expect(parsed.result).toHaveLength(2);

    // The legacy path prints the array itself, not an envelope.
    next = 0;
    const plain = await invoke({
      argv: ["run", "/tmp/script.ts", "--compact"],
      env,
      client,
      deps: { loadScript: loader },
    });
    expect(plain.code).toBe(0);
    const plainResult = JSON.parse(plain.stdout);
    expect(Array.isArray(plainResult)).toBe(true);
    expect(plainResult).toHaveLength(2);
  });

  it("keeps --debug diagnostics on stderr and out of the result envelope", async () => {
    const root = home();
    const result = await invoke({
      argv: ["run", "/tmp/script.ts", "--service-info", "--debug", "--compact"],
      env: { HOME: root, AGENTFLOW_HOME: root },
      deps: {
        loadScript: script(async () => ({ ok: true })),
      },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).result).toEqual({ ok: true });
    expect(result.stderr).toContain("invocationId");
    expect(result.stderr).toContain('"event":"invocation.start"');
    expect(result.stderr).toContain('"event":"service-info"');
    // The debug line carries neither the result payload nor a prompt.
    expect(result.stderr).not.toContain('"result"');
    expect(result.stderr).not.toContain("ok");
  });

  it("still prints one service envelope when the script throws", async () => {
    const root = home();
    const env = { HOME: root, AGENTFLOW_HOME: root };
    const failing = script(async (flow) => {
      await flow.start({ strategy: "wave" });
      throw new Error("script failed after launch");
    });

    const result = await invoke({
      argv: ["run", "/tmp/script.ts", "--service-info", "--compact"],
      env,
      client: { start: async () => ({ id: "run-1", status: "running" }) },
      deps: { loadScript: failing },
    });
    expect(result.code).not.toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(typeof parsed.invocationId).toBe("string");
    expect(parsed.runIds).toEqual(["run-1"]);
    expect(parsed.result).toBeNull();
    expect(parsed.status).toBe("failed");
    expect(parsed.error).toEqual({ code: "RUNTIME", status: "failed" });

    // The regular path is unchanged: no envelope, the error stays uncaught.
    const regular = await invoke({
      argv: ["run", "/tmp/script.ts", "--compact"],
      env,
      deps: { loadScript: failing },
    });
    expect(regular.code).not.toBe(0);
    expect(regular.stdout).toBe("");
    expect(regular.stderr).toContain("script failed after launch");
  });
});
