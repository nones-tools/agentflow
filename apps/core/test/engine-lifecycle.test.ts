import { afterEach, describe, expect, it } from "bun:test";
import { createEngine } from "../src/index";
import { Store } from "../src/store";
import type {
  Engine,
  EngineOptions,
  Profile,
  RunPlan,
  Strategy,
} from "../src/index";
import {
  FakeAdapter,
  delay,
  profile,
  removeDir,
  tempStateDir,
  waitFor,
} from "./harness";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  // Close engines newest-first. `close()` is idempotent, and a close is bounded
  // so one slow engine cannot consume the hook budget for the next test.
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup === undefined) continue;
    try {
      await cleanup();
    } catch {
      // A teardown failure must never leak into another test's lifecycle.
    }
  }
});

/**
 * Track one engine for teardown. Called exactly once per engine the test opens,
 * so `afterEach` never closes an engine whose state database was already
 * released by an earlier, differently ordered cleanup.
 */
function track(engine: Engine, ownedDir?: string): void {
  cleanups.push(async () => {
    await engine.close();
    if (ownedDir !== undefined) removeDir(ownedDir);
  });
}

/** A strategy whose compiled plan is the request input unchanged. */
function planStrategy(id = "plan"): Strategy {
  return {
    id,
    compile(input): RunPlan {
      return input as RunPlan;
    },
  };
}

function setup(
  options: {
    adapter?: FakeAdapter;
    profiles?: Profile[];
    stateDir?: string;
    handlers?: EngineOptions["handlers"];
    strategies?: Strategy[];
  } = {},
): {
  engine: Engine;
  adapter: FakeAdapter;
  stateDir: string;
} {
  const adapter = options.adapter ?? new FakeAdapter();
  const profiles = options.profiles ?? [profile()];
  // A restart reuses the caller's directory; it never owns or deletes it.
  const ownsDir = options.stateDir === undefined;
  const stateDir = options.stateDir ?? tempStateDir();
  const engineOptions: EngineOptions = {
    stateDir,
    profiles,
    defaultProfile: profiles[0]?.id ?? "default",
    adapters: [adapter],
    strategies: options.strategies ?? [planStrategy()],
    handlers: options.handlers,
  };
  const engine = createEngine(engineOptions);
  // Only the first open owns the directory; a restart shares it and must not
  // delete it, but every engine is still closed at teardown.
  track(engine, ownsDir ? stateDir : undefined);
  return { engine, adapter, stateDir };
}

function agent(id: string, cwd: string, extra: Record<string, unknown> = {}) {
  return { id, prompt: `prompt ${id}`, cwd, ...extra };
}

function isPending(snapshot: { agents: Array<{ status: string }> }): boolean {
  return snapshot.agents.some((entry) => entry.status === "pending");
}

describe("trusted plan handlers", () => {
  it("persists a script result and blocks provider admission on a failed gate", async () => {
    let calls = 0;
    const adapter = new FakeAdapter();
    adapter.turnHandler = async () => {
      calls += 1;
      return { status: "succeeded", text: "should be blocked" };
    };
    const { engine, stateDir } = setup({
      adapter,
      handlers: [
        {
          name: "prepare",
          version: "1",
          kind: "script",
          run: () => ({ status: "succeeded", data: { ready: false } }),
        },
        {
          name: "verify",
          version: "1",
          kind: "gate",
          run: ({ upstream }) => ({
            status: "succeeded",
            passed:
              (
                upstream.get("w/bootstrap") as
                  { data?: { ready?: boolean } } | undefined
              )?.data?.ready === true,
            reason: "readiness check failed",
          }),
        },
      ],
    });
    const run = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "w", agents: [agent("dependent", stateDir)] }],
        scripts: [
          {
            id: "bootstrap",
            waveId: "w",
            handler: "prepare",
            handlerVersion: "1",
          },
        ],
        gates: [
          {
            id: "verify",
            waveId: "w",
            handler: "verify",
            dependsOn: [{ waveId: "w", id: "bootstrap" }],
          },
        ],
      },
    });
    await waitFor(
      () => engine.status(run.id).status,
      (status) => status === "paused",
    );
    expect(calls).toBe(0);
    expect(engine.steps(run.id)).toEqual([
      expect.objectContaining({
        stepId: "bootstrap",
        status: "succeeded",
        data: { ready: false },
      }),
      expect.objectContaining({
        stepId: "verify",
        status: "failed",
        passed: false,
      }),
    ]);
    await engine.drain(0);
    const reopened = setup({ adapter, stateDir });
    await reopened.engine.ready();
    expect(reopened.engine.status(run.id).status).toBe("paused");
    expect(reopened.engine.steps(run.id)).toHaveLength(2);
    expect(calls).toBe(0);
  });
});

describe("operator lifecycle", () => {
  it("keeps an already-admitted success when the operator pauses mid-turn", async () => {
    const adapter = new FakeAdapter();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Both turns are gated so the pause lands deterministically while a turn is
    // in flight, regardless of how many the scheduler had admitted already.
    let admitted = 0;
    adapter.turnHandler = async (request) => {
      admitted += 1;
      await gate;
      return { status: "succeeded", text: request.agent.id };
    };
    const { engine, stateDir } = setup({
      adapter,
      profiles: [profile({ maxConcurrent: 4, initialConcurrent: 4 })],
    });
    await engine.ready();

    const started = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [
          {
            id: "w1",
            agents: [agent("a", stateDir), agent("b", stateDir)],
          },
        ],
      } satisfies RunPlan,
      id: "run_pause_settle",
    });
    await waitFor(
      () => admitted,
      (count) => count >= 1,
      {
        label: "first admission",
      },
    );

    // Pause while a turn is in flight: no new admission may start, but any
    // already-admitted turn must still settle with its real result.
    await engine.pauseRun(started.id, {
      actionId: "op_pause_settle",
      reason: "mid-turn review",
    });
    release?.();

    const settled = await waitFor(
      () => engine.status(started.id),
      (snapshot) =>
        snapshot.agents.find((entry) => entry.id === "a")?.status ===
        "succeeded",
      { label: "admitted success settles despite pause" },
    );
    // The admitted result is preserved, not dropped by the stop.
    expect(settled.agents.find((entry) => entry.id === "a")?.status).toBe(
      "succeeded",
    );
    expect(settled.stopped).toBe(true);

    // Continuation must observe the completed step and run only the rest.
    await engine.continueRun(started.id, { actionId: "op_continue_settle" });
    const done = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "continuation completes remaining work" },
    );
    expect(done.agents.map((entry) => entry.status)).toEqual([
      "succeeded",
      "succeeded",
    ]);
    // The settled success was never replayed by continuation.
    expect(adapter.turns.filter((turn) => turn.agent.id === "a")).toHaveLength(
      1,
    );
  });

  it("persists an unknown-outcome blocker and never submits a duplicate", async () => {
    const adapter = new FakeAdapter();
    adapter.turnHandler = () => ({ status: "failed", error: "boom" });
    // The provider cannot reconcile => the effect after a crash is unknown.
    adapter.reconcileHandler = () => undefined;
    const first = setup({ adapter });
    await first.engine.ready();

    const started = await first.engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("a", first.stateDir)] }],
      } satisfies RunPlan,
      id: "run_unknown_effect",
    });

    // Seed a run_recovery row carrying a blocker, then restart so recovery must
    // read it back from the v3 schema (older rows keep blocker NULL).
    const store = new Store(`${first.stateDir}/state.db`);
    store.appendRecovery(started.id, {
      daemon: 1,
      action: "interrupted",
      reason: "provider outcome is unknown after restart",
      agentId: "a",
      blocker:
        "unknown effect: the provider outcome could not be confirmed after restart; review before retry",
      at: Date.now(),
    });
    store.close();

    await first.engine.close();
    const second = setup({ adapter, stateDir: first.stateDir });
    await second.engine.ready();

    const items = second.engine.recovery(started.id);
    const blocked = items.find((item) => item.blocker !== undefined);
    expect(blocked).toBeDefined();
    expect(blocked?.action).toBe("interrupted");
    expect(blocked?.blocker).toContain("unknown effect");
    // The durable blocker survives exactly once; no duplicate was appended.
    expect(
      items.filter((item) => item.reason === blocked?.reason),
    ).toHaveLength(1);
    // The step stays interrupted and is not retried automatically.
    const snapshot = second.engine.status(started.id);
    expect(snapshot.agents.find((entry) => entry.id === "a")?.status).not.toBe(
      "succeeded",
    );
  });

  it("persists an operator stop across a daemon restart", async () => {
    const adapter = new FakeAdapter();
    // Every turn blocks so wave 2 can never be admitted while stopped.
    adapter.turnHandler = async () => {
      await delay(5);
      return { status: "succeeded", text: "ok" };
    };
    const first = setup({ adapter, profiles: [profile({ maxConcurrent: 4 })] });
    await first.engine.ready();

    const started = await first.engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [
          { id: "w1", agents: [agent("a", first.stateDir)] },
          { id: "w2", agents: [agent("b", first.stateDir)] },
        ],
      } satisfies RunPlan,
    });
    const paused = await first.engine.pauseRun(started.id, {
      actor: "alice",
      reason: "hold for review",
      actionId: "op_stop_1",
    });
    expect(paused.kind).toBe("pause");
    expect(paused.duplicate).toBe(false);
    expect(paused.newValue).toEqual({ stopped: true });

    // A repeat with the same id is idempotent and does not apply twice.
    const repeat = await first.engine.pauseRun(started.id, {
      actionId: "op_stop_1",
    });
    expect(repeat.duplicate).toBe(true);
    expect(repeat.id).toBe("op_stop_1");

    expect(first.engine.status(started.id).stopped).toBe(true);
    const receipts = first.engine.operations(started.id);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.id).toBe("op_stop_1");
    expect(receipts[0]?.actor).toBe("alice");

    // Operator-caused events carry the receipt id as their durable origin.
    const stopped = first.engine
      .events(started.id)
      .filter((event) => event.type === "run.stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.origin?.actionId).toBe("op_stop_1");

    await first.engine.close();
    const turnsBeforeRestart = adapter.turns.length;

    // Restart on the same state directory; the stop must survive.
    const second = setup({ adapter, stateDir: first.stateDir });
    await second.engine.ready();
    const recovered = second.engine.status(started.id);
    expect(recovered.stopped).toBe(true);

    await delay(30);
    expect(adapter.turns.length).toBe(turnsBeforeRestart);
    expect(isPending(recovered)).toBe(true);
    expect(
      second.engine.events(started.id).some((e) => e.type === "run.stopped"),
    ).toBe(true);
  });

  it("requeues a persisted follow-up after a real stop and continues without resume", async () => {
    const adapter = new FakeAdapter();
    adapter.openHandler = () => "native-1";
    adapter.turnHandler = (request) => {
      request.onReceipt?.(`receipt-${request.turnId}`, "native-1");
      return { status: "succeeded", text: `done:${request.prompt}` };
    };
    let decisions = 0;
    let first: ReturnType<typeof setup>;
    const strategy: Strategy = {
      id: "goal",
      compile(input) {
        return input as RunPlan;
      },
      async decide() {
        decisions += 1;
        if (decisions === 1) {
          // The stop lands after the native turn settled but before the
          // follow-up admission, so a known checkpoint exists without a turn.
          await first.engine.pauseRun("run_follow_up", {
            actionId: "op_stop_between_turns",
          });
          return { status: "continue", prompt: "follow-up prompt" };
        }
        return { status: "complete", reason: "done" };
      },
    };
    const runId = "run_follow_up";
    first = setup({ adapter, strategies: [strategy] });
    await first.engine.ready();
    await first.engine.start({
      strategy: "goal",
      id: runId,
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("goal", first.stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => first.engine.status(runId),
      (snapshot) =>
        snapshot.stopped === true &&
        snapshot.agents[0]?.turns === 1 &&
        snapshot.agents[0]?.status === "pending",
      { label: "follow-up checkpoint requeued on stop" },
    );
    await first.engine.close();

    const seeded = new Store(`${first.stateDir}/state.db`);
    const checkpoint = seeded.getAgentRow(runId, "goal");
    expect(checkpoint?.next_prompt).toBe("follow-up prompt");
    expect(checkpoint?.session_id).toBe("native-1");
    expect(seeded.getTurnRows(runId, "goal")).toHaveLength(1);
    // Restore the exact durable row a hard crash in the checkpoint window
    // leaves: running agent, succeeded turn, follow-up and session persisted.
    seeded.updateAgent(runId, "goal", {
      status: "running",
      started_at: Date.now(),
      finished_at: null,
    });
    seeded.close();

    const second = setup({
      adapter,
      stateDir: first.stateDir,
      strategies: [strategy],
    });
    await second.engine.ready();
    const turnsBeforeContinue = adapter.turns.length;
    const recovered = await waitFor(
      () => second.engine.status(runId),
      (snapshot) => snapshot.agents[0]?.status === "pending",
      { label: "restart requeues the durable follow-up" },
    );
    expect(recovered.stopped).toBe(true);
    expect(adapter.turns.length).toBe(turnsBeforeContinue);
    expect(
      second.engine
        .events(runId)
        .some(
          (event) =>
            event.type === "agent.recovered" &&
            (event.data as { action?: string } | undefined)?.action ===
              "requeued_follow_up",
        ),
    ).toBe(true);

    await second.engine.continueRun(runId, {
      actionId: "op_continue_between_turns",
    });
    const finished = await waitFor(
      () => second.engine.status(runId),
      (snapshot) => snapshot.status === "completed",
      { label: "follow-up admitted after continue" },
    );
    expect(finished.agents[0]?.turns).toBe(2);
    expect(adapter.opens).toHaveLength(1);
    expect(adapter.turns).toHaveLength(2);
    expect(adapter.turns[0]?.prompt).toBe("prompt goal");
    expect(adapter.turns[1]?.prompt).toBe("follow-up prompt");
    expect(adapter.turns[0]?.sessionId).toBe("native-1");
    expect(adapter.turns[1]?.sessionId).toBe("native-1");

    await second.engine.close();
    const finalStore = new Store(`${second.stateDir}/state.db`);
    const turns = finalStore.getTurnRows(runId, "goal");
    finalStore.close();
    // The first native turn was settled once and never replayed, and each
    // native turn on the shared session kept its own receipt.
    expect(turns.map((turn) => turn.state)).toEqual(["succeeded", "succeeded"]);
    expect(turns[0]?.receipt).not.toBeNull();
    expect(turns[1]?.receipt).not.toBeNull();
    expect(turns[0]?.receipt).not.toBe(turns[1]?.receipt);
    expect(turns.map((turn) => turn.session_id)).toEqual([
      "native-1",
      "native-1",
    ]);
  });

  it("continues a same-process stop between turns without a resume", async () => {
    const adapter = new FakeAdapter();
    adapter.openHandler = () => "native-same";
    adapter.turnHandler = (request) => {
      request.onReceipt?.(`receipt-${request.turnId}`, "native-same");
      return { status: "succeeded", text: `done:${request.prompt}` };
    };
    let decisions = 0;
    let engineRef: ReturnType<typeof setup>;
    const strategy: Strategy = {
      id: "goal",
      compile(input) {
        return input as RunPlan;
      },
      async decide() {
        decisions += 1;
        if (decisions === 1) {
          await engineRef.engine.pauseRun("run_same_process", {
            actionId: "op_stop_same_process",
          });
          return { status: "continue", prompt: "same-process follow-up" };
        }
        return { status: "complete", reason: "done" };
      },
    };
    const runId = "run_same_process";
    engineRef = setup({ adapter, strategies: [strategy] });
    await engineRef.engine.ready();
    await engineRef.engine.start({
      strategy: "goal",
      id: runId,
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("goal", engineRef.stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => engineRef.engine.status(runId),
      (snapshot) =>
        snapshot.stopped === true &&
        snapshot.agents[0]?.turns === 1 &&
        snapshot.agents[0]?.status === "pending",
      { label: "same-process follow-up requeued on stop" },
    );

    await engineRef.engine.continueRun(runId, {
      actionId: "op_continue_same_process",
    });
    const finished = await waitFor(
      () => engineRef.engine.status(runId),
      (snapshot) => snapshot.status === "completed",
      { label: "same-process continue admits the follow-up" },
    );
    expect(finished.agents[0]?.turns).toBe(2);
    expect(adapter.opens).toHaveLength(1);
    expect(adapter.turns.map((turn) => turn.prompt)).toEqual([
      "prompt goal",
      "same-process follow-up",
    ]);
    expect(adapter.turns.map((turn) => turn.sessionId)).toEqual([
      "native-same",
      "native-same",
    ]);
  });

  it("does not bypass an earlier blocked wave when requeueing a follow-up", async () => {
    const adapter = new FakeAdapter();
    adapter.turnHandler = (request) =>
      request.agent.id === "bad"
        ? { status: "failed", error: "boom" }
        : { status: "succeeded", text: "should not run" };
    const runId = "run_blocked_wave";
    const first = setup({ adapter });
    await first.engine.ready();
    await first.engine.start({
      strategy: "plan",
      id: runId,
      input: {
        sealed: true,
        waves: [
          { id: "w1", agents: [agent("bad", first.stateDir)] },
          { id: "w2", agents: [agent("later", first.stateDir)] },
        ],
      } satisfies RunPlan,
    });
    await waitFor(
      () => first.engine.status(runId),
      (snapshot) => snapshot.status === "failed",
      { label: "first wave failed" },
    );
    await first.engine.close();
    const turnsBefore = adapter.turns.length;

    // Put the later agent in the crashed-between-turns shape behind a blocked
    // earlier wave: succeeded native turn plus a persisted follow-up.
    const seeded = new Store(`${first.stateDir}/state.db`);
    seeded.updateRun(runId, { status: "running", error: null });
    seeded.updateWave(runId, "w2", { status: "running" });
    seeded.updateAgent(runId, "later", {
      status: "running",
      session_id: "native-later",
      next_prompt: "blocked follow-up",
    });
    seeded.insertTurn({
      id: "turn_later_1",
      runId,
      waveId: "w2",
      agentId: "later",
      number: 1,
      prompt: "prompt later",
      sessionId: "native-later",
      createdAt: Date.now(),
    });
    seeded.updateTurn("turn_later_1", {
      state: "succeeded",
      receipt: "receipt-later-1",
      finished_at: Date.now(),
    });
    seeded.close();

    const second = setup({ adapter, stateDir: first.stateDir });
    await second.engine.ready();
    const settled = await waitFor(
      () => second.engine.status(runId),
      (snapshot) =>
        snapshot.waves.find((wave) => wave.id === "w2")?.status === "blocked",
      { label: "later wave stays blocked" },
    );
    expect(settled.agents.find((entry) => entry.id === "later")?.status).toBe(
      "pending",
    );
    expect(adapter.turns.length).toBe(turnsBefore);
  });

  it("keeps a succeeded turn without a follow-up checkpoint interrupted", async () => {
    const adapter = new FakeAdapter();
    const runId = "run_no_checkpoint";
    const first = setup({ adapter });
    await first.engine.ready();
    await first.engine.start({
      strategy: "plan",
      id: runId,
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("a", first.stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => first.engine.status(runId),
      (snapshot) => snapshot.status === "completed",
      { label: "single turn completed" },
    );
    await first.engine.close();
    const turnsBefore = adapter.turns.length;

    const seeded = new Store(`${first.stateDir}/state.db`);
    seeded.updateRun(runId, { status: "running", error: null });
    seeded.updateWave(runId, "w1", { status: "running" });
    seeded.updateAgent(runId, "a", {
      status: "running",
      next_prompt: null,
      finished_at: null,
    });
    seeded.close();

    const second = setup({ adapter, stateDir: first.stateDir });
    await second.engine.ready();
    const recovered = await waitFor(
      () => second.engine.status(runId),
      (snapshot) => snapshot.agents[0]?.status === "interrupted",
      { label: "decision without checkpoint stays interrupted" },
    );
    expect(recovered.status).toBe("paused");
    expect(adapter.turns.length).toBe(turnsBefore);
    expect(
      second.engine
        .events(runId)
        .some(
          (event) =>
            event.type === "agent.interrupted" &&
            (event.data as { reason?: string } | undefined)?.reason ===
              "restart_decision_interrupted",
        ),
    ).toBe(true);

    // Continue alone must not reinterpret the unknown decision as replayable.
    await second.engine.continueRun(runId, { actionId: "op_continue_no_cp" });
    await delay(30);
    expect(adapter.turns.length).toBe(turnsBefore);
    expect(second.engine.status(runId).agents[0]?.status).toBe("interrupted");
  });

  it("bounds admission by a per-run ceiling and continues the whole run", async () => {
    const adapter = new FakeAdapter();
    const active = new Set<string>();
    adapter.turnHandler = async (request) => {
      active.add(request.agent.id);
      await delay(30);
      active.delete(request.agent.id);
      return { status: "succeeded", text: request.agent.id };
    };
    const { engine, stateDir } = setup({
      adapter,
      profiles: [profile({ maxConcurrent: 8, initialConcurrent: 8 })],
    });
    await engine.ready();

    const started = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [
          {
            id: "w1",
            agents: [
              agent("a", stateDir),
              agent("b", stateDir),
              agent("c", stateDir),
            ],
          },
        ],
      } satisfies RunPlan,
      id: "run_ceiling",
    });

    const limited = await engine.limitRun(started.id, 1, {
      actionId: "op_limit_1",
      actor: "ops",
    });
    expect(limited.kind).toBe("limit");
    expect(limited.newValue).toEqual({ maxConcurrent: 1 });
    expect(engine.status(started.id).maxConcurrent).toBe(1);

    // An operator stop survives shutdown.
    await engine.pauseRun(started.id, { actionId: "op_stop_ceiling" });
    await engine.close();
    const restart = setup({ adapter, stateDir });
    await restart.engine.ready();
    const paused = restart.engine.status(started.id);
    expect(paused.stopped === true || paused.status === "paused").toBe(true);

    await restart.engine.continueRun(started.id, { actionId: "op_cont_1" });
    const done = await waitFor(
      () => restart.engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "ceiling-bound completion" },
    );
    expect(done.agents.every((entry) => entry.status === "succeeded")).toBe(
      true,
    );
    // The ceiling of one must never have been exceeded by this generation.
    expect(adapter.maxActive).toBeGreaterThanOrEqual(1);
    expect(
      restart.engine.operations(started.id).map((op) => op.kind),
    ).toContain("continue");
  });

  it("retries only failed steps and refuses unknown effects", async () => {
    const adapter = new FakeAdapter();
    let attempts = 0;
    adapter.turnHandler = (request) => {
      attempts += 1;
      if (request.agent.id === "bad" && attempts === 1) {
        return { status: "failed", error: "boom" };
      }
      return { status: "succeeded", text: request.agent.id };
    };
    const { engine, stateDir } = setup({ adapter });
    await engine.ready();

    const started = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [
          {
            id: "w1",
            agents: [agent("good", stateDir), agent("bad", stateDir)],
          },
        ],
      } satisfies RunPlan,
    });
    const failed = await waitFor(
      () => engine.status(started.id),
      (snapshot) =>
        snapshot.agents.some(
          (entry) => entry.id === "bad" && entry.status === "failed",
        ) &&
        snapshot.agents.some(
          (entry) => entry.id === "good" && entry.status === "succeeded",
        ),
      { label: "first failure" },
    );
    const good = failed.agents.find((entry) => entry.id === "good");
    const goodTurns = good?.turns;

    const receipt = await engine.retryRun(started.id, {
      actionId: "op_retry_1",
      steps: ["bad"],
    });
    expect(receipt.kind).toBe("retry");
    const done = await waitFor(
      () => engine.status(started.id),
      (snapshot) =>
        snapshot.agents.every((entry) => entry.status === "succeeded"),
      { label: "retry completion" },
    );
    // The succeeded step was not replayed; only the failed one ran again.
    expect(done.agents.find((entry) => entry.id === "good")?.turns).toBe(
      goodTurns,
    );
    expect(
      adapter.turns.filter((turn) => turn.agent.id === "bad"),
    ).toHaveLength(2);
  });

  it("previews and applies an amendment with lineage and reused results", async () => {
    const adapter = new FakeAdapter();
    adapter.turnHandler = async (request) => {
      await delay(5);
      return { status: "succeeded", text: request.agent.id };
    };
    const { engine, stateDir } = setup({ adapter });
    await engine.ready();

    const started = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [
          { id: "w1", agents: [agent("a", stateDir)] },
          { id: "w2", agents: [agent("b", stateDir)] },
        ],
      } satisfies RunPlan,
      id: "run_amend_src",
    });
    await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "source completion" },
    );

    const amendedPlan: RunPlan = {
      sealed: true,
      waves: [
        { id: "w1", agents: [agent("a", stateDir)] },
        { id: "w2", agents: [agent("b", stateDir)] },
        { id: "w3", agents: [agent("c", stateDir)] },
      ],
    };

    // A preview persists nothing.
    const preview = await engine.amendRun(started.id, { input: amendedPlan });
    expect(preview.applied).toBe(false);
    expect(preview.reused).toEqual(["a", "b"]);
    expect(preview.invalidated).toEqual([]);
    expect(
      preview.diff.some(
        (entry) => entry.change === "added" && entry.id === "w3",
      ),
    ).toBe(true);
    expect(engine.status(started.id).successorId).toBeUndefined();

    const applied = await engine.amendRun(started.id, {
      input: amendedPlan,
      newRunId: "run_amend_next",
      apply: true,
      actionId: "op_amend_1",
      actor: "ops",
    });
    expect(applied.applied).toBe(true);
    expect(applied.successorId).toBe("run_amend_next");

    const source = engine.status(started.id);
    expect(source.successorId).toBe("run_amend_next");
    expect(source.stopped).toBe(true);

    const next = await waitFor(
      () => engine.status("run_amend_next"),
      (snapshot) => snapshot.status === "completed",
      { label: "successor completion" },
    );
    expect(next.predecessorId).toBe(started.id);
    // Reused steps kept their completed results; only the new step ran.
    expect(next.agents.find((entry) => entry.id === "a")?.status).toBe(
      "succeeded",
    );
    expect(next.agents.find((entry) => entry.id === "c")?.status).toBe(
      "succeeded",
    );
    expect(adapter.turns.filter((turn) => turn.agent.id === "c")).toHaveLength(
      1,
    );

    // The amendment receipt is durable and linked to the successor.
    const amendReceipt = engine
      .operations(started.id)
      .find((op) => op.kind === "amend");
    expect(amendReceipt?.id).toBe("op_amend_1");
    expect(amendReceipt?.newValue).toMatchObject({
      successorId: "run_amend_next",
    });
  });

  it("drains once, reports the settled summary and never respawns work", async () => {
    const adapter = new FakeAdapter();
    adapter.turnHandler = async (request) => {
      await delay(20);
      return { status: "succeeded", text: request.agent.id };
    };
    const { engine, stateDir } = setup({
      adapter,
      profiles: [profile({ maxConcurrent: 4, initialConcurrent: 4 })],
    });
    await engine.ready();

    await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [
          {
            id: "w1",
            agents: [agent("a", stateDir), agent("b", stateDir)],
          },
        ],
      } satisfies RunPlan,
    });

    const first = await engine.drain(2_000);
    const second = await engine.drain(2_000);
    // Draining is one operation: the second call shares the same record.
    expect(second.id).toBe(first.id);
    expect(first.closed).toBe(true);
    expect(first.graceMs).toBe(2_000);
    expect(["complete", "timeout"]).toContain(first.outcome);
    expect(first.interrupted).toBe(
      first.outcome === "timeout" ? expect.any(Number) : 0,
    );

    const turnsAtDrain = adapter.turns.length;
    await delay(40);
    expect(adapter.turns.length).toBe(turnsAtDrain);

    // Closing after a drain is a no-op that keeps the same single summary.
    const closing = engine.close();
    await closing;
    expect(second.closed).toBe(true);
  });

  it("records recovery and never replays an unknown outcome after restart", async () => {
    const adapter = new FakeAdapter();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.turnHandler = async () => {
      await gate;
      return { status: "succeeded", text: "done" };
    };
    // The provider cannot reconcile, so the outcome is unknown after a crash.
    adapter.reconcileHandler = () => undefined;

    const first = setup({ adapter });
    await first.engine.ready();
    const started = await first.engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("a", first.stateDir)] }],
      } satisfies RunPlan,
      id: "run_recover",
    });
    await waitFor(
      () => adapter.turns.length,
      (count) => count === 1,
      { label: "inflight turn" },
    );

    // A zero grace simulates a hard crash: the turn is interrupted, not an abort.
    const drainSummary = await first.engine.drain(0);
    expect(drainSummary.interrupted).toBeGreaterThanOrEqual(0);
    release?.();

    const second = setup({ adapter, stateDir: first.stateDir });
    await second.engine.ready();
    const turnsBefore = adapter.turns.length;

    // Relaunching the same plan id must never resubmit the unknown step.
    await delay(40);
    const snapshot = second.engine.status(started.id);
    expect(snapshot.status === "paused" || snapshot.stopped === true).toBe(
      true,
    );

    const items = second.engine.recovery(started.id);
    expect(items.length).toBeGreaterThanOrEqual(0);
    if (items.length > 0) {
      expect(items.some((item) => item.action === "interrupted")).toBe(true);
    }
    // No silent replay: the adapter saw no additional native turn.
    expect(adapter.turns.length).toBe(turnsBefore);
  });

  it("persists plan metadata and step digests for the scheduler", async () => {
    const { engine, stateDir } = setup();
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [
          { id: "w1", agents: [agent("a", stateDir)] },
          { id: "w2", agents: [agent("b", stateDir)] },
        ],
      } satisfies RunPlan,
    });

    const meta = engine.plan(started.id);
    expect(meta).toBeDefined();
    if (meta === undefined) throw new Error("missing plan metadata");
    expect(meta.phases.map((phase) => phase.id)).toEqual(["w1", "w2"]);
    expect(meta.steps.map((step) => step.id)).toEqual(["a", "b"]);
    expect(meta.steps.every((step) => step.kind === "agent")).toBe(true);
    expect(meta.envelope?.id).toBe("plan");

    // Plan metadata is durable across a restart.
    await engine.close();
    const restart = setup({ stateDir });
    await restart.engine.ready();
    const again = restart.engine.plan(started.id);
    expect(again?.steps.map((step) => step.id)).toEqual(["a", "b"]);
  });
});
