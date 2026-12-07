import { describe, expect, test } from "bun:test";
import {
  combineRunLists,
  hasMeaningfulValue,
  inspectorTabForQuery,
  nextRunSelection,
  normalizeInspectorTab,
  preferredAgentId,
  prioritizeAgents,
  runStepProgress,
  type Agent,
  type AgentStatus,
  type RunSummary,
} from "../src/web/model";

function run(
  id: string,
  status: RunSummary["status"],
  updatedAt: number,
): RunSummary {
  return {
    id,
    name: id,
    status,
    strategy: "workflow",
    adapter: "opencode",
    createdAt: updatedAt - 1000,
    updatedAt,
  };
}

function agent(id: string, status: AgentStatus, waveId = "wave-1"): Agent {
  return {
    id,
    stepId: id,
    waveId,
    kind: "agent",
    status,
    adapter: "opencode",
    turns: 0,
    raw: {},
  };
}

describe("bounded run-list selection", () => {
  test("running work is listed before newer history", () => {
    const running = run("old-running", "running", 1);
    const combined = combineRunLists(
      [running],
      [run("new-idle", "idle", 500), run("new-completed", "completed", 400)],
    );
    expect(combined.map((entry) => entry.id)).toEqual([
      "old-running",
      "new-idle",
      "new-completed",
    ]);
  });

  test("an implicit old idle run is replaced when running work appears", () => {
    const decision = nextRunSelection({
      source: "auto",
      mode: "all",
      currentId: "old-idle",
      running: [run("live", "running", 100)],
      all: [run("old-idle", "idle", 500), run("live", "running", 100)],
    });
    expect(decision).toEqual({ keep: false, id: "live" });
  });

  test("explicit and user selections are never silently replaced", () => {
    for (const source of ["explicit", "user"] as const) {
      const decision = nextRunSelection({
        source,
        mode: "all",
        currentId: "deep-link",
        running: [run("live", "running", 100)],
        all: [run("deep-link", "idle", 500), run("live", "running", 100)],
      });
      expect(decision).toEqual({ keep: true, id: "deep-link" });
    }
  });

  test("a clean running view is honestly empty when nothing is running", () => {
    const decision = nextRunSelection({
      source: null,
      mode: "running",
      currentId: null,
      running: [],
      all: [run("idle", "idle", 100)],
    });
    expect(decision).toEqual({ keep: false, id: null });
  });

  test("the recent view falls back to the newest run only when asked", () => {
    const decision = nextRunSelection({
      source: "auto",
      mode: "all",
      currentId: null,
      running: [],
      all: [run("idle", "idle", 100)],
    });
    expect(decision).toEqual({ keep: false, id: "idle" });
  });
});

describe("workflow row behavior", () => {
  test("large waves keep failed, blocked and running work visible", () => {
    const agents = [
      agent("done", "succeeded"),
      agent("waiting", "pending"),
      agent("live", "running"),
      agent("blocked", "blocked"),
      agent("failed", "failed"),
      agent("other", "succeeded"),
    ];
    const result = prioritizeAgents(agents, 3);
    expect(result.visible.map((entry) => entry.id)).toEqual([
      "live",
      "failed",
      "blocked",
    ]);
    expect(result.hidden).toBe(3);
    expect(result.ordered).toHaveLength(6);
  });

  test("progress counts terminal steps without hiding failures", () => {
    const progress = runStepProgress([
      agent("a", "succeeded"),
      agent("b", "failed"),
      agent("c", "running"),
      agent("d", "skipped"),
      agent("e", "pending"),
    ]);
    expect(progress).toEqual({
      total: 5,
      done: 2,
      running: 1,
      failed: 1,
    });
  });

  test("the inspector prefers live then failing work", () => {
    expect(
      preferredAgentId([
        agent("done", "succeeded"),
        agent("failed", "failed"),
        agent("live", "running"),
      ]),
    ).toBe("live");
    expect(
      preferredAgentId([agent("done", "succeeded"), agent("failed", "failed")]),
    ).toBe("failed");
    expect(preferredAgentId([])).toBeNull();
  });
});

describe("deep links", () => {
  test("a task link opens Details unless an explicit tab wins", () => {
    expect(inspectorTabForQuery({ task: "af-231" })).toBe("details");
    expect(inspectorTabForQuery({ task: "af-231", tab: "conversation" })).toBe(
      "conversation",
    );
    expect(inspectorTabForQuery({ task: "af-231", tab: "tasks" })).toBe(
      "details",
    );
    expect(inspectorTabForQuery({ tab: "diagnostics" })).toBe("details");
    expect(normalizeInspectorTab(undefined)).toBe("conversation");
  });
});

describe("empty disclosure data", () => {
  test("empty objects, arrays and blank strings are hidden", () => {
    expect(hasMeaningfulValue(undefined)).toBe(false);
    expect(hasMeaningfulValue(null)).toBe(false);
    expect(hasMeaningfulValue({})).toBe(false);
    expect(hasMeaningfulValue([])).toBe(false);
    expect(hasMeaningfulValue("   ")).toBe(false);
  });

  test("real values stay visible", () => {
    expect(hasMeaningfulValue({ count: 0 })).toBe(true);
    expect(hasMeaningfulValue([0])).toBe(true);
    expect(hasMeaningfulValue(0)).toBe(true);
    expect(hasMeaningfulValue(false)).toBe(true);
    expect(hasMeaningfulValue("evidence")).toBe(true);
  });
});
