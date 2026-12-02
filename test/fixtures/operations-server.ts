#!/usr/bin/env bun
/**
 * Standalone operations daemon for `test/e2e/workflow-operations.test.ts`.
 *
 * It composes `@nones/agentflow-core` with a deterministic *synthetic provider*
 * and the workflow strategy. No model, network, global config, credential or
 * Git access happens here. Every durable root (state dir, control dir, socket)
 * is supplied by the caller so a test can restart the daemon against the same
 * SQLite database and the same Unix socket.
 *
 * Self-hosted lifecycle: this file is the *host process*, so SIGTERM and
 * SIGINT go through the same bounded drain the product daemon must expose:
 * `serving.drain(graceMs)` instead of an abrupt abort. `AGENTFLOW_OPS_SIGKILL=1`
 * skips that wiring on purpose so a test can deliver an abrupt SIGKILL and let
 * the next generation recover. All waiting is bounded by `AGENTFLOW_OPS_GRACE_MS`.
 *
 * Provider semantics (the "native" side of an admission):
 * - `open` names a session `synthetic-session-<n>`; `n` also becomes the agent
 *   tag so the provider can tell which step a session belongs to.
 * - `turn` calls `onReceipt("synthetic-receipt-<turnId>")` and appends one
 *   invocation line `{ event: "turn.submitted", ... }` to the control JSONL
 *   *before* it waits. The provider invocation log therefore proves whether a
 *   submission happened, independent of AgentFlow's own tables.
 * - a prompt containing `SLOW:` finishes after `AGENTFLOW_OPS_SLOW_MS` (an
 *   intentionally long finish), `FAIL:` returns `status: "failed"`.
 * - `reconcile` answers the durable admission row: succeeded when it finds a
 *   matching `turn.submitted` line, `undefined` otherwise. It never resubmits.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { serve } from "@nones/agentflow-core";

type JsonRecord = Record<string, unknown>;

function requiredEnv(name: string): string {
  const value = Bun.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function numberEnv(name: string, fallback: number): number {
  const raw = Bun.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const stateDir = requiredEnv("AGENTFLOW_OPS_STATE_DIR");
const controlDir = requiredEnv("AGENTFLOW_OPS_CONTROL_DIR");
const socketPath = requiredEnv("AGENTFLOW_OPS_SOCKET");
const readyFile = requiredEnv("AGENTFLOW_OPS_READY");
const configPath = requiredEnv("AGENTFLOW_OPS_CONFIG");
const invocationLog = path.join(controlDir, "provider-invocations.jsonl");
const graceMs = numberEnv("AGENTFLOW_OPS_GRACE_MS", 1_500);
const slowMs = numberEnv("AGENTFLOW_OPS_SLOW_MS", 7_000);
const killOnSignal = Bun.env.AGENTFLOW_OPS_SIGKILL === "1";

mkdirSync(controlDir, { recursive: true, mode: 0o700 });

/** Append one authoritative provider-side record; never throws to the engine. */
function record(event: JsonRecord): void {
  try {
    appendFileSync(
      invocationLog,
      `${JSON.stringify({ pid: process.pid, at: Date.now(), ...event })}\n`,
    );
  } catch {
    // A provider that cannot record its own invocation is not this fixture's job.
  }
}

function parseJsonl(text: string): JsonRecord[] {
  const rows: JsonRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (value !== null && typeof value === "object") {
        rows.push(value as JsonRecord);
      }
    } catch {
      // A torn final line is not evidence.
    }
  }
  return rows;
}

async function invocationsFor(turnId: string): Promise<JsonRecord[]> {
  let text = "";
  try {
    text = await Bun.file(invocationLog).text();
  } catch {
    return [];
  }
  return parseJsonl(text).filter((row) => row.turnId === turnId);
}

function sessionTag(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9_.-]/g, "_");
}

let sessionCounter = 0;

const adapter = {
  id: "synthetic-operations",
  async open(agent: JsonRecord): Promise<string> {
    sessionCounter += 1;
    return `synthetic-session-${sessionCounter}-${sessionTag(
      String(agent.id ?? "agent"),
    )}`;
  },
  async turn(request: {
    sessionId: string;
    turnId: string;
    agent: JsonRecord;
    prompt: string;
    signal?: AbortSignal;
    onReceipt?: (receipt: string) => void;
  }): Promise<JsonRecord> {
    const receipt = `synthetic-receipt-${request.turnId}`;
    if (!request.prompt.includes("UNKNOWN:")) request.onReceipt?.(receipt);
    record({
      event: "turn.submitted",
      turnId: request.turnId,
      agentId: request.agent.id,
      sessionId: request.sessionId,
      receipt,
      prompt: request.prompt,
    });

    const shouldFail = request.prompt.includes("FAIL:");
    if (!shouldFail && request.prompt.includes("SLOW:")) {
      await waitOrAbort(slowMs, request.signal);
      record({ event: "turn.finished", turnId: request.turnId, slow: true });
    } else {
      await Bun.sleep(2);
      record({ event: "turn.finished", turnId: request.turnId });
    }

    if (shouldFail) {
      return {
        status: "failed",
        error: "synthetic deterministic failure",
      };
    }
    return {
      status: "succeeded",
      text: `synthetic ok: ${request.prompt}`,
      artifacts: {
        summary: { prompt: request.prompt, sessionId: request.sessionId },
      },
    };
  },
  /**
   * Reconcile a durable admission row. Returns a terminal outcome only when the
   * provider itself recorded the submission; a missing log line stays unknown so
   * the engine keeps the turn interrupted. It never calls `turn`.
   */
  async reconcile(request: {
    sessionId: string;
    turnId: string;
    receipt?: string;
  }): Promise<JsonRecord | undefined> {
    const rows = await invocationsFor(request.turnId);
    const submitted = rows.find((row) => row.event === "turn.submitted");
    if (submitted === undefined || request.receipt !== submitted.receipt) {
      record({
        event: "turn.reconcile",
        turnId: request.turnId,
        sessionId: request.sessionId,
        outcome: "unknown",
      });
      return undefined;
    }
    const finished = rows.find((row) => row.event === "turn.finished");
    record({
      event: "turn.reconcile",
      turnId: request.turnId,
      sessionId: request.sessionId,
      outcome: finished === undefined ? "in_flight" : "succeeded",
    });
    if (finished === undefined) {
      return {
        status: "interrupted",
        error: "synthetic provider still owns this turn; not resubmitted",
      };
    }
    return {
      status: "succeeded",
      text: "synthetic reconciled outcome",
      artifacts: { summary: { reconciled: true } },
    };
  },
  async send(): Promise<{ receipt: string }> {
    return { receipt: "synthetic-send-receipt" };
  },
  async cancel(): Promise<void> {
    // Synthetic turns stop on their abort signal, not on a cancel call.
  },
  async doctor(): Promise<JsonRecord> {
    return { ok: true, adapter: "synthetic-operations" };
  },
};

async function waitOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    await Bun.sleep(ms);
    return;
  }
  await new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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

const profiles = [
  {
    id: "synthetic-profile",
    adapter: "synthetic-operations",
    settings: {},
    model: "synthetic/model",
    quotaGroup: "synthetic",
    maxConcurrent: 4,
    initialConcurrent: 4,
    startsPerSecond: 50,
  },
];

const composition = {
  stateDir,
  profiles,
  defaultProfile: "synthetic-profile",
  adapters: [adapter],
  strategies: [workflowStrategy],
};

async function main(): Promise<void> {
  const serving = await serve({ socketPath, ...composition });
  // The daemon and every CLI call must agree on one isolated JSON config (no
  // user home, no credentials, no real endpoint). Writing it here keeps the
  // profile that the engine actually uses and the profile the CLI validates in
  // the same place.
  await Bun.write(
    configPath,
    `${JSON.stringify(
      {
        stateDir,
        socket: socketPath,
        defaultProfile: "synthetic-profile",
        profiles: {
          "synthetic-profile": {
            adapter: "synthetic-operations",
            endpoint: "http://127.0.0.1:1",
            model: "synthetic/model",
            quotaGroup: "synthetic",
            maxConcurrent: 4,
            initialConcurrent: 4,
            startsPerSecond: 50,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  record({ event: "daemon.ready" });
  await Bun.write(
    readyFile,
    `${JSON.stringify({ pid: process.pid, socketPath, stateDir, graceMs })}\n`,
  );

  if (killOnSignal) {
    // Abrupt-loss mode: no drain handler runs. The next generation recovers.
    return;
  }

  let draining = false;
  const drain = async (signal: string) => {
    if (draining) return;
    draining = true;
    record({ event: "daemon.drain", signal, graceMs });
    if (typeof serving.drain !== "function") {
      // Explicit, durable prerequisite failure: the host drain contract is the
      // exact operation this suite exercises. Do not fall back to `close()`,
      // which is the abrupt path and would make a broken drain look drained.
      record({
        event: "daemon.drain_error",
        message:
          "ServeHandle.drain(graceMs) is required for graceful SIGTERM acceptance",
      });
      process.exit(2);
    }
    try {
      // The returned report is the daemon's own durable summary; it is the
      // evidence for "settled vs interrupted" and belongs in the log.
      const report = await serving.drain({ graceMs });
      record({ event: "daemon.drained", data: report });
    } catch (error) {
      record({
        event: "daemon.drain_error",
        message: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    } finally {
      process.exit();
    }
  };
  process.once("SIGTERM", () => void drain("SIGTERM"));
  process.once("SIGINT", () => void drain("SIGINT"));
}

main().catch((error) => {
  record({
    event: "daemon.main_error",
    message: error instanceof Error ? error.message : String(error),
  });
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
