import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  AgentFlowError,
  Store,
  createEngine,
  type AgentDefaults,
  type AgentSpec,
  type Engine,
  type EngineOptions,
  type RunPlan,
  type Strategy,
} from "../src/index";
import { applyAgentDefaults } from "../src/validation";
import {
  FakeAdapter,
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
    stateDir?: string;
    profiles?: ReturnType<typeof profile>[];
    agentDefaults?: AgentDefaults;
    subagents?: Record<string, AgentDefaults>;
  } = {},
): { engine: Engine; adapter: FakeAdapter; stateDir: string } {
  const adapter = options.adapter ?? new FakeAdapter();
  const profiles = options.profiles ?? [profile({ model: "profile/model" })];
  const stateDir = options.stateDir ?? tempStateDir();
  const engineOptions: EngineOptions = {
    stateDir,
    profiles,
    defaultProfile: profiles[0]?.id ?? "default",
    adapters: [adapter],
    strategies: [planStrategy()],
    ...(options.agentDefaults === undefined
      ? {}
      : { agentDefaults: options.agentDefaults }),
    ...(options.subagents === undefined
      ? {}
      : { subagents: options.subagents }),
  };
  const engine = createEngine(engineOptions);
  cleanups.push(async () => {
    await engine.close();
    if (options.stateDir === undefined) removeDir(stateDir);
  });
  return { engine, adapter, stateDir };
}

function agent(id: string, cwd: string, extra: Record<string, unknown> = {}) {
  return { id, prompt: `prompt ${id}`, cwd, ...extra };
}

function storedSpecs(stateDir: string, runId: string): AgentSpec[] {
  const store = new Store(join(stateDir, "state.db"));
  try {
    return store
      .getAgentRows(runId)
      .map((row) => JSON.parse(row.spec_json) as AgentSpec);
  } finally {
    store.close();
  }
}

describe("agent default resolution", () => {
  const profiles = new Map([
    ["main", profile({ id: "main", adapter: "fake", model: "profile/model" })],
    [
      "heavy",
      profile({ id: "heavy", adapter: "fake", model: "heavy/profile-model" }),
    ],
  ]);
  const runProfile = profiles.get("main") as ReturnType<typeof profile>;

  it("merges defaults, the selected preset and explicit fields in order", () => {
    const spec: AgentSpec = {
      id: "a",
      prompt: "p",
      cwd: "/tmp",
      preset: "reviewer",
      settings: {
        contextFiles: ["/explicit.md"],
        nested: { explicit: true },
      },
    };
    const resolved = applyAgentDefaults(spec, {
      agentDefaults: {
        profile: "main",
        model: "defaults/model",
        settings: {
          skillDirectories: ["/defaults-skills"],
          contextFiles: ["/defaults.md"],
          nested: { base: true, explicit: false },
        },
      },
      subagents: {
        reviewer: {
          profile: "heavy",
          model: "review/model",
          settings: {
            contextFiles: ["/preset.md"],
            nested: { preset: true, explicit: false },
          },
        },
      },
      profiles,
      runProfile,
    });
    expect(resolved.profile).toBe("heavy");
    expect(resolved.model).toBe("review/model");
    expect(resolved.settings).toEqual({
      skillDirectories: ["/defaults-skills"],
      // The preset replaces the whole list; the explicit agent list wins.
      contextFiles: ["/explicit.md"],
      nested: { base: true, preset: true, explicit: true },
    });
    // The input spec is never mutated.
    expect(spec.settings).toEqual({
      contextFiles: ["/explicit.md"],
      nested: { explicit: true },
    });

    const explicit = applyAgentDefaults(
      { ...spec, model: "script/model", profile: "main" },
      {
        agentDefaults: { model: "defaults/model" },
        subagents: { reviewer: { model: "review/model" } },
        profiles,
        runProfile,
      },
    );
    expect(explicit.profile).toBe("main");
    expect(explicit.model).toBe("script/model");
  });

  it("orders model as agent > preset > profile > agentDefaults", () => {
    const bare = { id: "a", prompt: "p", cwd: "/tmp" };
    const noModel = new Map([
      ["main", profile({ id: "main", adapter: "fake" })],
    ]);
    const noModelProfile = noModel.get("main") as ReturnType<typeof profile>;

    // Nothing is selected: the profile model is left for the provider and is
    // never coerced into the spec.
    expect(
      applyAgentDefaults(bare, { profiles, runProfile }).model,
    ).toBeUndefined();

    // A configured profile model beats the generic agentDefaults fallback.
    expect(
      applyAgentDefaults(bare, {
        agentDefaults: { model: "defaults/model" },
        profiles,
        runProfile,
      }).model,
    ).toBeUndefined();

    // Without a profile model the generic default applies.
    expect(
      applyAgentDefaults(bare, {
        agentDefaults: { model: "defaults/model" },
        profiles: noModel,
        runProfile: noModelProfile,
      }).model,
    ).toBe("defaults/model");

    // A named preset model beats the configured profile model.
    expect(
      applyAgentDefaults(
        { ...bare, preset: "fast" },
        {
          agentDefaults: { model: "defaults/model" },
          subagents: { fast: { model: "preset/model" } },
          profiles,
          runProfile,
        },
      ).model,
    ).toBe("preset/model");

    // Object-form settings.model stays untouched and blocks lower fallbacks.
    const objectModel = applyAgentDefaults(
      {
        ...bare,
        settings: { model: { providerID: "provider", modelID: "model" } },
      },
      {
        agentDefaults: { model: "defaults/model" },
        profiles,
        runProfile,
      },
    );
    expect(objectModel.model).toBeUndefined();
    expect(objectModel.settings?.model).toEqual({
      providerID: "provider",
      modelID: "model",
    });
  });

  it("keeps a generic settings.model from outranking the profile model", () => {
    const bare = { id: "a", prompt: "p", cwd: "/tmp" };
    const objectDefaults = applyAgentDefaults(bare, {
      agentDefaults: {
        settings: {
          model: { providerID: "generic", modelID: "generic" },
          retries: 1,
        },
      },
      profiles,
      runProfile,
    });
    // The profile has a model, so the generic settings model must not survive
    // where a provider would read it as an explicit agent setting.
    expect(objectDefaults.model).toBeUndefined();
    expect(objectDefaults.settings).toEqual({ retries: 1 });

    const stringDefaults = applyAgentDefaults(bare, {
      agentDefaults: { settings: { model: "generic/model" } },
      profiles,
      runProfile,
    });
    expect(stringDefaults.model).toBeUndefined();
    expect(stringDefaults.settings).toBeUndefined();

    // A selected preset's object model is kept whole, never mixed with the
    // generic object model.
    const presetObject = applyAgentDefaults(
      { ...bare, preset: "alt" },
      {
        agentDefaults: {
          settings: { model: { providerID: "generic", modelID: "generic" } },
        },
        subagents: {
          alt: {
            settings: { model: { providerID: "preset", modelID: "one" } },
          },
        },
        profiles,
        runProfile,
      },
    );
    expect(presetObject.settings?.model).toEqual({
      providerID: "preset",
      modelID: "one",
    });

    // An explicit agent settings model always stays intact.
    const explicit = applyAgentDefaults(
      { ...bare, settings: { model: { providerID: "agent", modelID: "two" } } },
      {
        agentDefaults: { settings: { model: "generic/model" } },
        profiles,
        runProfile,
      },
    );
    expect(explicit.settings?.model).toEqual({
      providerID: "agent",
      modelID: "two",
    });
  });

  it("rejects unknown presets and profiles with a clear error", () => {
    expect(() =>
      applyAgentDefaults(
        { id: "a", prompt: "p", cwd: "/tmp", preset: "missing" },
        { subagents: { known: {} }, profiles, runProfile },
      ),
    ).toThrow(/preset "missing" is not configured.*known/u);
    // A preset named like a prototype member is still missing, not inherited.
    for (const name of ["toString", "constructor", "__proto__"]) {
      expect(() =>
        applyAgentDefaults(
          { id: "a", prompt: "p", cwd: "/tmp", preset: name },
          { subagents: { known: {} }, profiles, runProfile },
        ),
      ).toThrow(/is not configured/u);
    }

    expect(() =>
      applyAgentDefaults(
        { id: "a", prompt: "p", cwd: "/tmp" },
        { agentDefaults: { profile: "missing" }, profiles, runProfile },
      ),
    ).toThrow(/profile "missing" is not configured/u);
  });

  it("persists effective specs for start, append and amend", async () => {
    const { engine, stateDir } = setup({
      profiles: [
        profile({ id: "main", model: "profile/model" }),
        profile({ id: "heavy", model: "heavy/model" }),
      ],
      agentDefaults: { settings: { retries: 2, nested: { base: true } } },
      subagents: {
        reviewer: {
          profile: "heavy",
          model: "review/model",
          settings: { reviewer: true, nested: { preset: true } },
        },
      },
    });
    await engine.ready();

    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [
          {
            id: "w1",
            agents: [
              agent("plain", stateDir),
              agent("reviewed", stateDir, { preset: "reviewer" }),
              agent("explicit", stateDir, {
                model: "script/model",
                settings: { retries: 9 },
              }),
            ],
          },
        ],
      } satisfies RunPlan,
    });
    await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.waves.every((wave) => wave.status === "completed"),
      { label: "completed wave" },
    );
    let specs = storedSpecs(stateDir, started.id);
    const plain = specs.find((spec) => spec.id === "plain");
    // The profile model is not copied into the spec; the provider resolves it.
    expect(plain?.model).toBeUndefined();
    expect(plain?.settings).toEqual({ retries: 2, nested: { base: true } });
    const reviewed = specs.find((spec) => spec.id === "reviewed");
    expect(reviewed?.profile).toBe("heavy");
    expect(reviewed?.model).toBe("review/model");
    expect(reviewed?.settings).toEqual({
      retries: 2,
      reviewer: true,
      nested: { base: true, preset: true },
    });
    const explicit = specs.find((spec) => spec.id === "explicit");
    expect(explicit?.model).toBe("script/model");
    expect(explicit?.settings).toEqual({
      retries: 9,
      nested: { base: true },
    });

    await engine.append(started.id, {
      waves: [{ id: "w2", agents: [agent("appended", stateDir)] }],
    });
    specs = storedSpecs(stateDir, started.id);
    expect(specs.find((spec) => spec.id === "appended")?.model).toBeUndefined();
    expect(specs.find((spec) => spec.id === "appended")?.settings).toEqual({
      retries: 2,
      nested: { base: true },
    });

    const amended = await engine.amendRun(started.id, {
      input: {
        waves: [{ id: "w1", agents: [agent("amended", stateDir)] }],
      } satisfies RunPlan,
      apply: true,
    });
    expect(amended.successorId).toBeString();
    specs = storedSpecs(stateDir, amended.successorId as string);
    expect(specs.find((spec) => spec.id === "amended")?.model).toBeUndefined();
    expect(specs.find((spec) => spec.id === "amended")?.settings).toEqual({
      retries: 2,
      nested: { base: true },
    });
  });

  it("invalidates retained results when an amendment changes effective defaults", async () => {
    const { engine, stateDir } = setup({
      subagents: {
        alternate: {
          model: "alternate/model",
          settings: { mode: "alternate" },
        },
      },
    });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    await waitFor(
      () => engine.status(started.id).agents[0]?.status,
      (status) => status === "succeeded",
      { label: "completed agent" },
    );

    const changed = await engine.amendRun(started.id, {
      input: {
        waves: [
          { id: "w1", agents: [agent("a", stateDir, { preset: "alternate" })] },
        ],
      } satisfies RunPlan,
    });
    expect(changed.reused).toEqual([]);
    expect(changed.diff.find((entry) => entry.id === "a")?.keep).toBe(false);

    const unchanged = await engine.amendRun(started.id, {
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    expect(unchanged.reused).toEqual(["a"]);
    expect(unchanged.diff.find((entry) => entry.id === "a")?.keep).toBe(true);
  });

  it("invalidates retained results when the profile model changes", async () => {
    const first = setup({
      profiles: [profile({ id: "main", model: "model/one" })],
    });
    await first.engine.ready();
    const started = await first.engine.start({
      strategy: "plan",
      input: {
        waves: [
          {
            id: "w1",
            agents: [agent("a", first.stateDir, { profile: "main" })],
          },
        ],
      } satisfies RunPlan,
    });
    await waitFor(
      () => first.engine.status(started.id).agents[0]?.status,
      (status) => status === "succeeded",
      { label: "completed agent" },
    );
    await first.engine.close();

    // Same profile ID, different configured model.
    const second = setup({
      stateDir: first.stateDir,
      profiles: [profile({ id: "main", model: "model/two" })],
    });
    await second.engine.ready();
    const preview = await second.engine.amendRun(started.id, {
      input: {
        waves: [
          {
            id: "w1",
            agents: [agent("a", first.stateDir, { profile: "main" })],
          },
        ],
      } satisfies RunPlan,
    });
    expect(preview.reused).toEqual([]);
    expect(preview.diff.find((entry) => entry.id === "a")?.keep).toBe(false);
  });

  it("rejects an unknown preset on append and amend", async () => {
    const { engine, stateDir } = setup();
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: {
        waves: [{ id: "w1", agents: [agent("a", stateDir)] }],
      } satisfies RunPlan,
    });
    await expect(
      engine.append(started.id, {
        waves: [
          { id: "w2", agents: [agent("b", stateDir, { preset: "missing" })] },
        ],
      }),
    ).rejects.toThrow(AgentFlowError);
    await expect(
      engine.append(started.id, {
        waves: [
          { id: "w2", agents: [agent("b", stateDir, { preset: "missing" })] },
        ],
      }),
    ).rejects.toThrow(/preset "missing" is not configured/u);

    await expect(
      engine.amendRun(started.id, {
        input: {
          waves: [
            { id: "w1", agents: [agent("c", stateDir, { preset: "missing" })] },
          ],
        } satisfies RunPlan,
        apply: true,
      }),
    ).rejects.toThrow(/preset "missing" is not configured/u);
  });

  it("does not reapply defaults to persisted specs during recovery", async () => {
    const adapter = new FakeAdapter();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.turnHandler = async (request) => {
      if (request.agent.id === "a") await gate;
      return { status: "succeeded", text: request.agent.id };
    };
    const first = setup({
      adapter,
      profiles: [profile()],
      agentDefaults: {
        model: "first/default-model",
        settings: { generation: "first" },
      },
    });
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
    await waitFor(
      () => adapter.turns.length,
      (count) => count >= 1,
      { label: "first admission" },
    );
    await first.engine.pauseRun(started.id, { actionId: "op_pause_defaults" });
    release?.();
    await waitFor(
      () =>
        first.engine.status(started.id).agents.find((entry) => entry.id === "a")
          ?.status,
      (status) => status === "succeeded",
      { label: "wave one settles" },
    );
    await first.engine.close();

    // A new generation has different defaults; recovery must use the specs the
    // first generation persisted instead of applying the new ones.
    const secondAdapter = new FakeAdapter();
    const second = setup({
      adapter: secondAdapter,
      stateDir: first.stateDir,
      profiles: [profile()],
      agentDefaults: {
        model: "second/default-model",
        settings: { generation: "second" },
      },
    });
    await second.engine.ready();
    await second.engine.continueRun(started.id, { actionId: "op_continue" });
    await waitFor(
      () => second.engine.status(started.id),
      (snapshot) => snapshot.status === "completed",
      { label: "recovered completion" },
    );

    const opened = secondAdapter.opens.find((spec) => spec.id === "b");
    expect(opened?.model).toBe("first/default-model");
    expect(opened?.settings).toEqual({ generation: "first" });
    const persisted = storedSpecs(first.stateDir, started.id).find(
      (spec) => spec.id === "b",
    );
    expect(persisted?.model).toBe("first/default-model");
  });
});

describe("engine options validation", () => {
  it("rejects malformed defaults and presets that name unknown profiles", () => {
    const stateDir = tempStateDir();
    cleanups.push(() => removeDir(stateDir));
    expect(() =>
      createEngine({
        stateDir,
        profiles: [profile()],
        adapters: [new FakeAdapter()],
        strategies: [planStrategy()],
        agentDefaults: { model: "m", extra: true } as never,
      }),
    ).toThrow(/agentDefaults\.extra/u);
    expect(() =>
      createEngine({
        stateDir,
        profiles: [profile()],
        adapters: [new FakeAdapter()],
        strategies: [planStrategy()],
        subagents: { reviewer: { profile: "missing" } },
      }),
    ).toThrow(/subagent preset reviewer selects profile missing/u);
  });
});
