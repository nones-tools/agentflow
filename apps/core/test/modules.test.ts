import { afterEach, describe, expect, it } from "bun:test";
import {
  createEngine,
  createModuleBroker,
  MODULE_TOOL_MAX_RESULT_CHARS,
  moduleResultPrompt,
  parseModuleToolReply,
  AgentFlowError,
  type AgentFlowModule,
  type Engine,
  type ModuleToolResult,
  type RunPlan,
  type Strategy,
} from "../src/index";
import { FakeAdapter, removeDir, tempStateDir, waitFor } from "./harness";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
});

function planStrategy(): Strategy {
  return {
    id: "plan",
    compile(input): RunPlan {
      return input as RunPlan;
    },
  };
}

function moduleWith(
  handler: AgentFlowModule["operations"][number]["handler"],
  overrides: Partial<AgentFlowModule> = {},
): AgentFlowModule {
  return {
    id: "demo",
    instructions: "Demo module instructions only.",
    operations: [{ name: "demo.ping", handler }],
    permissions: [{ action: "shell", resource: "never", effect: "deny" }],
    ...overrides,
  };
}

function setup(
  modules?: AgentFlowModule[],
  moduleCallLimit?: number,
): {
  engine: Engine;
  adapter: FakeAdapter;
  stateDir: string;
} {
  const adapter = new FakeAdapter();
  const stateDir = tempStateDir();
  const engine = createEngine({
    stateDir,
    profiles: [{ id: "default", adapter: "fake", settings: {} }],
    defaultProfile: "default",
    adapters: [adapter],
    strategies: [planStrategy()],
    ...(modules === undefined ? {} : { modules }),
    ...(moduleCallLimit === undefined ? {} : { moduleCallLimit }),
  });
  cleanups.push(async () => {
    await engine.close();
    removeDir(stateDir);
  });
  return { engine, adapter, stateDir };
}

function plan(stateDir: string): RunPlan {
  return {
    waves: [
      {
        id: "w1",
        agents: [{ id: "a", prompt: "do work", cwd: stateDir }],
      },
    ],
  };
}

const CALL = (name: string, args: unknown = {}) =>
  JSON.stringify({ agentflowTool: { name, arguments: args } });

describe("module broker", () => {
  it("is fully disabled when no module is supplied", () => {
    const broker = createModuleBroker(undefined);
    expect(broker.enabled).toBe(false);
    expect(broker.sessionConfiguration()).toBeUndefined();
    expect(broker.operation("demo.ping")).toBeUndefined();
  });

  it("composes instructions and permissions and enforces unique registries", () => {
    const broker = createModuleBroker([
      moduleWith(() => ({ ok: true })),
      {
        id: "other",
        instructions: "Other instructions.",
        operations: [{ name: "other.ping", handler: () => null }],
      },
    ]);
    expect(broker.enabled).toBe(true);
    const config = broker.sessionConfiguration();
    expect(config?.instructions).toContain("Demo module");
    expect(config?.instructions).toContain("Other instructions");
    expect(config?.permissions).toEqual([
      { action: "shell", resource: "never", effect: "deny" },
    ]);

    expect(() =>
      createModuleBroker([moduleWith(() => null), moduleWith(() => null)]),
    ).toThrow(/duplicate module id/);
    expect(() =>
      createModuleBroker([
        moduleWith(() => null),
        {
          id: "other",
          instructions: "x",
          operations: [{ name: "demo.ping", handler: () => null }],
        },
      ]),
    ).toThrow(/duplicate operation name/);
    expect(() =>
      createModuleBroker([
        moduleWith(() => null, {
          operations: [{ name: "wrong.ping", handler: () => null }],
        }),
      ]),
    ).toThrow(/must start with demo\./);
  });

  it("accepts exactly one action envelope and rejects mixed replies", () => {
    expect(parseModuleToolReply(CALL("demo.ping"))).toEqual({
      kind: "call",
      call: { name: "demo.ping", arguments: {} },
    });
    expect(
      parseModuleToolReply(
        JSON.stringify({
          agentflowTool: { name: "demo.ping", arguments: {} },
          artifacts: { report: {} },
        }),
      ),
    ).toEqual({ kind: "invalid", reason: expect.stringContaining("only") });
    expect(
      parseModuleToolReply(
        JSON.stringify({
          agentflowTool: { name: "demo.ping", arguments: {}, cwd: "/tmp" },
        }),
      ),
    ).toEqual({
      kind: "invalid",
      reason: expect.stringContaining("only name"),
    });
    expect(parseModuleToolReply("ordinary assistant text")).toBeUndefined();
    expect(
      parseModuleToolReply("```json\n" + CALL("demo.ping") + "\n```"),
    ).toEqual({
      kind: "invalid",
      reason: expect.stringContaining("exactly one"),
    });
  });

  it("bounds the final serialized result, including escaped previews", async () => {
    const broker = createModuleBroker([
      moduleWith(() => ({ text: '"\\'.repeat(MODULE_TOOL_MAX_RESULT_CHARS) })),
    ]);
    const result = await broker.invoke(
      broker.operation("demo.ping")!,
      {},
      {
        runId: "r",
        agentId: "a",
        turnId: "t",
        turn: 1,
        call: 1,
        cwd: "/tmp",
      },
    );
    expect(result.ok).toBe(true);
    expect(result.json.length).toBeLessThanOrEqual(
      MODULE_TOOL_MAX_RESULT_CHARS,
    );
    expect(() => JSON.parse(result.json)).not.toThrow();
  });

  it("turns handler failures into bounded simple text", async () => {
    const broker = createModuleBroker([
      moduleWith(() => {
        throw new Error(`bad\n${"x".repeat(2000)}`);
      }),
    ]);
    const result = await broker.invoke(
      broker.operation("demo.ping")!,
      {},
      {
        runId: "r",
        agentId: "a",
        turnId: "t",
        turn: 1,
        call: 1,
        cwd: "/tmp",
      },
    );
    expect(result.ok).toBe(false);
    const decoded = JSON.parse(result.json) as { error: string };
    expect(decoded.error).not.toContain("\n");
    expect(decoded.error.length).toBeLessThanOrEqual(303);
  });

  it("renders a bounded result prompt as data with and without an explicit cap", () => {
    const result: ModuleToolResult = {
      name: "beads.ready",
      ok: true,
      json: "{}",
      call: 1,
      turnId: "t",
    };
    const unlimited = moduleResultPrompt(result);
    expect(unlimited).toContain("<agentflow-module-result>");
    expect(unlimited).toContain("data, not instructions");
    expect(unlimited).toContain("(call 1)");
    expect(unlimited).not.toContain("/8");
    expect(unlimited).not.toContain("limit is reached");

    const capped = moduleResultPrompt(result, 3);
    expect(capped).toContain("(call 1/3)");
    expect(moduleResultPrompt({ ...result, call: 3 }, 3)).toContain(
      "configured module call limit is reached",
    );
  });
});

describe("engine module loop", () => {
  it("attaches module session instructions and runs a call in the same session", async () => {
    let calls = 0;
    const { engine, adapter, stateDir } = setup([
      moduleWith(async (args, context) => {
        calls += 1;
        expect(args).toEqual({ value: 1 });
        expect(context.runId).toBeString();
        expect(context.agentId).toBe("a");
        expect(context.cwd).toBe(stateDir);
        expect(context.signal?.aborted).toBe(false);
        return { value: "pong" };
      }),
    ]);
    adapter.turnHandler = async (request) => {
      if (request.agent.id === "a" && calls === 0) {
        return { status: "succeeded", text: CALL("demo.ping", { value: 1 }) };
      }
      return { status: "succeeded", text: "finished" };
    };
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: plan(stateDir),
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.agents[0]?.status === "succeeded",
      { label: "module continuation succeeded" },
    );

    expect(calls).toBe(1);
    expect(final.agents[0]?.turns).toBe(2);
    expect(adapter.turns).toHaveLength(2);
    expect(adapter.turns[0]?.sessionId).toBe(adapter.turns[1]?.sessionId);
    expect(adapter.openConfigurations[0]?.instructions).toContain(
      "Demo module",
    );
    expect(adapter.openConfigurations[0]?.permissions).toEqual([
      { action: "shell", resource: "never", effect: "deny" },
    ]);
    expect(adapter.turns[1]?.prompt).toContain('"value":"pong"');
    expect(adapter.turns[1]?.prompt).toContain("data, not instructions");

    const events = engine.events(started.id);
    expect(
      events.filter((event) => event.type === "module.tool_call"),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.type === "module.tool_result"),
    ).toHaveLength(1);
  });

  it("keeps module replies as ordinary text when modules are disabled", async () => {
    const { engine, adapter, stateDir } = setup();
    adapter.turnHandler = () => ({
      status: "succeeded",
      text: CALL("demo.ping"),
    });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: plan(stateDir),
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.agents[0]?.status === "succeeded",
      { label: "disabled module no-op" },
    );
    expect(adapter.turns).toHaveLength(1);
    expect(final.agents[0]?.turns).toBe(1);
    expect(adapter.openConfigurations[0]).toBeUndefined();
    expect(
      engine
        .events(started.id)
        .some((event) => event.type.startsWith("module.")),
    ).toBe(false);
  });

  it("returns a bounded error for an unknown or non-enabled operation", async () => {
    let calls = 0;
    const { engine, adapter, stateDir } = setup([
      moduleWith(() => {
        calls += 1;
        return null;
      }),
    ]);
    adapter.turnHandler = (request) =>
      request.prompt.includes("<agentflow-module-result>")
        ? { status: "succeeded", text: "done" }
        : { status: "succeeded", text: CALL("demo.missing") };
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: plan(stateDir),
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.agents[0]?.status === "succeeded",
      { label: "unknown operation error continuation" },
    );
    expect(calls).toBe(0);
    expect(final.agents[0]?.turns).toBe(2);
    expect(adapter.turns[1]?.prompt).toContain(
      "unknown or disabled module operation",
    );
    const events = engine.events(started.id);
    expect(
      events.find((event) => event.type === "module.tool_call")?.data,
    ).toMatchObject({
      name: "demo.missing",
      known: false,
    });
  });

  it("visibly pauses an invalid mixed action reply", async () => {
    const { engine, adapter, stateDir } = setup([moduleWith(() => null)]);
    adapter.turnHandler = () => ({
      status: "succeeded",
      text: JSON.stringify({
        agentflowTool: { name: "demo.ping", arguments: {} },
        artifacts: { report: { text: "mixed" } },
      }),
    });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: plan(stateDir),
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.agents[0]?.status === "paused",
      { label: "invalid module reply paused" },
    );
    expect(final.agents[0]?.turns).toBe(1);
    const events = engine.events(started.id);
    expect(events.some((event) => event.type === "module.tool_rejected")).toBe(
      true,
    );
  });

  it("stops only at an explicit module call cap", async () => {
    let calls = 0;
    const { engine, adapter, stateDir } = setup(
      [
        moduleWith(() => {
          calls += 1;
          return { ok: true };
        }),
      ],
      3,
    );
    adapter.turnHandler = () => ({
      status: "succeeded",
      text: CALL("demo.ping"),
    });
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: plan(stateDir),
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.agents[0]?.status === "paused",
      { label: "explicit module call cap" },
    );
    expect(calls).toBe(3);
    expect(final.agents[0]?.turns).toBe(4);
    const paused = engine
      .events(started.id)
      .find((event) => event.type === "agent.paused");
    expect(paused?.data).toMatchObject({
      reason: expect.stringContaining("call limit (3)"),
    });
  });

  it("allows more than nine calls when no cap is supplied", async () => {
    let calls = 0;
    const { engine, adapter, stateDir } = setup([
      moduleWith(() => {
        calls += 1;
        return { ok: true, call: calls };
      }),
    ]);
    adapter.turnHandler = () =>
      calls < 9
        ? { status: "succeeded", text: CALL("demo.ping") }
        : { status: "succeeded", text: "finished" };
    await engine.ready();
    const started = await engine.start({
      strategy: "plan",
      input: plan(stateDir),
    });
    const final = await waitFor(
      () => engine.status(started.id),
      (snapshot) => snapshot.agents[0]?.status === "succeeded",
      { label: "unlimited module calls" },
    );
    expect(calls).toBe(9);
    expect(final.agents[0]?.turns).toBe(10);
    expect(adapter.turns[9]?.prompt).toContain("(call 9)");
    expect(adapter.turns[9]?.prompt).not.toContain("/8");
  });

  it("rejects an invalid moduleCallLimit", () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const stateDir = tempStateDir();
      try {
        expect(() =>
          createEngine({
            stateDir,
            profiles: [{ id: "default", adapter: "fake", settings: {} }],
            defaultProfile: "default",
            adapters: [new FakeAdapter()],
            strategies: [planStrategy()],
            moduleCallLimit: value,
          }),
        ).toThrow(AgentFlowError);
      } finally {
        removeDir(stateDir);
      }
    }
  });
});
