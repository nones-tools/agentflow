import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@nones/agentflow-core";
import type {
  AgentSpec,
  ProviderAdapter,
  RunPlan,
  Strategy,
} from "@nones/agentflow-core";
import { startServer } from "../src/compose";
import type { CliConfig } from "../src/config";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("serve composition regression", () => {
  test("launches one core server and serves empty runs and status over the socket", async () => {
    const root = mkdtempSync(join(tmpdir(), "agentflow-serve-smoke-"));
    tempDirs.push(root);
    const stateDir = join(root, "state");
    const socketPath = join(root, "s.sock");
    const config: CliConfig = {
      defaultProfile: "local",
      profiles: {
        local: {
          adapter: "fixture",
          quotaGroup: "smoke",
          maxConcurrent: 1,
        },
      },
    };
    const provider: ProviderAdapter = {
      id: "fixture",
      open: async () => "fixture-session",
      turn: async () => ({ status: "succeeded", text: "ok" }),
      send: async () => ({ receipt: "fixture-receipt" }),
      cancel: async () => undefined,
      doctor: async () => ({ ok: true }),
    };
    const agentStrategy: Strategy = {
      id: "agent",
      compile(input): RunPlan {
        const request = input as { agent?: unknown };
        if (!request || request.agent === undefined)
          throw new Error("agent input must include an agent");
        return {
          waves: [{ id: "smoke-wave", agents: [request.agent as AgentSpec] }],
        };
      },
    };

    const handle = await startServer({
      config,
      cwd: root,
      env: {
        HOME: root,
        XDG_STATE_HOME: root,
      },
      stateDir,
      socketPath,
      providers: [provider],
      strategies: [agentStrategy],
    });

    const client = createClient({ socketPath: handle.socketPath });
    try {
      expect(handle.socketPath).toBe(socketPath);
      expect(await client.runs()).toEqual([]);
      await expect(client.status("run_missing")).rejects.toBeDefined();

      const run = await client.start({
        strategy: "agent",
        profile: "local",
        input: {
          agent: {
            id: "smoke",
            prompt: "Do not make changes.",
            cwd: root,
          },
        },
      });
      expect(typeof run.id).toBe("string");
      expect((await client.status(run.id)).id).toBe(run.id);
      expect((await client.runs()).map((entry) => entry.id)).toContain(run.id);

      const limits = await client.limits();
      expect(Array.isArray(limits.groups)).toBe(true);
    } finally {
      await client.close();
      await handle.close();
    }
  });
});
