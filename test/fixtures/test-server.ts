#!/usr/bin/env bun
/**
 * Standalone deterministic daemon for the optional real-CLI tests.
 *
 * The product CLI does not start a daemon for `run`; it connects to an existing
 * core server socket. This fixture composes `@nones/agentflow-core` with a local
 * test-only provider adapter and the workflow/goal strategies, then calls core
 * `serve`. It performs no model, network, global-config or Git work.
 */
import { serve } from "@nones/agentflow-core";

type JsonRecord = Record<string, unknown>;

function requiredEnv(name: string): string {
  const value = Bun.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

const stateDir = requiredEnv("AGENTFLOW_TEST_SERVER_STATE_DIR");
const socketPath = requiredEnv("AGENTFLOW_TEST_SERVER_SOCKET");
const readyFile = requiredEnv("AGENTFLOW_TEST_SERVER_READY");

let sessionCounter = 0;

const adapter = {
  id: "test-adapter",
  async open(_agent: JsonRecord, _profile: JsonRecord): Promise<string> {
    sessionCounter += 1;
    return `test-session-${sessionCounter}`;
  },
  async turn(request: {
    prompt: string;
    sessionId: string;
  }): Promise<JsonRecord> {
    await Bun.sleep(5);
    return {
      status: "succeeded",
      text: `synthetic ok: ${request.prompt}`,
      artifacts: {
        report: {
          kind: "core-artifact",
          prompt: request.prompt,
          sessionId: request.sessionId,
        },
        summary: { prompt: request.prompt },
        note: `synthetic note: ${request.prompt}`,
      },
    };
  },
  async send(): Promise<{ receipt: string }> {
    return { receipt: "test-receipt" };
  },
  async cancel(): Promise<void> {
    // Deterministic turns finish immediately.
  },
  async doctor(): Promise<JsonRecord> {
    return { ok: true, adapter: "test-adapter" };
  },
};

const workflowStrategy = {
  id: "workflow",
  singleAdapter: true,
  compile(input: unknown) {
    const plan = input as { waves?: unknown[]; artifacts?: unknown[] };
    if (!plan || !Array.isArray(plan.waves)) {
      throw new Error("workflow input must be a RunPlan with a waves array");
    }
    return { waves: plan.waves, artifacts: plan.artifacts ?? [] };
  },
};

const goalStrategy = {
  id: "goal",
  singleAdapter: true,
  compile(input: unknown) {
    const request = input as { agent?: JsonRecord };
    if (!request || !request.agent) {
      throw new Error("goal input must include an agent");
    }
    return {
      // The deterministic goal strategy needs one native turn. Sealing the
      // plan lets the harness observe the terminal completed state without
      // relying on the product goal loop.
      waves: [{ id: "goal-wave", agents: [request.agent] }],
      sealed: true,
    };
  },
  decide() {
    return { status: "complete" };
  },
};

const profiles = [
  {
    id: "test-profile",
    adapter: "test-adapter",
    settings: {},
    model: "test/model",
    quotaGroup: "test",
    maxConcurrent: 1,
    initialConcurrent: 1,
    startsPerSecond: 10,
  },
];

const composition = {
  stateDir,
  profiles,
  defaultProfile: "test-profile",
  adapters: [adapter],
  strategies: [workflowStrategy, goalStrategy],
};

async function main(): Promise<void> {
  const serving = await serve({ socketPath, ...composition });

  await Bun.write(
    readyFile,
    `${JSON.stringify({ pid: process.pid, socketPath, stateDir })}\n`,
    { createPath: false },
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await serving.close();
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
