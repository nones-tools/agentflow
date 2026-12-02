import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor";
import { buildCoreProfiles, type CliConfig } from "../src/config";
import type { ClientLike } from "../src/types";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-doctor-test-"));
  tempDirs.push(dir);
  return dir;
}

const config: CliConfig = {
  defaultProfile: "local",
  profiles: {
    local: { adapter: "opencode", endpoint: "http://127.0.0.1:4096" },
  },
};

function fakeClient(): ClientLike {
  return {
    start: async () => ({}),
    runs: async () => [],
    status: async () => ({}),
    events: async () => [],
    append: async () => ({}),
    send: async () => ({}),
    seal: async () => ({}),
    cancel: async () => ({}),
    resume: async () => ({}),
    limits: async () => ({ groups: [] }),
    output: async () => ({}),
    close: async () => undefined,
  };
}

describe("doctor", () => {
  test("reports config, socket, state and provider checks", async () => {
    const cwd = tempDir();
    // The default state directory is the agentflow home under HOME.
    mkdirSync(join(cwd, "configs", "nones", "agentflow"), { recursive: true });
    const result = await runDoctor({
      config,
      configPath: join(cwd, "agentflow.config.json"),
      cwd,
      env: {
        HOME: cwd,
        XDG_STATE_HOME: cwd,
        AGENTFLOW_SOCKET: "/tmp/agentflow-doctor-test.sock",
      },
      connect: async () => fakeClient(),
      providers: async () =>
        ({
          profiles: buildCoreProfiles(config, {}),
          adapters: new Map([
            ["opencode", { doctor: async () => ({ ok: true }) }],
          ]),
          defaultProfile: "local",
          config,
        }) as never,
    });
    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.name)).toEqual([
      "config",
      "profiles",
      "default-profile",
      "socket-path",
      "socket",
      "state-dir",
      "provider",
      "profiles-summary",
    ]);
    expect(result.checks.every((check) => check.status === "ok")).toBe(true);
  });

  test("requireServer turns an unreachable socket into a failed check", async () => {
    const cwd = tempDir();
    const result = await runDoctor({
      config,
      cwd,
      env: {
        HOME: cwd,
        XDG_STATE_HOME: cwd,
        AGENTFLOW_SOCKET: "/tmp/agentflow-doctor-test-2.sock",
      },
      requireServer: true,
      noProvider: true,
      connect: async () => {
        throw new Error("no daemon");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.name === "socket")?.status).toBe(
      "fail",
    );
  });
});
