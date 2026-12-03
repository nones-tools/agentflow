import { describe, expect, test } from "bun:test";
import { workflowStrategy } from "../src/index";

const agentA = { id: "a", prompt: "A", cwd: "/tmp/a" };
const agentB = { id: "b", prompt: "B", cwd: "/tmp/b" };

function plan(waves: unknown[], extra: Record<string, unknown> = {}): any {
  return { waves, ...extra };
}

describe("workflowStrategy", () => {
  test("declares the workflow strategy and single adapter requirement", () => {
    expect(workflowStrategy.id).toBe("workflow");
    expect(workflowStrategy.singleAdapter).toBe(true);
    expect(workflowStrategy.presentationConfiguration).toEqual({
      layout: "workflow",
    });
  });

  test("compiles a valid workflow plan", () => {
    const artifacts = [
      {
        id: "report",
        type: "json",
        required: true,
        schema: { type: "object", required: ["ok"] },
      },
      { id: "notes", type: "text" },
      { id: "bundle", type: "file" },
    ];
    const input = plan(
      [
        {
          id: "wave-1",
          agents: [
            { ...agentA, profile: "local", model: "m", settings: { x: 1 } },
          ],
        },
        { id: "wave-2", agents: [agentB] },
      ],
      { profile: "local", artifacts, sealed: false },
    );

    const compiled = workflowStrategy.compile(input);

    expect(compiled).toEqual(input);
    expect(compiled).not.toBe(input);
    expect(compiled.waves[0]).not.toBe(input.waves[0]);
    expect(compiled.waves[0]!.agents[0]!).not.toBe(
      (input.waves[0] as any).agents[0],
    );
    expect(() => JSON.stringify(compiled)).not.toThrow();
  });

  test("accepts an empty unsealed queue", () => {
    expect(workflowStrategy.compile(plan([]))).toEqual({ waves: [] });
  });

  test("preserves a sealed empty queue", () => {
    expect(workflowStrategy.compile(plan([], { sealed: true }))).toEqual({
      waves: [],
      sealed: true,
    });
  });

  test("does not mutate nested settings", () => {
    const input = plan([
      {
        id: "wave-1",
        agents: [{ ...agentA, settings: { nested: { value: 1 } } }],
      },
    ]);
    const compiled = workflowStrategy.compile(input);

    (compiled.waves[0]!.agents[0]!.settings as any).nested.value = 2;
    expect((input.waves[0].agents[0].settings as any).nested.value).toBe(1);
  });

  test("rejects non-object or missing waves", () => {
    expect(() => workflowStrategy.compile(null)).toThrow(
      /workflow input: must be a plain object/,
    );
    expect(() => workflowStrategy.compile([])).toThrow(
      /workflow input: must be a plain object/,
    );
    expect(() => workflowStrategy.compile({})).toThrow(/waves: is required/);
    expect(() => workflowStrategy.compile({ waves: null })).toThrow(
      /waves: must be an array/,
    );
    expect(() => workflowStrategy.compile({ waves: {} })).toThrow(
      /waves: must be an array/,
    );
  });

  test("preserves a reserved hole wave and clones its marker", () => {
    const input = plan([{ id: "wave-1", agents: [], hole: true }]);
    const compiled = workflowStrategy.compile(input);

    expect(compiled).toEqual(input);
    expect(compiled.waves[0]).not.toBe(input.waves[0]);
    expect((compiled.waves[0] as { hole?: boolean }).hole).toBe(true);
  });

  test("accepts a non-agent wave filled by a trusted script step", () => {
    const compiled = workflowStrategy.compile(
      plan([{ id: "verify", agents: [] }], {
        scripts: [
          {
            id: "check",
            waveId: "verify",
            kind: "script",
            handler: "builtin.check",
          },
        ],
      }),
    );

    expect(compiled.waves).toEqual([{ id: "verify", agents: [] }]);
    expect(compiled.scripts).toEqual([
      {
        id: "check",
        waveId: "verify",
        kind: "script",
        handler: "builtin.check",
      },
    ]);
  });

  test("accepts a single non-agent wave whose trusted step omits waveId", () => {
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "verify", agents: [] }], {
          gates: [{ id: "ok", kind: "gate", handler: "builtin.ok" }],
        }),
      ),
    ).not.toThrow();
  });

  test("rejects an empty wave without a hole or trusted step", () => {
    expect(() =>
      workflowStrategy.compile(plan([{ id: "wave-1", agents: [] }])),
    ).toThrow(/must contain at least one agent/);
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [] }], {
          scripts: [{ id: "s", waveId: "other", handler: "builtin.s" }],
        }),
      ),
    ).toThrow(/must contain at least one agent/);
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [] }], {
          scripts: [{ id: "s", waveId: "wave-1", source: "rm -rf /" }],
        }),
      ),
    ).toThrow(/must contain at least one agent/);
  });

  test("rejects a hole marker on a wave with agents or a non-boolean value", () => {
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [agentA], hole: true }]),
      ),
    ).toThrow(/must be empty/);
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [], hole: "yes" }]),
      ),
    ).toThrow(/hole: must be a boolean/);
  });

  test("rejects malformed waves", () => {
    expect(() => workflowStrategy.compile(plan([null]))).toThrow(
      /waves\[0\]: must be a plain object/,
    );
    expect(() =>
      workflowStrategy.compile(plan([{ agents: [agentA] }])),
    ).toThrow(/id/);
    expect(() => workflowStrategy.compile(plan([{ id: "wave-1" }]))).toThrow(
      /agents: is required/,
    );
    expect(() =>
      workflowStrategy.compile(plan([{ id: "wave-1", agents: {} }])),
    ).toThrow(/agents: must be an array/);
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [agentA], extra: true }]),
      ),
    ).toThrow(/extra/);
  });

  test("rejects duplicate wave IDs and duplicate agent IDs across waves", () => {
    expect(() =>
      workflowStrategy.compile(
        plan([
          { id: "wave-1", agents: [agentA] },
          { id: "wave-1", agents: [agentB] },
        ]),
      ),
    ).toThrow(/duplicate wave id/);

    expect(() =>
      workflowStrategy.compile(
        plan([
          { id: "wave-1", agents: [agentA] },
          { id: "wave-2", agents: [agentA] },
        ]),
      ),
    ).toThrow(/duplicate agent id/);
  });

  test("rejects invalid agents", () => {
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [{ ...agentA, prompt: "" }] }]),
      ),
    ).toThrow(/prompt/);
    expect(() =>
      workflowStrategy.compile(
        plan([{ id: "wave-1", agents: [{ ...agentA, unknown: 1 }] }]),
      ),
    ).toThrow(/unknown/);
  });

  test("rejects malformed artifacts and profile/sealed values", () => {
    expect(() => workflowStrategy.compile(plan([], { profile: "" }))).toThrow(
      /profile/,
    );
    expect(() => workflowStrategy.compile(plan([], { sealed: "yes" }))).toThrow(
      /sealed/,
    );
    expect(() => workflowStrategy.compile(plan([], { artifacts: {} }))).toThrow(
      /artifacts: must be an array/,
    );
    expect(() =>
      workflowStrategy.compile(
        plan([], { artifacts: [{ id: "a", type: "xml" }] }),
      ),
    ).toThrow(/type/);
    expect(() =>
      workflowStrategy.compile(
        plan([], {
          artifacts: [
            { id: "a", type: "json" },
            { id: "a", type: "text" },
          ],
        }),
      ),
    ).toThrow(/duplicate artifact id/);
    expect(() =>
      workflowStrategy.compile(
        plan([], { artifacts: [{ id: "a", type: "json", required: "yes" }] }),
      ),
    ).toThrow(/required/);
    expect(() =>
      workflowStrategy.compile(
        plan([], { artifacts: [{ id: "a", type: "json", schema: [] }] }),
      ),
    ).toThrow(/schema/);
  });

  test("rejects unknown plan fields", () => {
    expect(() => workflowStrategy.compile(plan([], { mode: "fast" }))).toThrow(
      /mode/,
    );
  });
});
