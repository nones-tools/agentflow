import { afterEach, describe, expect, it } from "bun:test";
import { createEngine } from "../src/index";
import type {
  Engine,
  EngineOptions,
  PlanHandler,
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

function track(engine: Engine, ownedDir?: string): void {
  cleanups.push(async () => {
    await engine.close();
    if (ownedDir !== undefined) removeDir(ownedDir);
  });
}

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
    profiles?: EngineOptions["profiles"];
    adapter?: FakeAdapter;
    stateDir?: string;
    handlers?: EngineOptions["handlers"];
  } = {},
): { engine: Engine; adapter: FakeAdapter; stateDir: string } {
  const adapter = options.adapter ?? new FakeAdapter();
  const ownsDir = options.stateDir === undefined;
  const stateDir = options.stateDir ?? tempStateDir();
  const profiles = options.profiles ?? [profile()];
  const engine = createEngine({
    stateDir,
    profiles,
    ...(profiles.length === 0 ? {} : { defaultProfile: profiles[0]?.id }),
    adapters: profiles.length === 0 ? [] : [adapter],
    strategies: [planStrategy()],
    handlers: options.handlers,
  });
  track(engine, ownsDir ? stateDir : undefined);
  return { engine, adapter, stateDir };
}

function agent(id: string, cwd: string) {
  return { id, prompt: `prompt ${id}`, cwd };
}

function handlers(seen: Array<Record<string, unknown>> = []): PlanHandler[] {
  return [
    {
      name: "record",
      version: "1",
      kind: "script",
      run: (context) => {
        seen.push({
          stepId: context.stepId,
          waveId: context.waveId,
          upstream: context.upstream,
        });
        return {
          status: "succeeded",
          data: {
            step: context.stepId,
            upstream: [...context.upstream.entries()].map(([key, value]) => ({
              key,
              value,
            })),
          },
        };
      },
    },
    {
      name: "verify",
      version: "1",
      kind: "gate",
      run: ({ upstream, dependsOn }) => {
        const first = dependsOn[0];
        const value =
          first === undefined
            ? undefined
            : upstream.get(`${first.waveId}/${first.id}`);
        return {
          status: "succeeded",
          passed: value !== undefined,
          reason: value === undefined ? "missing upstream output" : "observed",
        };
      },
    },
  ];
}

describe("reserved wave holes and dynamic append", () => {
  it("holds later waves, survives restart, then fills with dependent steps in order", async () => {
    const adapter = new FakeAdapter();
    adapter.turnHandler = (request) => ({
      status: "succeeded",
      text: `out:${request.agent.id}`,
    });
    const first = setup({ adapter, handlers: handlers() });

    const started = await first.engine.start({
      strategy: "plan",
      input: {
        waves: [
          { id: "probe", agents: [agent("a", first.stateDir)] },
          { id: "next", agents: [], hole: true },
          { id: "tail", agents: [agent("tail", first.stateDir)] },
        ],
        scripts: [
          {
            id: "probe-step",
            waveId: "probe",
            kind: "script",
            handler: "record",
            handlerVersion: "1",
          },
        ],
      } satisfies RunPlan,
      id: "run_hole_restart",
    });

    const held = await waitFor(
      () => first.engine.status(started.id),
      (snapshot) =>
        snapshot.waves.find((wave) => wave.id === "probe")?.status ===
          "completed" && snapshot.status === "idle",
      { label: "probe completed and hole holds the run" },
    );
    expect(held.waves.map((wave) => wave.id)).toEqual([
      "probe",
      "next",
      "tail",
    ]);
    const hole = held.waves.find((wave) => wave.id === "next");
    expect(hole?.hole).toBe(true);
    expect(hole?.status).toBe("pending");
    expect(held.waves.find((wave) => wave.id === "tail")?.status).toBe(
      "pending",
    );
    expect(held.waves[0]?.steps?.map((step) => step.stepId)).toEqual([
      "probe-step",
    ]);
    expect(adapter.turns.map((turn) => turn.agent.id)).toEqual(["a"]);

    // The reserved position is durable, not an in-memory wait.
    await first.engine.close();
    const turnsBeforeRestart = adapter.turns.length;
    const second = setup({
      adapter,
      stateDir: first.stateDir,
      handlers: handlers(),
    });
    await second.engine.ready();
    await delay(30);
    const recovered = second.engine.status(started.id);
    expect(recovered.waves.find((wave) => wave.id === "next")?.hole).toBe(true);
    expect(recovered.waves.find((wave) => wave.id === "tail")?.status).toBe(
      "pending",
    );
    expect(adapter.turns.length).toBe(turnsBeforeRestart);

    // Filling a hole is an explicit append with the same wave id and no hole
    // flag. The new script depends on an existing persisted script and agent;
    // the gate depends on the new script, and the second wave depends on the
    // first new script.
    await second.engine.append(started.id, {
      waves: [
        { id: "next", agents: [] },
        { id: "after", agents: [] },
      ],
      scripts: [
        {
          id: "derive",
          waveId: "next",
          kind: "script",
          handler: "record",
          handlerVersion: "1",
          dependsOn: [
            { waveId: "probe", id: "probe-step" },
            { waveId: "probe", id: "a" },
          ],
        },
        {
          id: "follow",
          waveId: "after",
          kind: "script",
          handler: "record",
          handlerVersion: "1",
          dependsOn: [{ waveId: "next", id: "derive" }],
        },
      ],
      gates: [
        {
          id: "check",
          waveId: "after",
          kind: "gate",
          handler: "verify",
          dependsOn: [{ waveId: "after", id: "follow" }],
        },
      ],
    });

    const completed = await waitFor(
      () => second.engine.status(started.id),
      (snapshot) =>
        snapshot.waves
          .filter((wave) =>
            ["probe", "next", "tail", "after"].includes(wave.id),
          )
          .every((wave) => wave.status === "completed"),
      { label: "resolved hole and appended waves complete" },
    );
    expect(completed.waves.map((wave) => wave.id)).toEqual([
      "probe",
      "next",
      "tail",
      "after",
    ]);
    expect(completed.waves.map((wave) => wave.index)).toEqual([0, 1, 2, 3]);
    const next = completed.waves.find((wave) => wave.id === "next");
    expect(next?.hole).toBeUndefined();
    expect(next?.steps?.map((step) => step.stepId)).toEqual(["derive"]);
    expect(next?.steps?.[0]?.data).toMatchObject({
      step: "derive",
      upstream: expect.arrayContaining([
        expect.objectContaining({ key: "probe/probe-step" }),
        expect.objectContaining({ key: "probe/a" }),
      ]),
    });
    const after = completed.waves.find((wave) => wave.id === "after");
    expect(after?.steps?.map((step) => step.stepId).sort()).toEqual([
      "check",
      "follow",
    ]);
    expect(after?.steps?.find((step) => step.stepId === "check")?.passed).toBe(
      true,
    );

    // Tail was admitted only after the hole resolved, and the new waves ran
    // after the previously persisted order.
    expect(adapter.turns.map((turn) => turn.agent.id)).toEqual(["a", "tail"]);

    const events = second.engine.events(started.id);
    const order = events
      .filter((event) =>
        [
          "wave.completed",
          "wave.started",
          "step.started",
          "step.succeeded",
        ].includes(event.type),
      )
      .map((event) =>
        event.type.startsWith("step.")
          ? `${event.type}:${(event.data as { stepId: string }).stepId}`
          : `${event.type}:${event.waveId}`,
      );
    const indexOf = (value: string) => order.indexOf(value);
    expect(indexOf("wave.completed:probe")).toBeLessThan(
      indexOf("wave.started:next"),
    );
    expect(indexOf("step.started:derive")).toBeLessThan(
      indexOf("step.started:follow"),
    );
    expect(indexOf("step.succeeded:follow")).toBeLessThan(
      indexOf("step.succeeded:check"),
    );
    expect(indexOf("wave.completed:next")).toBeLessThan(
      indexOf("wave.started:tail"),
    );
    expect(indexOf("wave.completed:tail")).toBeLessThan(
      indexOf("wave.started:after"),
    );

    // Every step event carries the exact attempt and its wave/step identity.
    const stepEvents = events.filter((event) => event.type.startsWith("step."));
    expect(stepEvents.length).toBeGreaterThan(0);
    for (const event of stepEvents) {
      const data = event.data as
        { attemptId?: unknown; stepId?: unknown; waveId?: unknown } | undefined;
      expect(typeof data?.attemptId).toBe("string");
      expect(typeof data?.stepId).toBe("string");
      expect(typeof data?.waveId).toBe("string");
      expect(event.waveId).toBe(data?.waveId as string);
    }
  });

  it("rejects sealing while a hole is open and rejects a sealed plan with one", async () => {
    const { engine, stateDir } = setup();
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [
          { id: "hole", agents: [], hole: true },
          { id: "work", agents: [agent("a", stateDir)] },
        ],
      } satisfies RunPlan,
      id: "run_hole_seal",
    });
    await waitFor(
      () => engine.status(started.id).status,
      (status) => status === "idle",
      { label: "hole holds the run idle" },
    );
    expect(engine.status(started.id).waves.at(-1)?.status).toBe("pending");
    await expect(engine.seal(started.id)).rejects.toThrow(/open reserved wave/);

    await expect(
      engine.start({
        strategy: "plan",
        input: {
          sealed: true,
          waves: [{ id: "hole", agents: [], hole: true }],
        } satisfies RunPlan,
      }),
    ).rejects.toThrow(/sealed plan cannot contain a reserved hole/);

    // A plain empty wave is not a hole: it completes immediately.
    const empty = await engine.start({
      strategy: "plan",
      input: {
        sealed: true,
        waves: [{ id: "plain", agents: [] }],
      } satisfies RunPlan,
      id: "run_plain_empty",
    });
    await waitFor(
      () => engine.status(empty.id).status,
      (status) => status === "completed",
      { label: "plain empty wave completes" },
    );
    expect(engine.status(empty.id).waves[0]?.hole).toBeUndefined();
  });

  it("keeps stop, continue and cancel semantics around an open hole", async () => {
    const adapter = new FakeAdapter();
    const { engine, stateDir } = setup({ adapter });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [
          { id: "hole", agents: [], hole: true },
          { id: "work", agents: [agent("a", stateDir)] },
        ],
      } satisfies RunPlan,
      id: "run_hole_operators",
    });
    await waitFor(
      () => engine.status(started.id).status,
      (status) => status === "idle",
      { label: "hole holds the run" },
    );

    await engine.pauseRun(started.id, { actionId: "op_hole_pause" });
    const stopped = engine.status(started.id);
    expect(stopped.stopped).toBe(true);
    expect(stopped.waves.at(-1)?.status).toBe("pending");

    await engine.continueRun(started.id, { actionId: "op_hole_continue" });
    const continued = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.stopped !== true && snapshot.status === "idle",
      { label: "continued run still waits on the hole" },
    );
    expect(continued.waves.at(-1)?.status).toBe("pending");
    expect(adapter.turns).toHaveLength(0);

    await engine.cancel(started.id);
    const cancelled = engine.status(started.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.waves.every((wave) => wave.status === "cancelled")).toBe(
      true,
    );
    expect(adapter.turns).toHaveLength(0);
  });

  it("validates append ordering, cycles, collisions and handler binding atomically", async () => {
    const { engine, stateDir } = setup({ handlers: handlers() });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [
          { id: "w1", agents: [agent("a", stateDir)] },
          { id: "slot", agents: [], hole: true },
        ],
      } satisfies RunPlan,
      id: "run_append_validation",
    });
    await waitFor(
      () => engine.status(started.id).waves[0]?.status,
      (status) => status === "completed",
      { label: "first wave completed" },
    );
    const before = engine.status(started.id);
    const waveCount = before.waves.length;
    const stepCount = engine.steps(started.id).length;

    // A dependency on a later wave is not an ordering the engine can honor.
    await expect(
      engine.append(started.id, {
        waves: [
          { id: "slot", agents: [] },
          { id: "later", agents: [] },
        ],
        scripts: [
          {
            id: "early",
            waveId: "slot",
            kind: "script",
            handler: "record",
            dependsOn: [{ waveId: "later", id: "late" }],
          },
          {
            id: "late",
            waveId: "later",
            kind: "script",
            handler: "record",
          },
        ],
        gates: [],
      }),
    ).rejects.toThrow(/before its admission/);

    await expect(
      engine.append(started.id, {
        waves: [{ id: "slot", agents: [] }],
        scripts: [
          {
            id: "a",
            waveId: "slot",
            kind: "script",
            handler: "record",
            dependsOn: [{ waveId: "slot", id: "b" }],
          },
          {
            id: "b",
            waveId: "slot",
            kind: "script",
            handler: "record",
            dependsOn: [{ waveId: "slot", id: "a" }],
          },
        ],
      }),
    ).rejects.toThrow(/cycle/);

    await expect(
      engine.append(started.id, {
        waves: [{ id: "slot", agents: [agent("same", stateDir)] }],
        scripts: [
          {
            id: "same",
            waveId: "slot",
            kind: "script",
            handler: "record",
          },
        ],
      }),
    ).rejects.toThrow(/collides with an agent id/);

    await expect(
      engine.append(started.id, {
        waves: [{ id: "slot", agents: [] }],
        scripts: [
          { id: "one", waveId: "slot", kind: "script", handler: "record" },
          {
            id: "two",
            waveId: "slot",
            kind: "script",
            handler: "not-registered",
          },
        ],
      }),
    ).rejects.toThrow(/no trusted script handler named not-registered/);

    // Every rejection above is atomic: no wave or step was written.
    const after = engine.status(started.id);
    expect(after.waves).toHaveLength(waveCount);
    expect(after.waves.find((wave) => wave.id === "slot")?.hole).toBe(true);
    expect(engine.steps(started.id)).toHaveLength(stepCount);
  });
});

describe("profile-free handler-only execution", () => {
  it("runs scripts and gates with no profiles and no provider adapter", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const { engine } = setup({ profiles: [], handlers: handlers(seen) });
    await engine.ready();

    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "only", agents: [] }],
        scripts: [
          {
            id: "probe",
            waveId: "only",
            kind: "script",
            handler: "record",
            handlerVersion: "1",
          },
        ],
        gates: [
          {
            id: "check",
            waveId: "only",
            kind: "gate",
            handler: "verify",
            dependsOn: [{ waveId: "only", id: "probe" }],
          },
        ],
      } satisfies RunPlan,
      id: "run_profile_free",
    });
    const completed = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.waves[0]?.status === "completed",
      { label: "handler-only run completes without profiles" },
    );
    expect(completed.profile).toBeUndefined();
    expect(completed.adapter).toBe("none");
    expect(completed.waves[0]?.steps?.map((step) => step.status)).toEqual([
      "succeeded",
      "succeeded",
    ]);
    expect(seen).toHaveLength(1);

    // A handler-only append also stays profile-free.
    await engine.append(started.id, {
      waves: [{ id: "next", agents: [] }],
      scripts: [
        {
          id: "again",
          waveId: "next",
          kind: "script",
          handler: "record",
          dependsOn: [{ waveId: "only", id: "probe" }],
        },
      ],
    });
    await waitFor(
      () => engine.status(started.id).waves.at(-1)?.status,
      (status) => status === "completed",
      { label: "appended handler-only wave completes" },
    );
    expect(engine.steps(started.id)).toHaveLength(3);
  });

  it("still requires a profile when the plan has an agent step", async () => {
    const { engine, stateDir } = setup({ profiles: [] });
    await engine.ready();
    await expect(
      engine.start({
        strategy: "plan",
        input: {
          waves: [{ id: "w", agents: [agent("a", stateDir)] }],
        } satisfies RunPlan,
      }),
    ).rejects.toThrow(/no profile selected/);
  });
});
