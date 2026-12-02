import { afterEach, describe, expect, it } from "bun:test";
import { createEngine, AgentFlowError } from "../src/index";
import type { Engine, RunPlan, Strategy, TurnDecision } from "../src/index";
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
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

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
    strategies?: Strategy[];
    profiles?: ReturnType<typeof profile>[];
    defaultProfile?: string;
    quota?: {
      rampAfterSuccesses?: number;
      maxRateLimitRetries?: number;
      cooldownMinMs?: number;
      cooldownMaxMs?: number;
    };
  } = {},
): {
  engine: Engine;
  adapter: FakeAdapter;
  stateDir: string;
} {
  const adapter = options.adapter ?? new FakeAdapter();
  const strategies = options.strategies ?? [planStrategy()];
  const profiles = options.profiles ?? [profile()];
  const stateDir = tempStateDir();
  const engine = createEngine({
    stateDir,
    profiles,
    defaultProfile: options.defaultProfile ?? profiles[0]?.id ?? "default",
    adapters: [adapter],
    strategies,
    ...(options.quota === undefined ? {} : { quota: options.quota }),
  });
  cleanups.push(async () => {
    await engine.close();
    removeDir(stateDir);
  });
  return { engine, adapter, stateDir };
}

function agent(id: string, cwd: string, extra: Record<string, unknown> = {}) {
  return { id, prompt: `prompt ${id}`, cwd, ...extra };
}

describe("scheduler", () => {
  it("runs wave agents in parallel and seals after dependent waves", async () => {
    const { engine, adapter, stateDir } = setup({
      profiles: [profile({ maxConcurrent: 4, initialConcurrent: 4 })],
    });
    adapter.turnHandler = async (request) => {
      await delay(25);
      return { status: "succeeded", text: request.agent.id };
    };
    await engine.ready();
    const plan: RunPlan = {
      sealed: true,
      waves: [
        {
          id: "w1",
          agents: [agent("a", stateDir), agent("b", stateDir)],
        },
        { id: "w2", agents: [agent("c", stateDir)] },
      ],
    };
    const started = await engine.start({ strategy: "plan", input: plan });
    expect(started.id).toBeString();
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "completed workflow" },
    );

    expect(final.waves.map((wave) => wave.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(final.agents).toHaveLength(3);
    for (const entry of final.agents) {
      expect(entry.status).toBe("succeeded");
      expect(entry.session).toBeString();
      expect(entry.turns).toBe(1);
    }
    expect(adapter.turns).toHaveLength(3);
    expect(adapter.maxActive).toBeGreaterThanOrEqual(2);
    expect(new Set(adapter.turns.map((turn) => turn.sessionId)).size).toBe(3);

    const events = engine.events(started.id);
    expect(events.map((event) => event.seq)).toEqual(
      [...events.map((event) => event.seq)].sort((left, right) => left - right),
    );
    expect(events.some((event) => event.type === "wave.completed")).toBe(true);
    expect(events.some((event) => event.type === "run.completed")).toBe(true);
  });

  it("keeps an unsealed drained queue idle and supports append", async () => {
    const { engine, stateDir } = setup();
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "idle",
      { label: "idle run" },
    );

    await engine.append(started.id, {
      waves: [{ id: "w2", agents: [agent("b", stateDir)] }],
    });
    const idle = await waitFor(
      () => engine.status(started.id),
      (snapshot) =>
        snapshot.status === "idle" &&
        snapshot.waves.every((wave) => wave.status === "completed"),
      { label: "appended wave" },
    );
    expect(idle.waves).toHaveLength(2);
    expect(idle.agents).toHaveLength(2);

    await expect(
      engine.append(started.id, {
        waves: [{ id: "w1", agents: [agent("c", stateDir)] }],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const sealed = await engine.seal(started.id);
    expect(sealed.sealed).toBe(true);
    await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "sealed completion" },
    );
    await expect(
      engine.append(started.id, {
        waves: [{ id: "w3", agents: [agent("d", stateDir)] }],
      }),
    ).rejects.toMatchObject({ code: "sealed" });
  });

  it("appends agents to an active wave atomically", async () => {
    const { engine, adapter, stateDir } = setup({
      profiles: [profile({ maxConcurrent: 4, initialConcurrent: 4 })],
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.turnHandler = async (request) => {
      if (request.agent.id === "a") await gate;
      return { status: "succeeded", text: request.agent.id };
    };
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => adapter.turns.length,
      (count) => count === 1,
      {
        label: "first turn",
      },
    );

    await engine.append(started.id, {
      waves: [{ id: "w1", agents: [agent("b", stateDir)] }],
    });
    release?.();
    const idle = await waitFor(
      () => engine.status(started.id),
      (snapshot) =>
        snapshot.status === "idle" &&
        snapshot.agents.every((entry) => entry.status === "succeeded"),
      { label: "active wave append" },
    );
    expect(idle.waves).toHaveLength(1);
    expect(idle.waves[0]?.agents.map((entry) => entry.id).sort()).toEqual([
      "a",
      "b",
    ]);
    expect(adapter.turns).toHaveLength(2);
  });

  it("runs strategy decisions against the same session and prompt", async () => {
    let decisions = 0;
    const strategy: Strategy = {
      id: "loop",
      compile(input) {
        return input as RunPlan;
      },
      decide(): TurnDecision {
        decisions += 1;
        if (decisions === 1) {
          return { status: "continue", prompt: "second prompt" };
        }
        return { status: "complete", reason: "done" };
      },
    };
    const { engine, adapter, stateDir } = setup({ strategies: [strategy] });
    await engine.ready();
    const started = await engine.start({
      strategy: "loop",
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("goal", stateDir)] }],
      } satisfies RunPlan,
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "decision loop" },
    );
    expect(adapter.turns).toHaveLength(2);
    expect(adapter.turns[0]?.sessionId).toBe(adapter.turns[1]?.sessionId);
    expect(adapter.turns[1]?.prompt).toBe("second prompt");
    expect(final.agents[0]?.turns).toBe(2);
    expect(final.agents[0]?.result?.reason).toBe("done");
  });

  it("blocks dependent waves after an agent failure", async () => {
    const { engine, adapter, stateDir } = setup();
    adapter.turnHandler = (request) =>
      request.agent.id === "bad"
        ? { status: "failed", error: "boom" }
        : { status: "succeeded", text: "ok" };
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [
          { id: "w1", agents: [agent("bad", stateDir)] },
          { id: "w2", agents: [agent("never", stateDir)] },
        ],
      } satisfies RunPlan,
    });
    const failed = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "failed",
      { label: "failed run" },
    );
    expect(failed.waves.map((wave) => wave.status)).toEqual([
      "failed",
      "blocked",
    ]);
    expect(adapter.turns).toHaveLength(1);
    expect(failed.agents[0]?.status).toBe("failed");
  });

  it("keeps cancellation final while a turn settles late", async () => {
    const { engine, adapter, stateDir } = setup();
    adapter.turnHandler = (request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
      });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => adapter.turns.length,
      (count) => count === 1,
      {
        label: "in-flight turn",
      },
    );
    const cancelled = await engine.cancel(started.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.agents[0]?.status).toBe("cancelled");
    await delay(50);
    const after = engine.status(started.id);
    expect(after.status).toBe("cancelled");
    expect(after.waves[0]?.status).toBe("cancelled");
    expect(adapter.cancels.length).toBeGreaterThanOrEqual(1);
    const limits = engine.limits();
    expect(limits.groups[0]?.active).toBe(0);
  });
});

describe("messages", () => {
  it("delivers steer and queued messages to the existing session", async () => {
    const { engine, adapter, stateDir } = setup();
    const source = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "source", agents: [agent("s", stateDir)] }],
      } satisfies RunPlan,
    });
    const target = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "target", agents: [agent("t", stateDir)] }],
      } satisfies RunPlan,
    });
    const settled = await waitFor(
      () => engine.status(target.id),
      (snapshot) => snapshot.status === "idle",
      { label: "target idle" },
    );
    await waitFor(
      () => engine.status(source.id),
      (snapshot) => snapshot.status === "idle",
      { label: "source idle" },
    );
    const session = settled.agents[0]?.session;
    expect(session).toBeString();

    const delivered = await engine.send(target.id, "t", {
      prompt: "steer now",
      fromRun: source.id,
      messageId: "msg-1",
    });
    expect(delivered.state).toBe("delivered");
    expect(delivered.receipt).toBe("receipt-msg-1");
    expect(adapter.sends).toHaveLength(1);
    expect(adapter.sends[0]?.sessionId).toBe(session);
    expect(adapter.sends[0]?.delivery).toBe("steer");

    const queued = await engine.send(target.id, "t", {
      prompt: "queued",
      delivery: "queue",
      messageId: "msg-2",
    });
    expect(queued.state).toBe("delivered");
    expect(adapter.sends[1]?.sessionId).toBe(session);
    expect(adapter.sends[1]?.delivery).toBe("queue");
  });

  it("reports capability failure for unsupported steer", async () => {
    const { engine, adapter, stateDir } = setup();
    adapter.sendHandler = () => {
      throw new AgentFlowError("capability", "steer is not supported");
    };
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    const idle = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "idle",
      { label: "idle before send" },
    );
    expect(idle.agents[0]?.session).toBeString();

    let caught: unknown;
    try {
      await engine.send(started.id, "a", { prompt: "steer", messageId: "m" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentFlowError);
    expect((caught as AgentFlowError).code).toBe("capability");
  });
});

describe("resume", () => {
  it("resumes a paused agent with feedback in the same session", async () => {
    let decisions = 0;
    const strategy: Strategy = {
      id: "goalish",
      compile(input) {
        return input as RunPlan;
      },
      decide(): TurnDecision {
        decisions += 1;
        if (decisions === 1) {
          return { status: "paused", reason: "needs input" };
        }
        return { status: "complete" };
      },
    };
    const { engine, adapter, stateDir } = setup({ strategies: [strategy] });
    await engine.ready();
    const started = await engine.start({
      strategy: "goalish",
      input: {
        waves: [{ id: "w1", agents: [agent("goal", stateDir)] }],
      } satisfies RunPlan,
    });
    const paused = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "paused",
      { label: "paused goal" },
    );
    const session = paused.agents[0]?.session;
    expect(paused.agents[0]?.status).toBe("paused");

    await engine.resume(started.id, "goal", { prompt: "operator feedback" });
    const idle = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "idle",
      { label: "resumed goal" },
    );
    expect(idle.agents[0]?.status).toBe("succeeded");
    expect(idle.agents[0]?.session).toBe(session);
    expect(adapter.turns[1]?.prompt).toBe("operator feedback");
    expect(adapter.turns[1]?.sessionId).toBe(adapter.turns[0]?.sessionId);
  });
});

describe("interim provider rate limits", () => {
  it("cools the shared group while a queued run waits, then recovers gradually", async () => {
    const { engine, adapter, stateDir } = setup({
      profiles: [
        profile({
          quotaGroup: "shared",
          initialConcurrent: 2,
          maxConcurrent: 2,
        }),
      ],
      quota: {
        rampAfterSuccesses: 1,
        maxRateLimitRetries: 1,
        cooldownMinMs: 20,
        cooldownMaxMs: 80,
      },
    });
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    adapter.turnHandler = async (request) => {
      if (request.agent.id === "first") {
        request.onEvent?.({
          type: "provider.rate_limit",
          data: { reason: "concurrency", retryAfterMs: 20 },
        });
        await firstGate;
        return { status: "succeeded", text: "first" };
      }
      return { status: "succeeded", text: "queued" };
    };
    await engine.ready();

    const firstRun = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "a", agents: [agent("first", stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => adapter.turns.length,
      (count) => count === 1,
      {
        label: "first turn admitted",
      },
    );
    await waitFor(
      () => engine.limits(),
      (limits) => {
        const group = limits.groups.find((entry) => entry.name === "shared");
        return (
          group?.cap === 1 &&
          group.cooldownUntil !== undefined &&
          group.cooldownUntil > Date.now()
        );
      },
      { label: "interim 429 applied" },
    );

    const queuedRun = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "b", agents: [agent("queued", stateDir)] }],
      } satisfies RunPlan,
    });
    await delay(80);
    expect(adapter.turns).toHaveLength(1);
    const whileActive = engine
      .limits()
      .groups.find((entry) => entry.name === "shared");
    expect(whileActive?.active).toBe(1);
    expect(whileActive?.cap).toBe(1);

    releaseFirst?.();
    await waitFor(
      () => engine.status(firstRun.id),
      (snapshot) => snapshot.status === "completed",
      { label: "first run completed" },
    );
    await waitFor(
      () => engine.status(queuedRun.id),
      (snapshot) => snapshot.status === "completed",
      { label: "queued run completed after recovery" },
    );
    expect(adapter.turns.map((turn) => turn.agent.id)).toEqual([
      "first",
      "queued",
    ]);

    const finalGroup = engine
      .limits()
      .groups.find((entry) => entry.name === "shared");
    expect(finalGroup?.cap).toBe(2);
    expect(finalGroup?.active).toBe(0);
    expect(finalGroup?.rateLimitStreak).toBe(0);

    const quotaEvents = engine
      .events(firstRun.id)
      .filter((event) => event.type === "quota.rate_limited");
    expect(quotaEvents).toHaveLength(1);
    expect(quotaEvents[0]?.data).toMatchObject({
      source: "provider_event",
      reason: "concurrency",
      cap: 1,
      terminal: false,
    });
  });

  it("does not count a repeated result-status 429 twice on one turn", async () => {
    const { engine, adapter, stateDir } = setup({
      profiles: [
        profile({
          quotaGroup: "double",
          initialConcurrent: 4,
          maxConcurrent: 4,
        }),
      ],
      quota: {
        rampAfterSuccesses: 10,
        maxRateLimitRetries: 1,
        cooldownMinMs: 5,
        cooldownMaxMs: 20,
      },
    });
    let firstTurn = true;
    adapter.turnHandler = (request) => {
      if (!firstTurn) return { status: "succeeded", text: "recovered" };
      firstTurn = false;
      request.onEvent?.({
        type: "provider.rate_limit",
        data: { reason: "concurrency", retryAfterMs: 5 },
      });
      return {
        status: "rate_limited",
        error: "concurrency 429",
        rateLimit: {
          reason: "concurrency",
          retryAfterMs: 5,
          safeToRetry: true,
        },
      };
    };
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "retry completion" },
    );
    expect(adapter.turns).toHaveLength(2);
    const group = engine
      .limits()
      .groups.find((entry) => entry.name === "double");
    expect(group?.cap).toBe(2);
    expect(group?.active).toBe(0);
    const quotaEvents = engine
      .events(started.id)
      .filter(
        (event) =>
          event.type === "quota.rate_limited" ||
          event.type === "quota.exhausted",
      );
    expect(quotaEvents).toHaveLength(1);
  });
});
