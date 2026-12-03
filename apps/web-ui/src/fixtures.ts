import type {
  InspectionSummary,
  LogsPage,
  LogRecord,
  PhaseSummary,
  PresentationConfiguration,
  RunHeader,
  StatusCounts,
  StepSummary,
} from "@nones/agentflow-core";
import { resolvePresentation, resolvePresentationMap } from "./presentation";
import type {
  WebUiBoard,
  WebUiBootstrap,
  WebUiGoal,
  WebUiHistory,
  WebUiRunDetail,
  WebUiRunSummary,
  WebUiModule,
} from "./types";

/**
 * Explicit demo fixtures. Nothing here reads the operator's store, config,
 * board or providers, and the bootstrap marks `demo: true` so the console must
 * show that this is not operational data.
 */

export interface DemoData {
  bootstrap: WebUiBootstrap;
  modules: readonly WebUiModule[];
  runs: WebUiRunSummary[];
  details: Map<string, WebUiRunDetail>;
  activity: Map<string, LogsPage>;
  history: Map<string, WebUiHistory>;
  board: WebUiBoard;
}

const MINUTE = 60_000;

export function createDemo(now = Date.now()): DemoData {
  const presentation = demoPresentation();
  const modules = demoModules();
  const runs: WebUiRunSummary[] = [
    {
      id: "run_demo_checkout",
      name: "Checkout API hardening",
      status: "running",
      strategy: "workflow",
      adapter: "opencode",
      createdAt: now - 42 * MINUTE,
      updatedAt: now - 12_000,
      project: { dir: "/demo/checkout-api" },
      sealed: false,
    },
    {
      id: "run_demo_release",
      name: "Release 0.6.1 gate",
      status: "completed",
      strategy: "release",
      adapter: "codex",
      createdAt: now - 3 * 60 * MINUTE,
      updatedAt: now - 2 * 60 * MINUTE,
      project: { dir: "/demo/agentflow-console" },
      sealed: true,
    },
    {
      id: "run_demo_migration",
      name: "Ledger migration rehearsal",
      status: "failed",
      strategy: "workflow",
      adapter: "opencode",
      createdAt: now - 2 * 60 * MINUTE,
      updatedAt: now - 88 * MINUTE,
      project: { dir: "/demo/ledger" },
      sealed: true,
      error: "gate ledger:checksum failed",
    },
    {
      id: "run_demo_goal",
      name: "Flaky test quarantine",
      status: "paused",
      strategy: "goal",
      adapter: "opencode",
      createdAt: now - 9 * 60 * MINUTE,
      updatedAt: now - 7 * 60 * MINUTE,
      project: { dir: "/demo/checkout-api" },
      stopped: true,
    },
  ];

  const details = new Map<string, WebUiRunDetail>();
  for (const run of runs) {
    details.set(run.id, demoDetail(run, presentation, now));
  }

  return {
    bootstrap: {
      project: "demo/agentflow-console",
      presentation,
      modules: modules.map((module) => ({
        id: module.id,
        title: module.title,
        ...(module.section === undefined ? {} : { section: module.section }),
      })),
      demo: true,
    },
    modules,
    runs,
    details,
    activity: demoActivity(now),
    history: demoHistory(now),
    board: {
      state: "available",
      issues: [
        {
          id: "af-231",
          title: "Refresh the checkout retry budget",
          status: "open",
          priority: 1,
          issue_type: "task",
          assignee: "planner",
          linkage: {
            runId: "run_demo_checkout",
            agentId: "run_demo_checkout:planner",
          },
          description:
            "Recalculate the retry budget after the idempotency-key change and document the new envelope.",
          dependencies: [],
        },
        {
          id: "af-236",
          title: "Add a regression for expired idempotency keys",
          status: "in_progress",
          priority: 2,
          issue_type: "bug",
          assignee: "worker",
          linkage: {
            runId: "run_demo_checkout",
            agentId: "run_demo_checkout:worker",
          },
          description:
            "Replaying an expired key must return 409 without charging the card twice.",
        },
        {
          id: "af-241",
          title: "Publish the 0.6.1 compatibility note",
          status: "blocked",
          priority: 2,
          issue_type: "task",
          linkage: { runId: "run_demo_release", agentId: null },
          description: "Waiting on the final release gate evidence.",
        },
      ],
    },
  };
}

function demoPresentation(): Record<string, PresentationConfiguration> {
  return resolvePresentationMap([], {
    release: {
      title: "Release gate",
      layout: "workflow",
      sections: [
        { id: "overview", title: "Release overview", kind: "overview" },
        { id: "timeline", title: "Gate timeline", kind: "timeline" },
        { id: "agents", title: "Reviewers", kind: "agents" },
        { id: "tasks", title: "Release tasks", kind: "tasks" },
        { id: "artifacts", title: "Evidence", kind: "artifacts" },
        {
          id: "fleet",
          title: "Fleet status",
          kind: "module",
          module: "demo",
        },
      ],
    },
  });
}

function demoModules(): readonly WebUiModule[] {
  return [
    {
      id: "demo",
      title: "Demo fleet",
      section: {
        id: "fleet",
        title: "Fleet status",
        kind: "module",
        module: "demo",
      },
      load: () => ({
        runners: [
          { id: "runner-a", state: "busy", queue: 2, adapter: "opencode" },
          { id: "runner-b", state: "idle", queue: 0, adapter: "opencode" },
          { id: "runner-c", state: "draining", queue: 0, adapter: "codex" },
        ],
        note: "Demo projection. No live runner data was read.",
      }),
    },
  ];
}

function demoDetail(
  run: WebUiRunSummary,
  presentation: Record<string, PresentationConfiguration>,
  now: number,
): WebUiRunDetail {
  const finished = run.status === "completed" || run.status === "failed";
  const agents = demoSteps(run, now, finished);
  const waves = demoWaves(run, now, finished, agents);
  const summary = demoSummary(run, waves, agents);
  const header: RunHeader = {
    id: run.id,
    ...(run.name === undefined ? {} : { name: run.name }),
    project: run.project ?? {},
    strategy: run.strategy,
    adapter: run.adapter,
    sealed: run.sealed === true,
    stopped: run.stopped === true,
    activeTurns: run.status === "running" ? 1 : 0,
    turnCounts: { total: agents.reduce((sum, agent) => sum + agent.turns, 0) },
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    elapsedMs: Math.max(0, run.updatedAt - run.createdAt),
    status: run.status,
    ...(run.error === undefined ? {} : { lifecycleReason: run.error }),
  };
  return {
    id: run.id,
    ...(run.name === undefined ? {} : { name: run.name }),
    status: run.status,
    strategy: run.strategy,
    adapter: run.adapter,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    sealed: run.sealed === true,
    stopped: run.stopped === true,
    source: "persisted",
    project: run.project ?? {},
    header,
    summary,
    waves,
    agents,
    goals: demoGoals(run, agents),
    artifacts: [
      {
        id: "release-notes",
        type: "text",
        state: run.status === "completed" ? "staged" : "declared",
        required: true,
      },
      {
        id: "test-evidence",
        type: "json",
        state: run.status === "failed" ? "invalid" : "staged",
        required: true,
      },
      {
        id: "changelog",
        type: "file",
        state: run.status === "completed" ? "staged" : "missing",
        required: false,
      },
    ],
    config: {
      profileId: run.adapter === "codex" ? "review" : "default",
      model: run.adapter === "codex" ? "gpt-5.4-codex" : "deepseek-v4.1",
      adapter: run.adapter,
      strategy: run.strategy,
      ...(run.strategy === "workflow" ? { maxConcurrent: 3 } : {}),
      settings: {
        quotaGroup: "default",
        auth: "[redacted]",
        endpoint: "http://127.0.0.1:4096",
      },
    },
    presentation: resolvePresentation(presentation, run.strategy),
  };
}

function demoWaves(
  run: WebUiRunSummary,
  now: number,
  finished: boolean,
  agents: readonly StepSummary[],
): PhaseSummary[] {
  const specs = schemaFor(run.strategy);
  return specs.map((spec, index) => {
    const status =
      run.status === "failed" && index === specs.length - 1
        ? "failed"
        : finished
          ? "completed"
          : index === 0
            ? "completed"
            : index === 1
              ? "running"
              : "pending";
    return {
      waveId: spec.waveId,
      index,
      phaseId: spec.phaseId,
      status,
      startedAt: now - (30 - index * 5) * MINUTE,
      ...(status === "completed" || status === "failed"
        ? { finishedAt: now - (20 - index * 5) * MINUTE }
        : {}),
      counts: countStatuses(
        agents
          .filter((agent) => agent.waveId === spec.waveId)
          .map((agent) => agent.status),
      ),
    };
  });
}

function demoSteps(
  run: WebUiRunSummary,
  now: number,
  finished: boolean,
): StepSummary[] {
  return schemaFor(run.strategy).flatMap((spec, waveIndex) =>
    spec.agents.map((agent, agentIndex) => {
      const status =
        run.status === "failed" && waveIndex === 1 && agentIndex === 1
          ? "failed"
          : run.status === "paused" && waveIndex === 1
            ? "paused"
            : finished || waveIndex === 0
              ? "succeeded"
              : waveIndex === 1
                ? "running"
                : "pending";
      return {
        id: agent.id,
        agentId: `${run.id}:${agent.id}`,
        waveId: spec.waveId,
        phaseId: spec.phaseId,
        kind: agent.kind,
        status,
        profileId: agent.profile,
        adapter: run.adapter,
        ...(agent.model === undefined ? {} : { model: agent.model }),
        quotaGroup: "default",
        attempts: status === "failed" ? 2 : 1,
        ...(status === "failed"
          ? { reason: "verification gate reported a checksum mismatch" }
          : status === "paused"
            ? { reason: "operator paused before the next turn" }
            : {}),
        turns: status === "pending" ? 0 : status === "failed" ? 4 : 3,
        ...(status !== "pending"
          ? { startedAt: now - (26 - waveIndex * 4) * MINUTE }
          : {}),
        ...(status === "succeeded" || status === "failed"
          ? { finishedAt: now - (21 - waveIndex * 4) * MINUTE }
          : {}),
        counts: countStatuses([status]),
      };
    }),
  );
}

function demoGoals(
  run: WebUiRunSummary,
  agents: readonly StepSummary[],
): WebUiGoal[] {
  if (run.strategy !== "goal") return [];
  return agents
    .filter((agent) => agent.kind === "agent")
    .map((agent, index) => ({
      id: agent.id,
      agentId: agent.agentId,
      title:
        index === 0
          ? "Quarantine only the flaky checkout retry test and prove the suite is stable"
          : "Keep the quarantine list current and document the removal condition",
      maxTurns: index === 0 ? 8 : 4,
      turns: agent.turns,
      status: agent.status,
      ...(agent.reason === undefined ? {} : { reason: agent.reason }),
    }));
}

interface DemoAgentSpec {
  id: string;
  kind: "agent" | "script" | "gate";
  profile: string;
  model?: string;
}

function schemaFor(strategy: string): {
  waveId: string;
  phaseId: string;
  agents: DemoAgentSpec[];
}[] {
  if (strategy === "goal") {
    return [
      {
        waveId: "wave-1",
        phaseId: "discovery",
        agents: [{ id: "quarantine-agent", kind: "agent", profile: "default" }],
      },
      {
        waveId: "wave-2",
        phaseId: "fix",
        agents: [{ id: "fix-agent", kind: "agent", profile: "default" }],
      },
    ];
  }
  if (strategy === "release") {
    return [
      {
        waveId: "wave-1",
        phaseId: "prepare",
        agents: [
          { id: "release-manager", kind: "agent", profile: "review" },
          { id: "changelog", kind: "script", profile: "local@1" },
        ],
      },
      {
        waveId: "wave-2",
        phaseId: "verify",
        agents: [
          { id: "reviewer", kind: "agent", profile: "review" },
          { id: "checksum-gate", kind: "gate", profile: "gate@2" },
        ],
      },
    ];
  }
  return [
    {
      waveId: "wave-1",
      phaseId: "plan",
      agents: [
        { id: "planner", kind: "agent", profile: "default" },
        {
          id: "worker",
          kind: "agent",
          profile: "default",
          model: "deepseek-v4.1",
        },
      ],
    },
    {
      waveId: "wave-2",
      phaseId: "review",
      agents: [
        { id: "reviewer", kind: "agent", profile: "review" },
        { id: "ledger-checksum", kind: "gate", profile: "gate@2" },
      ],
    },
    {
      waveId: "wave-3",
      phaseId: "publish",
      agents: [{ id: "publisher", kind: "script", profile: "local@1" }],
    },
  ];
}

function countStatuses(statuses: readonly string[]): StatusCounts {
  const byStatus: Record<string, number> = {};
  for (const status of statuses) byStatus[status] = (byStatus[status] ?? 0) + 1;
  const {
    succeeded = 0,
    failed = 0,
    blocked = 0,
    skipped = 0,
    cancelled = 0,
  } = byStatus;
  return {
    total: statuses.length,
    byStatus,
    completed: succeeded + failed + skipped + cancelled,
    current: failed + blocked,
    breakdown: { succeeded, failed, blocked },
  };
}

function demoSummary(
  run: WebUiRunSummary,
  waves: PhaseSummary[],
  agents: StepSummary[],
): InspectionSummary {
  const steps = countStatuses(agents.map((agent) => agent.status));
  return {
    status: run.status,
    run: {
      status: run.status,
      decided:
        run.status === "completed" ||
        run.status === "failed" ||
        run.status === "cancelled",
    },
    waves: {
      total: waves.length,
      byStatus: {},
      completed: waves.filter((wave) => wave.status === "completed").length,
      current: waves.filter((wave) => wave.status === "failed").length,
      breakdown: { succeeded: 0, failed: 0, blocked: 0 },
    },
    agents: steps,
    steps,
    byWaveStatus: {},
    byAgentStatus: steps.byStatus,
    events: 24 + steps.total,
    lastEventAt: run.updatedAt,
    recovery: [],
    operations:
      run.status === "paused"
        ? [
            {
              id: "op_demo_pause",
              runId: run.id,
              kind: "pause",
              actor: "operator",
              reason: "waiting for a clean test run",
              at: run.updatedAt - 4 * MINUTE,
              duplicate: false,
            },
          ]
        : [],
  };
}

function demoActivity(now: number): Map<string, LogsPage> {
  const at = now - 90_000;
  const records: LogRecord[] = [
    logRecord(1, "run.started", "info", "run started", at - 30 * MINUTE),
    logRecord(
      2,
      "wave.started",
      "info",
      "plan wave admitted",
      at - 28 * MINUTE,
      {
        waveId: "wave-1",
      },
    ),
    logRecord(
      3,
      "agent.turn",
      "info",
      "planner turn succeeded",
      at - 24 * MINUTE,
      {
        waveId: "wave-1",
        agentId: "run_demo_checkout:planner",
        data: { model: "deepseek-v4.1", tokens: 812, auth: "[redacted]" },
      },
    ),
    logRecord(
      4,
      "artifact.staged",
      "info",
      "test evidence staged",
      at - 20 * MINUTE,
      {
        data: { artifact: "test-evidence", bytes: 1840 },
      },
    ),
    logRecord(
      5,
      "gate.failed",
      "error",
      "checksum gate failed",
      at - 12 * MINUTE,
      {
        waveId: "wave-2",
        agentId: "run_demo_checkout:ledger-checksum",
        code: "CHECKSUM_MISMATCH",
        summary: "the staged evidence digest did not match the gate input",
        data: {
          expected: "sha256:9c1f…",
          actual: "sha256:aa02…",
          authorization: "[redacted]",
        },
      },
    ),
    logRecord(
      6,
      "run.paused",
      "warn",
      "operator paused the run",
      at - 8 * MINUTE,
    ),
  ];
  const page: LogsPage = {
    snapshotVersion: 1,
    readOnly: true,
    scope: "run",
    runId: "run_demo_checkout",
    runIds: ["run_demo_checkout"],
    limit: 100,
    truncated: false,
    nextCursor: null,
    highWaterMark: records.length,
    atEnd: true,
    records,
    projectionErrors: [],
  };
  return new Map([["run_demo_checkout", page]]);
}

function logRecord(
  seq: number,
  type: string,
  level: string,
  summary: string,
  at: number,
  extras: {
    waveId?: string;
    agentId?: string;
    code?: string;
    summary?: string;
    data?: Record<string, unknown>;
  } = {},
): LogRecord {
  return {
    seq,
    runId: "run_demo_checkout",
    at,
    level,
    type,
    ...(extras.waveId === undefined ? {} : { waveId: extras.waveId }),
    ...(extras.agentId === undefined ? {} : { agentId: extras.agentId }),
    ...(extras.data === undefined ? {} : { data: extras.data }),
    ...(extras.code === undefined ? {} : { code: extras.code }),
    summary: extras.summary ?? summary,
    state: "included",
  };
}

function demoHistory(now: number): Map<string, WebUiHistory> {
  const base: WebUiHistory = {
    state: "truncated",
    runId: "run_demo_checkout",
    agentId: "run_demo_checkout:planner",
    provider: "opencode",
    sessionId: "ses_demo_planner",
    capturedAt: now - 60_000,
    messages: [
      {
        id: "msg_1",
        role: "user",
        text: "Plan the checkout retry hardening. Read the current idempotency tests before editing.",
        textState: "complete",
        createdAt: now - 40 * MINUTE,
        usageState: "unknown",
        unmappedCounters: [],
        parts: [],
        omissions: [],
      },
      {
        id: "msg_2",
        role: "assistant",
        text: "I inspected the retry budget and the idempotency-key tests. The main gap is an expired-key replay path; I will add a regression and keep the settlement call behind the existing guard.",
        textState: "complete",
        createdAt: now - 38 * MINUTE,
        completedAt: now - 36 * MINUTE,
        model: { providerID: "opencode", id: "deepseek-v4.1" },
        usage: { input: 2140, output: 612, reasoning: 240 },
        usageState: "complete",
        unmappedCounters: [],
        parts: [
          {
            id: "part_1",
            kind: "reasoning",
            state: "redacted",
            length: 240,
          },
          {
            id: "part_2",
            kind: "tool",
            name: "grep",
            status: "completed",
            state: "omitted",
            length: 48,
          },
          {
            id: "part_3",
            kind: "text",
            text: "I inspected the retry budget and the idempotency-key tests.",
            state: "complete",
          },
        ],
        omissions: ["tool arguments are not retained"],
      },
    ],
    usage: { input: 2140, output: 612, reasoning: 240 },
    reasoning: { present: true, parts: 1, reportedTokens: 240 },
    truncated: true,
    total: 1,
    hasOmissions: true,
  };
  return new Map([[`run_demo_checkout/run_demo_checkout:planner`, base]]);
}
