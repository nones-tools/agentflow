import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "@nones/agentflow/server";
import type { AgentFlowModule, ProviderAdapter } from "@nones/agentflow-core";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

const cli = Bun.fileURLToPath(
  new URL("../../apps/cli/src/main.ts", import.meta.url),
);
const REPO_ROOT = Bun.fileURLToPath(new URL("../..", import.meta.url));

/**
 * Resolve the packages the initialized project imports, the way a project that
 * ran `bun add -D` would. The generated files themselves stay untouched.
 */
async function linkStarterPackages(project: string): Promise<void> {
  const scope = join(project, "node_modules", "@nones");
  await mkdir(scope, { recursive: true });
  const packages: Record<string, string> = {
    agentflow: "apps/cli",
    "agentflow-core": "apps/core",
    "agentflow-opencode": "providers/opencode",
    "agentflow-strategy-workflow": "strategy/workflow",
  };
  for (const [name, directory] of Object.entries(packages)) {
    await symlink(join(REPO_ROOT, directory), join(scope, name), "dir");
  }
}

const fixtureModule: AgentFlowModule = {
  id: "fixture",
  instructions: "Fixture module instructions. Leave the project unchanged.",
  operations: [],
};

test.each(["ts", "js", "json"])(
  "init %s produces a runnable workflow with registered extensions",
  async (format) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "agentflow-init-test-")),
    );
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
      id: "opencode",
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
      await mkdir(home, { recursive: true, mode: 0o700 });
      await run("init", "--format", format);
      await linkStarterPackages(cwd);
      if (format !== "json")
        await run("config", "trust", `./agentflow.${format}`);

      daemon = await startServer({
        cwd,
        env,
        socketPath,
        // The generated TS/JS config imports the real OpenCode adapter and
        // workflow strategy. This fake instance uses the same adapter ID, so
        // the turn is served locally and never touches the network. The JSON
        // project config is data only, so the strategy is registered here and
        // proves explicit registration still works.
        providers: [provider],
        ...(format === "json" ? { strategies: [workflowStrategy] } : {}),
        modules: [fixtureModule],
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
      expect(instructions).toContain("Fixture module instructions");
    } finally {
      await daemon?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);
