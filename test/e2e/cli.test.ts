import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  FIXTURES_DIR,
  TEST_SERVER_PATH,
  cliArgv,
  cliConfiguration,
  eventsFromStdout,
  findRunId,
  isolatedEnv,
  loadCore,
  makeStateDir,
  parseStdoutJson,
  removeStateDir,
  runConfiguredCli,
  waitFor,
  type ProcessResult,
} from "../harness";

const RUN_TIMEOUT_MS = 30_000;
const configuration = cliConfiguration();
const cliConfigured = configuration.exists;
const core = cliConfigured ? await loadCore() : null;
const coreModule = core as { createEngine?: unknown; serve?: unknown } | null;
const hasCoreServer =
  typeof coreModule?.createEngine === "function" &&
  typeof coreModule?.serve === "function";
const canRunStandalone = cliConfigured && hasCoreServer;

function expectSuccess(result: ProcessResult): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `command failed (${result.exitCode}): ${result.command.join(" ")}\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}

type StandaloneDaemon = {
  proc: ReturnType<typeof Bun.spawn>;
  stateDir: string;
  workDir: string;
  socketPath: string;
  configPath: string;
  stop(): Promise<void>;
};

let daemon: StandaloneDaemon | undefined;

async function startStandaloneDaemon(): Promise<StandaloneDaemon> {
  const stateDir = await makeStateDir("agentflow-cli-server-");
  const workDir = await makeStateDir("agentflow-cli-work-");
  const socketDir = await mkdtemp("/tmp/af-cli-");
  const socketPath = path.join(socketDir, "s.sock");
  const readyFile = path.join(stateDir, "server.ready");
  const configPath = path.join(stateDir, "agentflow.config.json");

  const config = {
    stateDir,
    socket: socketPath,
    defaultProfile: "test-profile",
    profiles: {
      "test-profile": {
        adapter: "opencode",
        endpoint: "http://127.0.0.1:1",
        model: "test/model",
        quotaGroup: "test",
        maxConcurrent: 1,
        initialConcurrent: 1,
        startsPerSecond: 10,
      },
    },
  };
  await Bun.write(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    createPath: false,
  });

  const env = await isolatedEnv(stateDir, {
    AGENTFLOW_TEST_SERVER_STATE_DIR: stateDir,
    AGENTFLOW_TEST_SERVER_SOCKET: socketPath,
    AGENTFLOW_TEST_SERVER_READY: readyFile,
  });
  const proc = Bun.spawn(cliArgv(TEST_SERVER_PATH, []), {
    cwd: workDir,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const stderrPromise = Bun.readableStreamToText(proc.stderr);
  // Keep the stdout pipe drained even though readiness is signaled by a file.
  void Bun.readableStreamToText(proc.stdout).catch(() => undefined);

  const stop = async () => {
    try {
      proc.kill();
    } catch {
      // The daemon may already have exited.
    }
    await Promise.race([proc.exited, Bun.sleep(3_000)]);
    await rm(socketDir, { recursive: true, force: true });
  };

  try {
    await waitFor(
      async () => {
        if (proc.exitCode != null) {
          const stderr = await stderrPromise;
          throw new Error(
            `standalone test daemon exited with code ${proc.exitCode}\n${stderr}`,
          );
        }
        return existsSync(readyFile) && existsSync(socketPath)
          ? true
          : undefined;
      },
      {
        timeoutMs: 20_000,
        intervalMs: 50,
        label: "standalone test daemon ready",
      },
    );

    let lastProbe: ProcessResult | undefined;
    try {
      await waitFor(
        async () => {
          lastProbe = await runConfiguredCli(["runs", "--config", configPath], {
            stateDir,
            cwd: workDir,
            timeoutMs: 5_000,
            env: {
              AGENTFLOW_SOCKET: socketPath,
              AGENTFLOW_PROFILE: "test-profile",
            },
          });
          return lastProbe.exitCode === 0 ? true : undefined;
        },
        {
          timeoutMs: 15_000,
          intervalMs: 100,
          label: "real CLI reaches standalone daemon",
        },
      );
    } catch (error) {
      const stderr = await stderrPromise;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n` +
          (lastProbe
            ? `last CLI probe exit ${lastProbe.exitCode}\nstdout:\n${lastProbe.stdout}\nstderr:\n${lastProbe.stderr}\n`
            : "no CLI probe completed\n") +
          `daemon stderr:\n${stderr}`,
      );
    }
  } catch (error) {
    await stop();
    await removeStateDir(stateDir);
    await removeStateDir(workDir);
    throw error;
  }

  return { proc, stateDir, workDir, socketPath, configPath, stop };
}

function cli(
  args: string[],
  timeoutMs = RUN_TIMEOUT_MS,
): Promise<ProcessResult> {
  if (!daemon) {
    throw new Error("standalone test daemon is not running");
  }
  return runConfiguredCli([...args, "--config", daemon.configPath], {
    stateDir: daemon.stateDir,
    cwd: daemon.workDir,
    timeoutMs,
    env: {
      AGENTFLOW_SOCKET: daemon.socketPath,
      AGENTFLOW_PROFILE: "test-profile",
    },
  });
}

test("real CLI suite prerequisites are explicit and never fake a pass", () => {
  if (!cliConfigured) {
    console.warn(
      "[agentflow harness] Real-CLI end-to-end tests are skipped: AGENTFLOW_CLI is unset " +
        "or does not point to an existing file. The offline fake-CLI suite still runs.\n" +
        'Enable with: bun install && AGENTFLOW_CLI="$PWD/apps/cli/src/main.ts" ' +
        "bun test test/e2e/cli.test.ts",
    );
    return;
  }

  if (!hasCoreServer) {
    throw new Error(
      "AGENTFLOW_CLI is set, but @nones/agentflow-core does not export createEngine and serve. " +
        "The real-CLI suite starts a standalone deterministic test daemon instead of assuming " +
        "`run` auto-starts one. Install/build the core workspace first:\n" +
        '  bun install\n  AGENTFLOW_CLI="$PWD/apps/cli/src/main.ts" bun test test/e2e/cli.test.ts',
    );
  }

  console.info(
    "[agentflow harness] Real-CLI suite enabled: starts test/fixtures/test-server.ts " +
      "(deterministic core adapter, dynamic /tmp Unix socket), then exercises the real CLI.",
  );
});

const suite = canRunStandalone ? describe : describe.skip;

suite("configured built CLI against standalone deterministic daemon", () => {
  beforeAll(async () => {
    daemon = await startStandaloneDaemon();
  }, 45_000);

  afterAll(async () => {
    if (!daemon) {
      return;
    }
    await daemon.stop();
    await removeStateDir(daemon.stateDir);
    await removeStateDir(daemon.workDir);
    daemon = undefined;
  }, 15_000);

  test("loads a TypeScript workflow and observes append through status/attach", async () => {
    const runResult = await cli([
      "run",
      path.join(FIXTURES_DIR, "wave-workflow.ts"),
    ]);
    expectSuccess(runResult);
    const runEnvelope = parseStdoutJson(runResult.stdout) as { kind?: string };
    expect(runEnvelope.kind).toBe("ts");

    const runId = findRunId(runEnvelope);
    expect(typeof runId).toBe("string");

    const statusResult = await cli(["status", runId as string]);
    expectSuccess(statusResult);
    const statusText = JSON.stringify(parseStdoutJson(statusResult.stdout));
    expect(statusText).toContain(runId as string);
    expect(statusText).toContain("wave-2");
    expect(statusText).toMatch(/completed|succeeded|done|success|passed/);

    const attachResult = await cli(["attach", runId as string, "ts-agent-2"]);
    expectSuccess(attachResult);
    const events = eventsFromStdout(attachResult.stdout);
    expect(events.length).toBeGreaterThan(0);
    const sequences = events.map((event) =>
      Number((event as Record<string, unknown>).seq),
    );
    expect(sequences.every((sequence) => Number.isFinite(sequence))).toBe(true);
    expect(sequences).toEqual(
      [...sequences].sort((left, right) => left - right),
    );
  }, 30_000);

  test("loads a JavaScript workflow natively", async () => {
    const runResult = await cli([
      "run",
      path.join(FIXTURES_DIR, "wave-workflow.js"),
    ]);
    expectSuccess(runResult);
    const runEnvelope = parseStdoutJson(runResult.stdout) as { kind?: string };
    expect(runEnvelope.kind).toBe("js");

    const runId = findRunId(runEnvelope);
    expect(typeof runId).toBe("string");

    const statusResult = await cli(["status", runId as string]);
    expectSuccess(statusResult);
    expect(JSON.stringify(parseStdoutJson(statusResult.stdout))).toContain(
      "wave-2",
    );
  }, 30_000);

  test("goal run emits structured script output", async () => {
    const runResult = await cli([
      "run",
      path.join(FIXTURES_DIR, "goal-workflow.ts"),
    ]);
    expectSuccess(runResult);

    const envelope = parseStdoutJson(runResult.stdout) as {
      kind?: string;
      status?: string;
      decision?: unknown;
    };
    expect(envelope.kind).toBe("goal");
    expect(envelope.status).toMatch(/completed|succeeded|done|success|passed/);
    expect(envelope).toHaveProperty("decision");
  }, 30_000);

  test("output writes only the selected JSON artifact to stdout", async () => {
    const runResult = await cli([
      "run",
      path.join(FIXTURES_DIR, "artifact-workflow.ts"),
    ]);
    expectSuccess(runResult);

    const runId = findRunId(parseStdoutJson(runResult.stdout));
    expect(typeof runId).toBe("string");

    const outputResult = await cli(["output", runId as string, "report"]);
    expectSuccess(outputResult);
    const trimmed = outputResult.stdout.trim();
    expect(trimmed.startsWith("{")).toBe(true);
    const artifact = JSON.parse(trimmed);
    expect(artifact.kind).toBe("core-artifact");
  }, 30_000);
});
