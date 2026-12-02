import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "@nones/agentflow/server";
import type { ProviderAdapter } from "@nones/agentflow-core";

const cli = Bun.fileURLToPath(
  new URL("../../apps/cli/src/main.ts", import.meta.url),
);

test.each(["ts", "js", "json"])(
  "init %s produces a runnable workflow with the configured reviewer preset",
  async (format) => {
    const root = await realpath(await mkdtemp("/tmp/agentflow-init-test-"));
    const home = join(root, "home");
    const cwd = join(root, "project");
    const socketPath = join(root, "daemon.sock");
    const env = {
      AGENTFLOW_HOME: home,
      AGENTFLOW_SOCKET: socketPath,
      HOME: home,
    };
    let daemon: Awaited<ReturnType<typeof startServer>> | undefined;
    let instructions: string | undefined;
    const provider: ProviderAdapter = {
      id: "fixture",
      async open() {
        return "local-session";
      },
      async turn(request) {
        instructions = request.sessionConfiguration?.instructions;
        return { status: "succeeded", text: "Fixture review" };
      },
      async cancel() {},
      async send() {
        return {};
      },
      async doctor() {
        return { ok: true };
      },
    };

    async function run(...args: string[]) {
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", cli, ...args],
        {
          cwd,
          env,
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(8_000),
        },
      );
      const [code, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code !== 0)
        throw new Error(`agentflow ${args[0]} (${code}): ${error}`);
      return output;
    }

    try {
      await mkdir(cwd);
      await mkdir(home, { mode: 0o700 });
      await Bun.write(
        join(home, "config", "agentflow.json"),
        JSON.stringify({
          defaultProfile: "local",
          profiles: { local: { adapter: "fixture" } },
        }),
      );
      await run("init", "--format", format);
      if (format !== "json")
        await run("config", "trust", `./agentflow.${format}`);

      daemon = await startServer({
        cwd,
        env,
        socketPath,
        providers: [provider],
      });
      const output = await run(
        "run",
        format === "ts" ? "workflow.ts" : "workflow.js",
      );
      expect(JSON.parse(output)).toMatchObject({
        status: "completed",
        agents: [{ id: "reviewer", result: { text: "Fixture review" } }],
      });
      expect(instructions).toContain("AgentFlow project guide");
    } finally {
      await daemon?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);
