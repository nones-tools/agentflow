import { describe, expect, test } from "bun:test";
import { agent, agentStrategy } from "../src/index";

const baseAgent = {
  id: "worker",
  prompt: "Do the work.",
  cwd: "/tmp/work",
};

describe("agent builder", () => {
  test("builds a normalized serializable AgentSpec", () => {
    const spec = agent({
      ...baseAgent,
      profile: "local",
      model: "test-model",
      settings: { temperature: 0 },
      strategy: "goal",
      strategyInput: { goal: "finish" },
    });

    expect(spec).toEqual({
      id: "worker",
      prompt: "Do the work.",
      cwd: "/tmp/work",
      profile: "local",
      model: "test-model",
      settings: { temperature: 0 },
      strategy: "goal",
      strategyInput: { goal: "finish" },
    });
    expect(() => JSON.stringify(spec)).not.toThrow();
  });

  test("omits absent optional fields", () => {
    expect(agent(baseAgent)).toEqual(baseAgent);
  });

  test("deep-clones nested settings and strategyInput", () => {
    const settings = { nested: { value: 1 }, list: [1, 2] };
    const strategyInput = { nested: { value: 3 } };
    const input = { ...baseAgent, settings, strategyInput };

    const spec = agent(input as never);

    expect(spec.settings).toEqual(settings);
    expect(spec.settings).not.toBe(settings);
    expect((spec.settings as any).nested).not.toBe(settings.nested);
    expect(spec.strategyInput).toEqual(strategyInput);
    expect(spec.strategyInput).not.toBe(strategyInput);

    settings.nested.value = 99;
    (strategyInput.nested as any).value = 99;
    expect((spec.settings as any).nested.value).toBe(1);
    expect((spec.strategyInput as any).nested.value).toBe(3);
  });

  test("rejects non-object input", () => {
    expect(() => agent(null as never)).toThrow(TypeError);
    expect(() => agent([] as never)).toThrow(TypeError);
    expect(() => agent("agent" as never)).toThrow(TypeError);
  });

  test("rejects missing or invalid required fields", () => {
    expect(() => agent({ ...baseAgent, id: undefined } as never)).toThrow(
      /id: must be a string/,
    );
    expect(() => agent({ ...baseAgent, id: "" } as never)).toThrow(
      /id: must not be empty/,
    );
    expect(() => agent({ ...baseAgent, id: "bad id" } as never)).toThrow(
      /id: must start/,
    );
    expect(() => agent({ ...baseAgent, id: "-bad" } as never)).toThrow(
      /id: must start/,
    );
    expect(() => agent({ ...baseAgent, prompt: "" } as never)).toThrow(
      /prompt: must not be empty/,
    );
    expect(() => agent({ ...baseAgent, prompt: 1 } as never)).toThrow(
      /prompt: must be a string/,
    );
    expect(() => agent({ ...baseAgent, cwd: "" } as never)).toThrow(
      /cwd: must not be empty/,
    );
    expect(() => agent({ ...baseAgent, cwd: null } as never)).toThrow(
      /cwd: must be a string/,
    );
  });

  test("rejects invalid optional fields", () => {
    expect(() => agent({ ...baseAgent, profile: "" } as never)).toThrow(
      /profile/,
    );
    expect(() => agent({ ...baseAgent, model: 1 } as never)).toThrow(/model/);
    expect(() => agent({ ...baseAgent, strategy: "" } as never)).toThrow(
      /strategy/,
    );
    expect(() => agent({ ...baseAgent, settings: [] } as never)).toThrow(
      /settings: must be a plain object/,
    );
    expect(() =>
      agent({ ...baseAgent, settings: { value: () => 1 } } as never),
    ).toThrow(/JSON-serializable/);
    expect(() =>
      agent({ ...baseAgent, strategyInput: { value: 1n } } as never),
    ).toThrow(/JSON-serializable/);
  });

  test("rejects non-finite and circular JSON values", () => {
    expect(() =>
      agent({ ...baseAgent, settings: { value: Number.NaN } } as never),
    ).toThrow(/finite/);
    expect(() =>
      agent({
        ...baseAgent,
        settings: { value: Number.POSITIVE_INFINITY },
      } as never),
    ).toThrow(/finite/);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() =>
      agent({ ...baseAgent, strategyInput: circular } as never),
    ).toThrow(/circular/);
  });

  test("rejects unknown fields", () => {
    expect(() => agent({ ...baseAgent, extra: true } as never)).toThrow(
      /extra: is not a recognized field/,
    );
  });
});

describe("agentStrategy", () => {
  test("declares the agent strategy and single adapter", () => {
    expect(agentStrategy.id).toBe("agent");
    expect(agentStrategy.singleAdapter).toBe(true);
    expect(agentStrategy.presentationConfiguration).toEqual({
      layout: "agents",
    });
  });

  test("compiles to one wave with the agent", () => {
    const plan = agentStrategy.compile({
      agent: { ...baseAgent, settings: { temperature: 0 } },
    });

    expect(plan).toEqual({
      waves: [
        {
          id: "wave-1",
          agents: [
            {
              ...baseAgent,
              settings: { temperature: 0 },
            },
          ],
        },
      ],
    });
    expect(() => JSON.stringify(plan)).not.toThrow();
  });

  test("compiles artifacts and clones them", () => {
    const artifacts = [
      {
        id: "report",
        type: "json",
        required: true,
        schema: { type: "object" },
      },
      { id: "log", type: "text" },
    ];
    const plan = agentStrategy.compile({ agent: baseAgent, artifacts });

    expect(plan.artifacts).toEqual(artifacts);
    expect(plan.artifacts).not.toBe(artifacts);
    expect(plan.artifacts?.[0]).not.toBe(artifacts[0]!);
  });

  test("does not mutate the input", () => {
    const input = {
      agent: { ...baseAgent, settings: { nested: { value: 1 } } },
    };
    const plan = agentStrategy.compile(input);

    plan.waves[0]!.agents[0]!.prompt = "changed";
    (plan.waves[0]!.agents[0]!.settings as any).nested.value = 2;

    expect(input.agent.prompt).toBe("Do the work.");
    expect((input.agent.settings as any).nested.value).toBe(1);
  });

  test("rejects malformed strategy input", () => {
    expect(() => agentStrategy.compile(null)).toThrow(
      /agent strategy input: must be a plain object/,
    );
    expect(() => agentStrategy.compile({})).toThrow(
      /agent strategy input.agent: is required/,
    );
    expect(() =>
      agentStrategy.compile({ agent: baseAgent, extra: true }),
    ).toThrow(/extra/);
    expect(() =>
      agentStrategy.compile({ agent: baseAgent, artifacts: {} }),
    ).toThrow(/artifacts: must be an array/);
  });

  test("rejects malformed artifacts", () => {
    expect(() =>
      agentStrategy.compile({
        agent: baseAgent,
        artifacts: [{ id: "a", type: "xml" }],
      }),
    ).toThrow(/type/);
    expect(() =>
      agentStrategy.compile({
        agent: baseAgent,
        artifacts: [
          { id: "a", type: "json" },
          { id: "a", type: "text" },
        ],
      }),
    ).toThrow(/duplicate artifact id/);
    expect(() =>
      agentStrategy.compile({
        agent: baseAgent,
        artifacts: [{ id: "a", type: "json", required: "yes" }],
      }),
    ).toThrow(/required/);
    expect(() =>
      agentStrategy.compile({
        agent: baseAgent,
        artifacts: [{ id: "a", type: "json", schema: [] }],
      }),
    ).toThrow(/schema/);
  });
});
