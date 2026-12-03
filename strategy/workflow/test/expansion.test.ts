import { describe, expect, test } from "bun:test";
import {
  canonicalJson,
  expandWorkflow,
  expansionToRunPlan,
  sha256Digest,
} from "../src/index";

const cwd = "/tmp/project";

function expansionInput(extra: Record<string, unknown> = {}): any {
  return {
    phases: [
      {
        id: "plan",
        cwd,
        rounds: [
          {
            id: "study",
            agents: [
              { id: "organizer", prompt: "Organize" },
              { id: "findings", prompt: "Collect findings", model: "m-1" },
            ],
            scripts: [
              {
                id: "collect",
                handler: "builtin.write-plan",
                dependsOn: ["findings"],
              },
            ],
            gates: [
              {
                id: "ok",
                gate: "builtin.all-succeeded",
                dependsOn: ["collect"],
              },
            ],
          },
        ],
      },
      {
        id: "build",
        cwd,
        rounds: [
          {
            id: "run",
            mode: "foreach",
            foreach: ["a", "b", "c"],
            agents: [{ id: "work", prompt: "Work item" }],
          },
          {
            id: "modules",
            agents: [{ id: "inspector", prompt: "Inspect state" }],
            modules: [
              {
                id: "beads",
                operation: "beads.ready",
                dependsOn: ["build/run/work@c"],
              },
            ],
          },
        ],
      },
    ],
    artifacts: [
      { id: "plan", type: "json", required: true },
      { id: "notes", type: "text" },
    ],
    profile: "local",
    sealed: true,
    ...extra,
  };
}

describe("expandWorkflow", () => {
  test("expands phases and rounds into waves with stable step keys", () => {
    const expansion = expandWorkflow(expansionInput());

    expect(expansion.version).toBe(1);
    expect(expansion.waves.map((wave) => wave.id)).toEqual([
      "plan/study",
      "build/run",
      "build/modules",
    ]);
    expect(expansion.phases.map((phase) => phase.id)).toEqual([
      "plan",
      "build",
    ]);
    expect(expansion.steps.map((step) => step.key)).toEqual([
      "plan/study/organizer",
      "plan/study/findings",
      "plan/study/collect",
      "plan/study/ok",
      "build/run/work@a",
      "build/run/work@b",
      "build/run/work@c",
      "build/modules/inspector",
      "build/modules/beads",
    ]);
    expect(expansion.artifacts).toEqual(["plan", "notes"]);
  });

  test("maps agents to core waves with profile and model", () => {
    const expansion = expandWorkflow(expansionInput());
    const wave = expansion.waves[1]!;

    expect(wave.agents).toEqual([
      { id: "work@a", prompt: "Work item", cwd },
      { id: "work@b", prompt: "Work item", cwd },
      { id: "work@c", prompt: "Work item", cwd },
    ]);
    expect(expansion.waves[0]!.agents[1]).toEqual({
      id: "findings",
      prompt: "Collect findings",
      cwd,
      model: "m-1",
    });

    const plan = expansionToRunPlan(expansion, {
      profile: "local",
      sealed: true,
    });
    expect(plan.waves).toEqual(expansion.waves);
    expect(plan.profile).toBe("local");
    expect(plan.sealed).toBe(true);
  });

  test("is deterministic and ignores object key order", () => {
    const first = expandWorkflow(expansionInput());
    const reordered = expansionInput();
    reordered.artifacts = [
      { required: true, type: "json", id: "plan" },
      { type: "text", id: "notes" },
    ];
    const second = expandWorkflow(reordered);

    expect(second.digest).toBe(first.digest);
    expect(canonicalJson(second)).toBe(canonicalJson(first));
    expect(sha256Digest(second)).toBe(second.digest);
  });

  test("produces a different digest when content changes", () => {
    const base = expandWorkflow(expansionInput());
    const changed = expandWorkflow({
      ...expansionInput(),
      phases: [expansionInput().phases[0]],
    });
    expect(changed.digest).not.toBe(base.digest);
  });

  test("records step provenance and reverse dependencies", () => {
    const expansion = expandWorkflow(expansionInput());
    const byStep = new Map(
      expansion.provenance.map((entry) => [entry.step, entry]),
    );

    expect(byStep.get("plan/study/collect")!.source).toBe("script");
    expect(byStep.get("plan/study/collect")!.declaredStep).toBe(0);
    expect(byStep.get("plan/study/findings")!.reverseDependencies).toEqual([
      "plan/study/collect",
    ]);
    expect(byStep.get("build/run/work@b")!.source).toBe("foreach");
    expect(byStep.get("build/run/work@b")!.itemKey).toBe("b");
    expect(byStep.get("build/run/work@b")!.expandedFrom).toBe(
      "phases[1].rounds[0].agents[0]",
    );
    expect(byStep.get("build/run/work@a")!.reverseDependencies).toEqual([
      "build/run/work@b",
    ]);
  });

  test("chains foreach items so each depends on the previous key", () => {
    const expansion = expandWorkflow(expansionInput());
    const steps = new Map(expansion.steps.map((step) => [step.key, step]));
    expect(steps.get("build/run/work@a")!.dependencies).toEqual([]);
    expect(steps.get("build/run/work@b")!.dependencies).toEqual([
      { step: "build/run/work@a" },
    ]);
    expect(steps.get("build/modules/beads")!.dependencies).toEqual([
      { step: "build/run/work@c" },
    ]);
    expect(steps.get("build/run/work@c")!.kind).toBe("agent");
    expect(steps.get("build/run/work@c")!.order).toBe(3);
  });

  test("accepts an empty expansion", () => {
    const expansion = expandWorkflow({ phases: [] });
    expect(expansion.waves).toEqual([]);
    expect(expansion.phases).toEqual([]);
    expect(expansion.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("rejects malformed input and unnamed dependencies", () => {
    expect(() => expandWorkflow(null)).toThrow(/must be a plain object/);
    expect(() => expandWorkflow({})).toThrow(/phases: is required/);
    expect(() => expandWorkflow({ phases: [{}] })).toThrow(/id/);
    expect(() =>
      expandWorkflow({ phases: [{ id: "p", cwd, rounds: [] }] }),
    ).not.toThrow();
    expect(() =>
      expandWorkflow({
        phases: [{ id: "p", cwd, rounds: [{}] }],
      }),
    ).toThrow(/at least one agent step/);
    expect(() =>
      expandWorkflow({
        phases: [
          {
            id: "p",
            cwd,
            rounds: [
              {
                id: "r",
                agents: [{ id: "a", prompt: "x" }],
                scripts: [{ id: "s", handler: "x", dependsOn: ["missing"] }],
              },
            ],
          },
        ],
      }),
    ).toThrow(/depends on unknown step/);
    expect(() =>
      expandWorkflow({
        phases: [
          {
            id: "p",
            cwd,
            rounds: [
              {
                id: "r",
                agents: [
                  { id: "a", prompt: "x" },
                  { id: "a", prompt: "y" },
                ],
              },
            ],
          },
        ],
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      expandWorkflow({
        phases: [
          {
            id: "p",
            cwd,
            rounds: [
              { id: "r", mode: "foreach", agents: [{ id: "a", prompt: "x" }] },
            ],
          },
        ],
      }),
    ).toThrow(/foreach: is required/);
    expect(() =>
      expandWorkflow({
        phases: [{ id: "p", cwd, rounds: [{ id: "r", extra: true }] }],
      }),
    ).toThrow(/extra/);
  });

  test("accepts a non-agent round filled by trusted script and gate steps", () => {
    const expansion = expandWorkflow({
      phases: [
        {
          id: "p",
          cwd,
          rounds: [
            {
              id: "checks",
              scripts: [{ id: "collect", handler: "builtin.collect" }],
              gates: [{ id: "ok", gate: "builtin.ok", dependsOn: ["collect"] }],
            },
          ],
        },
      ],
    });

    expect(expansion.waves).toEqual([{ id: "p/checks", agents: [] }]);
    expect(expansion.steps.map((step) => step.kind)).toEqual([
      "script",
      "gate",
    ]);

    const plan = expansionToRunPlan(expansion);
    expect(plan.waves).toEqual([{ id: "p/checks", agents: [] }]);
    expect(plan.scripts).toEqual([
      {
        id: "collect",
        waveId: "p/checks",
        kind: "script",
        handler: "builtin.collect",
        dependsOn: [],
      },
    ]);
    expect(plan.gates).toEqual([
      {
        id: "ok",
        waveId: "p/checks",
        kind: "gate",
        handler: "builtin.ok",
        dependsOn: [{ waveId: "p/checks", id: "collect" }],
      },
    ]);
  });

  test("rejects a round without any agent, script or gate step", () => {
    expect(() =>
      expandWorkflow({
        phases: [
          {
            id: "p",
            cwd,
            rounds: [{ id: "r" }],
          },
        ],
      }),
    ).toThrow(/at least one agent step/);
    expect(() =>
      expandWorkflow({
        phases: [
          {
            id: "p",
            cwd,
            rounds: [{ id: "r", modules: [{ id: "m", operation: "mod.run" }] }],
          },
        ],
      }),
    ).toThrow(/at least one agent step/);
  });

  test("rejects script steps that would carry executable source", () => {
    expect(() =>
      expandWorkflow({
        phases: [
          {
            id: "p",
            cwd,
            rounds: [
              {
                id: "r",
                scripts: [{ id: "s", handler: "h", source: "rm -rf /" }],
              },
            ],
          },
        ],
      }),
    ).toThrow(/source/);
  });

  test("rejects a foreign expansion version on plan conversion", () => {
    const expansion = expandWorkflow(expansionInput());
    expect(() => expansionToRunPlan({ ...expansion, version: 99 })).toThrow(
      /version/,
    );
  });
});
