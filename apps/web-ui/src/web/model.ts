/** Normalized, presentation-safe view of the read-only AgentFlow UI API. */

export type RunStatus =
  "idle" | "running" | "paused" | "completed" | "failed" | "cancelled";

export type AgentStatus =
  | "pending"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "blocked"
  | "skipped";

export type WaveStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled";

export type SectionKind =
  | "overview"
  | "timeline"
  | "agents"
  | "goals"
  | "tasks"
  | "activity"
  | "diagnostics"
  | "artifacts"
  | "module";

export interface ProjectInfo {
  id?: string;
  name?: string;
  dir?: string;
}

export interface PresentationSection {
  id: string;
  title: string;
  kind: SectionKind;
  module?: string;
}

export interface Presentation {
  title?: string;
  layout?: "workflow" | "agents" | "goals";
  /** `undefined` means no explicit section list; an empty array is explicit. */
  sections?: PresentationSection[];
}

export interface ModuleInfo {
  id: string;
  title: string;
  section?: PresentationSection;
}

export interface DemoInfo {
  enabled: boolean;
  label?: string;
}

export interface Bootstrap {
  project: ProjectInfo;
  presentations: Record<string, Presentation>;
  modules: ModuleInfo[];
  demo: DemoInfo;
}

export interface RunAgentSummary {
  id: string;
  status: AgentStatus;
  waveId: string;
  kind: string;
}

export interface RunSummary {
  id: string;
  name?: string;
  status: RunStatus;
  strategy: string;
  adapter: string;
  createdAt: number;
  updatedAt: number;
  project?: ProjectInfo;
  sealed?: boolean;
  stopped?: boolean;
  error?: string;
  agents?: RunAgentSummary[];
}

export interface StatusCounts {
  total: number;
  completed: number;
  current: number;
  byStatus: Record<string, number>;
}

export interface Agent {
  /** Agent identity used by the history route. */
  id: string;
  stepId: string;
  waveId: string;
  phaseId?: string;
  kind: string;
  status: AgentStatus;
  profileId?: string;
  adapter: string;
  model?: string;
  turns: number;
  session?: string;
  reason?: string;
  blocker?: string;
  attempts?: number;
  startedAt?: number;
  finishedAt?: number;
  counts?: StatusCounts;
  raw: Record<string, unknown>;
}

export interface Wave {
  waveId: string;
  phaseId?: string;
  index: number;
  status: WaveStatus;
  startedAt?: number;
  finishedAt?: number;
  counts?: StatusCounts;
  agents: Agent[];
}

export interface Artifact {
  id: string;
  type: string;
  required: boolean;
  state: string;
  error?: string;
}

export interface Goal {
  id: string;
  title: string;
  status: string;
  turns?: number;
  maxTurns?: number;
  progress?: number;
  detail?: string;
  agentId?: string;
}

export interface RunConfig {
  profileId?: string;
  model?: string;
  adapter: string;
  strategy: string;
  planDigest?: string;
  maxConcurrent?: number;
  settings?: unknown;
}

export interface RunDetail extends RunSummary {
  sealed: boolean;
  stopped: boolean;
  source?: string;
  config: RunConfig;
  presentation?: Presentation;
  waves: Wave[];
  agents: Agent[];
  artifacts: Artifact[];
  goals: Goal[];
  activeTurns?: number;
  revision?: number;
  predecessorId?: string;
  successorId?: string;
  lifecycleReason?: string;
  raw: Record<string, unknown>;
}

export interface Page<T, M = unknown> {
  items: T[];
  nextCursor?: string;
  meta?: M;
}

export interface ActivityEvent {
  id: string;
  seq: number;
  type: string;
  at?: number;
  message?: string;
  level: "info" | "warn" | "error";
  waveId?: string;
  agentId?: string;
  code?: string;
  state?: string;
  omitted?: string;
  data?: unknown;
}

export interface HistoryPart {
  id: string;
  kind: "text" | "tool" | "reasoning" | "unknown";
  type?: string;
  name?: string;
  status?: string;
  text?: string;
  state: string;
  length?: number;
}

export interface HistoryMessage {
  id: string;
  role: "assistant" | "user" | "unknown" | string;
  text: string;
  textState?: string;
  at?: number;
  completedAt?: number;
  model?: string;
  usage?: Record<string, number>;
  parts: HistoryPart[];
  omissions: string[];
  reasoningCount: number;
}

export interface HistoryMeta {
  state: string;
  reason?: string;
  total: number;
  truncated: boolean;
  provider?: string;
  sessionId?: string;
  capturedAt?: number;
  hasOmissions: boolean;
  reasoning: {
    present: boolean;
    parts: number;
    reportedTokens?: number;
  };
  usage?: Record<string, number>;
}

export interface BoardData {
  state: "available" | "unavailable";
  tasks: BoardTask[];
  reason?: string;
  workspace?: Record<string, unknown>;
}

export interface BoardTask {
  id: string;
  title: string;
  status: string;
  priority?: string;
  type?: string;
  assignee?: string;
  description?: string;
  dependencies: string[];
  blockedBy: string[];
  raw: Record<string, unknown>;
}

export interface BoardTaskDetail {
  state: "available" | "unavailable";
  task?: BoardTask;
  reason?: string;
}

export interface RunTasks {
  state: "available" | "unavailable";
  runId: string;
  agent?: string;
  tasks: BoardTask[];
  reason?: string;
}

export interface ModulePayload {
  state: "available" | "unavailable" | "unknown";
  module?: ModuleInfo;
  data?: unknown;
  reason?: string;
}

export interface QueryState {
  run?: string;
  agent?: string;
  view?: "all" | "workflow" | "agents" | "goals";
  filter?: string;
  tab?: string;
  task?: string;
  mode?: RunListMode;
}

export type RunListMode = "running" | "all";

/** Explicit URL/user choices are never replaced by an automatic refresh. */
export type RunSelectionSource = "explicit" | "user" | "auto";

export const RUN_FILTERS = [
  "all",
  "active",
  "completed",
  "failed",
  "historic",
] as const;

export type RunFilter = (typeof RUN_FILTERS)[number];

const RUN_STATUSES: readonly RunStatus[] = [
  "idle",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
];

const AGENT_STATUSES: readonly AgentStatus[] = [
  "pending",
  "running",
  "paused",
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
  "blocked",
  "skipped",
];

const WAVE_STATUSES: readonly WaveStatus[] = [
  "pending",
  "running",
  "paused",
  "completed",
  "failed",
  "blocked",
  "cancelled",
];

const SECTION_KINDS: readonly SectionKind[] = [
  "overview",
  "timeline",
  "agents",
  "goals",
  "tasks",
  "activity",
  "diagnostics",
  "artifacts",
  "module",
];

const SENSITIVE_KEY =
  /(^auth$|secret|token|password|passwd|credential|authorization|api[-_]?key|private[-_]?key|access[-_]?key|cookie|proxy[-_]?auth)/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? value : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function pick(
  record: Record<string, unknown>,
  ...keys: string[]
): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function firstString(
  record: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function asTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e14) return Math.round(value / 1000);
    if (value < 1e11) return Math.round(value * 1000);
    return Math.round(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return asTimestamp(numeric);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function normalizeRunStatus(value: unknown): RunStatus {
  const status = asString(value)
    ?.toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (status === undefined) return "idle";
  if (status === "active" || status === "in_progress" || status === "started") {
    return "running";
  }
  if (
    status === "succeeded" ||
    status === "success" ||
    status === "complete" ||
    status === "done"
  ) {
    return "completed";
  }
  if (status === "error" || status === "errored") return "failed";
  if (status === "canceled") return "cancelled";
  return RUN_STATUSES.includes(status as RunStatus)
    ? (status as RunStatus)
    : "idle";
}

export function normalizeAgentStatus(value: unknown): AgentStatus {
  const status = asString(value)
    ?.toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (status === undefined) return "pending";
  if (status === "complete" || status === "completed" || status === "done") {
    return "succeeded";
  }
  if (status === "success") return "succeeded";
  if (status === "error") return "failed";
  if (status === "canceled") return "cancelled";
  return AGENT_STATUSES.includes(status as AgentStatus)
    ? (status as AgentStatus)
    : "pending";
}

export function normalizeWaveStatus(value: unknown): WaveStatus {
  const status = asString(value)
    ?.toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (status === undefined) return "pending";
  if (status === "succeeded" || status === "done") return "completed";
  if (status === "error") return "failed";
  if (status === "canceled") return "cancelled";
  return WAVE_STATUSES.includes(status as WaveStatus)
    ? (status as WaveStatus)
    : "pending";
}

export function isActiveStatus(status: string): boolean {
  return status === "running" || status === "paused" || status === "idle";
}

export function matchesFilter(status: RunStatus, filter: RunFilter): boolean {
  switch (filter) {
    case "active":
      return isActiveStatus(status);
    case "completed":
      return status === "completed";
    case "failed":
      return status === "failed";
    case "historic":
      return (
        status === "completed" || status === "failed" || status === "cancelled"
      );
    default:
      return true;
  }
}

/**
 * Running work always comes first, then newest activity. The bounded running
 * query can find a run that is older than the newest history page.
 */
export function combineRunLists(
  running: readonly RunSummary[],
  all: readonly RunSummary[],
): RunSummary[] {
  const byId = new Map<string, RunSummary>();
  for (const run of all) byId.set(run.id, run);
  for (const run of running) byId.set(run.id, run);
  return [...byId.values()].sort((a, b) => {
    const aRunning = a.status === "running" ? 0 : 1;
    const bRunning = b.status === "running" ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    return b.updatedAt - a.updatedAt;
  });
}

export interface RunSelectionDecision {
  keep: boolean;
  id: string | null;
}

/**
 * Only implicit selections may move. A clean URL prefers running work; when
 * an older idle run was only auto-selected, a newly visible running run wins.
 * Explicit deep links and user clicks are never silently replaced.
 */
export function nextRunSelection(input: {
  source: RunSelectionSource | null;
  mode: RunListMode;
  currentId: string | null;
  running: readonly RunSummary[];
  all: readonly RunSummary[];
}): RunSelectionDecision {
  if (input.source === "explicit" || input.source === "user") {
    return { keep: true, id: input.currentId };
  }
  if (input.running.length > 0) {
    if (
      input.currentId !== null &&
      input.running.some((run) => run.id === input.currentId)
    ) {
      return { keep: true, id: input.currentId };
    }
    return { keep: false, id: input.running[0]?.id ?? null };
  }
  if (input.mode === "running") return { keep: false, id: null };
  const combined = combineRunLists(input.running, input.all);
  if (
    input.currentId !== null &&
    combined.some((run) => run.id === input.currentId)
  )
    return { keep: true, id: input.currentId };
  return { keep: false, id: combined[0]?.id ?? null };
}

/** Prefer a live or failing step when the inspector is opened implicitly. */
export function preferredAgentId(
  agents: readonly Agent[],
  explicitId: string | null = null,
): string | null {
  if (explicitId !== null && agents.some((agent) => agent.id === explicitId))
    return explicitId;
  const preferred =
    agents.find((agent) => agent.status === "running") ??
    agents.find((agent) => agent.status === "failed") ??
    agents.find((agent) => agent.status === "blocked") ??
    agents[0];
  return preferred?.id ?? null;
}

export function runStepProgress(agents: readonly Agent[]): {
  total: number;
  done: number;
  running: number;
  failed: number;
} {
  const counts = { total: agents.length, done: 0, running: 0, failed: 0 };
  for (const agent of agents) {
    if (agent.status === "running") counts.running += 1;
    if (agent.status === "failed") counts.failed += 1;
    if (
      agent.status === "succeeded" ||
      agent.status === "skipped" ||
      agent.status === "cancelled"
    ) {
      counts.done += 1;
    }
  }
  return counts;
}

const AGENT_PRIORITY: Record<string, number> = {
  running: 0,
  failed: 1,
  blocked: 2,
  paused: 3,
  interrupted: 3,
  pending: 4,
  succeeded: 5,
  skipped: 6,
  cancelled: 6,
};

/**
 * Large waves show a first handful, but never hide the current or failing
 * work behind completed rows. The caller renders a real "N more" control.
 */
export function prioritizeAgents(
  agents: readonly Agent[],
  limit = 4,
): { ordered: Agent[]; visible: Agent[]; hidden: number } {
  const ordered = agents
    .map((agent, index) => ({
      agent,
      index,
      rank: AGENT_PRIORITY[agent.status] ?? 5,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.agent);
  return {
    ordered,
    visible: ordered.slice(0, Math.max(0, limit)),
    hidden: Math.max(0, ordered.length - limit),
  };
}

/** Empty objects, arrays and blank strings are not useful disclosures. */
export function hasMeaningfulValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object")
    return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

export function normalizeQuery(search: string): QueryState {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  const filter = params.get("filter");
  const mode = params.get("mode") ?? params.get("status");
  return {
    run: params.get("run") ?? undefined,
    agent: params.get("agent") ?? undefined,
    view:
      view === "all" ||
      view === "workflow" ||
      view === "agents" ||
      view === "goals"
        ? view
        : undefined,
    filter:
      filter !== null && RUN_FILTERS.includes(filter as RunFilter)
        ? filter
        : undefined,
    tab: params.get("tab") ?? undefined,
    task: params.get("task") ?? undefined,
    mode: mode === "all" || mode === "running" ? mode : undefined,
  };
}

export type InspectorTab = "conversation" | "activity" | "details";

export function normalizeInspectorTab(value: string | undefined): InspectorTab {
  if (value === "activity") return "activity";
  if (
    value === "details" ||
    value === "config" ||
    value === "tasks" ||
    value === "diagnostics"
  ) {
    return "details";
  }
  return "conversation";
}

/** A task deep link opens Details unless an explicit tab route wins. */
export function inspectorTabForQuery(query: {
  tab?: string;
  task?: string;
}): InspectorTab {
  if (query.tab !== undefined) return normalizeInspectorTab(query.tab);
  if (query.task !== undefined) return "details";
  return "conversation";
}

function projectName(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : dir;
}

function normalizeProject(value: unknown): ProjectInfo {
  if (typeof value === "string") {
    return { dir: value, name: projectName(value) };
  }
  if (!isRecord(value)) return {};
  const dir = firstString(value, "dir", "directory", "path", "root");
  return {
    id: firstString(value, "id", "projectId"),
    name: firstString(value, "name", "title", "label") ?? projectName(dir),
    dir,
  };
}

function normalizeSection(
  value: unknown,
  index: number,
): PresentationSection | null {
  if (!isRecord(value)) return null;
  const kind = firstString(value, "kind", "type");
  if (!kind || !SECTION_KINDS.includes(kind as SectionKind)) return null;
  const id = firstString(value, "id") ?? `${kind}-${index}`;
  return {
    id,
    title: firstString(value, "title") ?? titleForSection(kind as SectionKind),
    kind: kind as SectionKind,
    module: firstString(value, "module", "moduleId"),
  };
}

export function normalizePresentation(value: unknown): Presentation {
  if (!isRecord(value)) return {};
  const layout = asString(value.layout);
  const rawSections = value.sections;
  let sections: PresentationSection[] | undefined;
  if (Array.isArray(rawSections)) {
    sections = rawSections.flatMap((entry, index) => {
      const section = normalizeSection(entry, index);
      return section ? [section] : [];
    });
  }
  return {
    title: firstString(value, "title"),
    layout:
      layout === "workflow" || layout === "agents" || layout === "goals"
        ? layout
        : undefined,
    sections,
  };
}

export function normalizePresentations(
  value: unknown,
): Record<string, Presentation> {
  if (!isRecord(value)) return {};
  const result: Record<string, Presentation> = {};
  for (const [strategy, configuration] of Object.entries(value)) {
    result[strategy] = normalizePresentation(configuration);
  }
  return result;
}

function normalizeModules(value: unknown): ModuleInfo[] {
  return asArray(value).flatMap((entry, index) => {
    if (typeof entry === "string") {
      return [{ id: entry, title: entry }];
    }
    if (!isRecord(entry)) return [];
    const id = firstString(entry, "id", "moduleId", "name");
    if (!id) return [];
    const section = normalizeSection(entry.section, index);
    return [
      {
        id,
        title: firstString(entry, "title", "label", "name") ?? id,
        ...(section ? { section } : {}),
      },
    ];
  });
}

function normalizeDemo(value: unknown): DemoInfo {
  if (value === true) return { enabled: true };
  if (value === false || value === undefined || value === null) {
    return { enabled: false };
  }
  if (typeof value === "string") return { enabled: true, label: value };
  if (isRecord(value)) {
    return {
      enabled:
        asBoolean(pick(value, "enabled", "active", "on", "demo")) ?? true,
      label: firstString(value, "label", "name", "mode", "title"),
    };
  }
  return { enabled: true };
}

export function normalizeBootstrap(value: unknown): Bootstrap {
  const record = isRecord(value) ? value : {};
  return {
    project: normalizeProject(record.project),
    presentations: normalizePresentations(record.presentation),
    modules: normalizeModules(record.modules),
    demo: normalizeDemo(record.demo),
  };
}

function normalizeStatusCounts(value: unknown): StatusCounts | undefined {
  if (!isRecord(value)) return undefined;
  const byStatus: Record<string, number> = {};
  if (isRecord(value.byStatus)) {
    for (const [key, countValue] of Object.entries(value.byStatus)) {
      const countNumber = asNumber(countValue);
      if (countNumber !== undefined) byStatus[key] = countNumber;
    }
  }
  return {
    total: asNumber(value.total) ?? 0,
    completed: asNumber(value.completed) ?? 0,
    current: asNumber(value.current) ?? 0,
    byStatus,
  };
}

function normalizeRunAgentSummary(value: unknown): RunAgentSummary | null {
  if (!isRecord(value)) return null;
  const id = firstString(value, "id", "agentId");
  if (!id) return null;
  return {
    id,
    status: normalizeAgentStatus(value.status),
    waveId: firstString(value, "waveId", "phaseId") ?? "wave-1",
    kind: firstString(value, "kind", "type") ?? "agent",
  };
}

function normalizeRunSummary(value: unknown): RunSummary | null {
  if (!isRecord(value)) return null;
  const id = firstString(value, "id", "runId", "run");
  if (!id) return null;
  return {
    id,
    name: firstString(value, "name", "title", "label"),
    status: normalizeRunStatus(value.status),
    strategy: firstString(value, "strategy", "strategyId") ?? "unknown",
    adapter:
      firstString(value, "adapter", "adapterId", "provider") ?? "unknown",
    createdAt:
      asTimestamp(pick(value, "createdAt", "created", "startedAt")) ?? 0,
    updatedAt:
      asTimestamp(
        pick(value, "updatedAt", "updated", "modifiedAt", "finishedAt"),
      ) ?? 0,
    project: normalizeProject(value.project),
    sealed: asBoolean(value.sealed),
    stopped: asBoolean(value.stopped),
    error: firstString(value, "error"),
    agents: asArray(value.agents)
      .map(normalizeRunAgentSummary)
      .filter((agent): agent is RunAgentSummary => agent !== null),
  };
}

export function normalizeRuns(value: unknown): RunSummary[] {
  let candidates: unknown[] = [];
  if (Array.isArray(value)) candidates = value;
  else if (isRecord(value)) {
    const nested = pick(value, "runs", "items", "records", "data");
    candidates = Array.isArray(nested) ? nested : [value];
  }
  return candidates
    .map(normalizeRunSummary)
    .filter((run): run is RunSummary => run !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function normalizeAgent(value: unknown, waveId?: string): Agent | null {
  if (!isRecord(value)) return null;
  const agentId = firstString(value, "agentId", "id", "stepId", "agent");
  if (!agentId) return null;
  return {
    id: agentId,
    stepId: firstString(value, "id", "stepKey") ?? agentId,
    waveId:
      firstString(value, "waveId", "wave", "phaseId") ?? waveId ?? "wave-1",
    phaseId: firstString(value, "phaseId", "phase"),
    kind: firstString(value, "kind", "type") ?? "agent",
    status: normalizeAgentStatus(value.status),
    profileId: firstString(value, "profileId", "profile"),
    adapter:
      firstString(value, "adapter", "adapterId", "provider") ?? "unknown",
    model: firstString(value, "model", "modelId"),
    turns: asNumber(pick(value, "turns", "turnCount", "turnsUsed")) ?? 0,
    session: firstString(value, "session", "sessionId"),
    reason: firstString(value, "reason", "detail", "message"),
    blocker: firstString(value, "blocker", "error"),
    attempts: asNumber(value.attempts),
    startedAt: asTimestamp(pick(value, "startedAt", "started")),
    finishedAt: asTimestamp(pick(value, "finishedAt", "finished")),
    counts: normalizeStatusCounts(value.counts),
    raw: value,
  };
}

function normalizeWave(value: unknown, index: number): Wave | null {
  if (!isRecord(value)) return null;
  const waveId =
    firstString(value, "waveId", "id", "phaseId") ?? `wave-${index + 1}`;
  return {
    waveId,
    phaseId: firstString(value, "phaseId", "phase"),
    index: asNumber(value.index) ?? index,
    status: normalizeWaveStatus(value.status),
    startedAt: asTimestamp(value.startedAt),
    finishedAt: asTimestamp(value.finishedAt),
    counts: normalizeStatusCounts(value.counts),
    agents: [],
  };
}

function normalizeArtifact(value: unknown): Artifact | null {
  if (!isRecord(value)) return null;
  const id = firstString(value, "id", "artifactId", "name");
  if (!id) return null;
  return {
    id,
    type: firstString(value, "type", "kind") ?? "unknown",
    required: asBoolean(value.required) ?? false,
    state: firstString(value, "state", "status") ?? "declared",
    error: firstString(value, "error", "message"),
  };
}

function normalizeGoal(value: unknown, index: number): Goal | null {
  if (typeof value === "string") {
    return { id: `goal-${index + 1}`, title: value, status: "unknown" };
  }
  if (!isRecord(value)) return null;
  const progressRaw = asNumber(
    pick(value, "progress", "percent", "completion"),
  );
  return {
    id: firstString(value, "id", "goalId") ?? `goal-${index + 1}`,
    title:
      firstString(value, "title", "goal", "objective", "name") ??
      "Untitled goal",
    status: firstString(value, "status", "state") ?? "unknown",
    turns: asNumber(pick(value, "turns", "turnCount", "turnsUsed")),
    maxTurns: asNumber(pick(value, "maxTurns", "turnLimit", "limit")),
    progress:
      progressRaw === undefined
        ? undefined
        : progressRaw > 1
          ? Math.min(1, progressRaw / 100)
          : Math.max(0, progressRaw),
    detail: firstString(value, "detail", "reason", "summary", "lastResult"),
    agentId: firstString(value, "agentId", "agent"),
  };
}

function unwrapEntity(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  for (const key of ["run", "snapshot", "detail", "data"]) {
    if (isRecord(value[key])) return value[key];
  }
  return value;
}

function normalizeRunConfig(
  value: unknown,
  summary: RunSummary | null,
  header: Record<string, unknown>,
): RunConfig {
  const config = isRecord(value) ? value : {};
  return {
    profileId:
      firstString(config, "profileId", "profile") ??
      firstString(header, "profileId", "profile"),
    model: firstString(config, "model", "modelId"),
    adapter:
      firstString(config, "adapter", "adapterId") ??
      summary?.adapter ??
      "unknown",
    strategy:
      firstString(config, "strategy", "strategyId") ??
      summary?.strategy ??
      "unknown",
    planDigest:
      firstString(config, "planDigest", "digest") ??
      firstString(header, "planDigest"),
    maxConcurrent:
      asNumber(pick(config, "maxConcurrent", "limit")) ??
      asNumber(pick(header, "maxConcurrent", "limit")),
    settings: config.settings,
  };
}

/**
 * Attach steps to their phase. Phase and step records share `waveId`, but a
 * step may arrive without a phase; it gets a synthetic phase so nothing is
 * dropped from the operator view.
 */
function attachAgents(waves: Wave[], agents: Agent[]): Wave[] {
  const byWave = new Map(waves.map((wave) => [wave.waveId, wave]));
  for (const agent of agents) {
    let wave = byWave.get(agent.waveId);
    if (!wave) {
      wave = {
        waveId: agent.waveId,
        index: waves.length,
        status: "pending",
        agents: [],
      };
      waves.push(wave);
      byWave.set(agent.waveId, wave);
    }
    wave.agents.push(agent);
  }
  for (const wave of waves) {
    if (wave.agents.length === 0) continue;
    const statuses = wave.agents.map((agent) => agent.status);
    if (wave.status === "pending") {
      if (statuses.some((status) => status === "running"))
        wave.status = "running";
      else if (statuses.some((status) => status === "failed"))
        wave.status = "failed";
      else if (statuses.every((status) => status === "succeeded")) {
        wave.status = "completed";
      }
    }
  }
  return waves.sort((a, b) => a.index - b.index);
}

export function normalizeRunDetail(value: unknown): RunDetail {
  const record = unwrapEntity(value);
  const summary = normalizeRunSummary(record);
  const header = isRecord(record.header) ? record.header : {};
  const id =
    summary?.id ??
    firstString(record, "id", "runId") ??
    firstString(header, "id") ??
    "unknown";

  const waves = asArray(record.waves)
    .map(normalizeWave)
    .filter((wave): wave is Wave => wave !== null);
  const agents = asArray(record.agents)
    .map((agent) => normalizeAgent(agent))
    .filter((agent): agent is Agent => agent !== null);
  const attached = attachAgents(waves, agents);

  const artifacts = asArray(record.artifacts)
    .map(normalizeArtifact)
    .filter((artifact): artifact is Artifact => artifact !== null);

  const rawGoals = pick(record, "goals", "goal", "objectives");
  const goalCandidates = Array.isArray(rawGoals)
    ? rawGoals
    : rawGoals === undefined || rawGoals === null
      ? []
      : [rawGoals];
  const goals = goalCandidates
    .map(normalizeGoal)
    .filter((goal): goal is Goal => goal !== null);

  const project =
    normalizeProject(record.project).dir !== undefined
      ? normalizeProject(record.project)
      : normalizeProject(header.project);

  const status =
    summary?.status ??
    normalizeRunStatus(pick(record, "status", "state") ?? header.status);

  return {
    id,
    name:
      summary?.name ??
      firstString(record, "name") ??
      firstString(header, "name"),
    status,
    strategy:
      summary?.strategy ??
      firstString(record, "strategy") ??
      firstString(header, "strategy") ??
      "unknown",
    adapter:
      summary?.adapter ??
      firstString(record, "adapter") ??
      firstString(header, "adapter") ??
      "unknown",
    createdAt:
      summary?.createdAt ??
      asTimestamp(pick(record, "createdAt", "created")) ??
      asTimestamp(header.createdAt) ??
      0,
    updatedAt:
      summary?.updatedAt ??
      asTimestamp(pick(record, "updatedAt", "updated")) ??
      asTimestamp(header.updatedAt) ??
      0,
    project,
    sealed: asBoolean(record.sealed) ?? asBoolean(header.sealed) ?? false,
    stopped: asBoolean(record.stopped) ?? asBoolean(header.stopped) ?? false,
    source: firstString(record, "source"),
    config: normalizeRunConfig(record.config, summary, header),
    presentation: isRecord(record.presentation)
      ? normalizePresentation(record.presentation)
      : undefined,
    waves: attached,
    agents,
    artifacts,
    goals,
    activeTurns: asNumber(header.activeTurns),
    revision: asNumber(pick(header, "revision")) ?? asNumber(record.revision),
    predecessorId: firstString(header, "predecessorId"),
    successorId: firstString(header, "successorId"),
    lifecycleReason: firstString(header, "lifecycleReason"),
    error:
      summary?.error ??
      firstString(record, "error") ??
      (status === "failed"
        ? firstString(header, "lifecycleReason")
        : undefined),
    raw: record,
  };
}

function pageCursor(record: Record<string, unknown>): string | undefined {
  const raw = pick(record, "nextCursor", "cursor", "next", "after");
  if (raw === undefined || raw === null || raw === "") return undefined;
  return String(raw);
}

export function normalizeActivityPage(value: unknown): Page<ActivityEvent> {
  let record: Record<string, unknown> = isRecord(value) ? value : {};
  if (!Array.isArray(value) && isRecord(value)) {
    for (const key of ["activity", "page", "data"]) {
      if (isRecord(value[key])) {
        record = value[key];
        break;
      }
    }
  }
  const candidates = Array.isArray(value)
    ? value
    : asArray(pick(record, "records", "entries", "events", "items", "logs"));
  const items = candidates.flatMap((entry, index) => {
    if (!isRecord(entry)) return [];
    const seq = asNumber(entry.seq) ?? index;
    const id = firstString(entry, "id", "eventId") ?? `seq-${seq}`;
    const type = firstString(entry, "type", "event", "kind", "name") ?? "event";
    const levelRaw = firstString(entry, "level", "severity");
    const level =
      levelRaw === "error" || /error|fail/i.test(type)
        ? "error"
        : levelRaw === "warn" || levelRaw === "warning" || /warn/i.test(type)
          ? "warn"
          : "info";
    return [
      {
        id,
        seq,
        type,
        at: asTimestamp(pick(entry, "at", "timestamp", "createdAt", "time")),
        message:
          firstString(entry, "summary", "message", "text", "detail") ??
          firstString(entry, "omitted"),
        level,
        waveId: firstString(entry, "waveId", "wave", "phaseId"),
        agentId: firstString(entry, "agentId", "agent"),
        code: firstString(entry, "code"),
        state: firstString(entry, "state"),
        omitted: firstString(entry, "omitted"),
        data: pick(entry, "data", "details", "payload", "metadata"),
      } satisfies ActivityEvent,
    ];
  });
  return {
    items,
    nextCursor: pageCursor(record),
  };
}

function historyParts(value: unknown): HistoryPart[] {
  return asArray(value).flatMap((entry, index) => {
    if (!isRecord(entry)) return [];
    const kindRaw = firstString(entry, "kind", "type");
    const kind =
      kindRaw === "text" || kindRaw === "tool" || kindRaw === "reasoning"
        ? kindRaw
        : "unknown";
    return [
      {
        id: firstString(entry, "id") ?? `part-${index}`,
        kind,
        type: firstString(entry, "type"),
        name: firstString(entry, "name"),
        status: firstString(entry, "status"),
        text: firstString(entry, "text"),
        state: firstString(entry, "state") ?? "included",
        length: asNumber(entry.length),
      } satisfies HistoryPart,
    ];
  });
}

function usageRecord(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    const valueNumber = asNumber(entry);
    if (valueNumber !== undefined) result[key] = valueNumber;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function normalizeHistoryMessage(
  value: unknown,
  index: number,
): HistoryMessage | null {
  if (!isRecord(value)) return null;
  const roleRaw = firstString(value, "role");
  const role =
    roleRaw === "assistant" || roleRaw === "user"
      ? roleRaw
      : roleRaw === "system"
        ? "system"
        : "unknown";
  const parts = historyParts(value.parts);
  const reasoningCount = parts.filter(
    (part) => part.kind === "reasoning",
  ).length;
  const modelValue = value.model;
  const model = isRecord(modelValue)
    ? [
        firstString(modelValue, "providerID", "provider"),
        firstString(modelValue, "id"),
      ]
        .filter(Boolean)
        .join("/")
    : firstString(value, "model");
  return {
    id: firstString(value, "id", "messageId") ?? `message-${index}`,
    role,
    text: firstString(value, "text", "content", "message") ?? "",
    textState: firstString(value, "textState"),
    at: asTimestamp(pick(value, "createdAt", "at", "timestamp")),
    completedAt: asTimestamp(value.completedAt),
    model: model || undefined,
    usage: usageRecord(value.usage),
    parts,
    omissions: asArray(value.omissions).filter(
      (entry): entry is string => typeof entry === "string",
    ),
    reasoningCount,
  };
}

export function normalizeHistoryPage(
  value: unknown,
): Page<HistoryMessage, HistoryMeta> {
  let record: Record<string, unknown> = isRecord(value) ? value : {};
  if (!Array.isArray(value) && isRecord(value)) {
    for (const key of ["history", "page", "data"]) {
      if (isRecord(value[key])) {
        record = value[key];
        break;
      }
    }
  }
  const candidates = Array.isArray(value)
    ? value
    : asArray(
        pick(record, "messages", "records", "entries", "items", "history"),
      );
  const items = candidates
    .map(normalizeHistoryMessage)
    .filter((message): message is HistoryMessage => message !== null)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const reasoningValue = isRecord(record.reasoning) ? record.reasoning : {};
  const meta: HistoryMeta = {
    state: firstString(record, "state") ?? "ok",
    reason: firstString(record, "reason", "error"),
    total: asNumber(record.total) ?? items.length,
    truncated: asBoolean(record.truncated) ?? false,
    provider: firstString(record, "provider"),
    sessionId: firstString(record, "sessionId"),
    capturedAt: asTimestamp(record.capturedAt),
    hasOmissions: asBoolean(record.hasOmissions) ?? false,
    reasoning: {
      present: asBoolean(reasoningValue.present) ?? false,
      parts: asNumber(reasoningValue.parts) ?? 0,
      reportedTokens: asNumber(reasoningValue.reportedTokens),
    },
    usage: usageRecord(record.usage),
  };
  return {
    items,
    nextCursor: pageCursor(record),
    meta,
  };
}

function dependencyIds(value: unknown): string[] {
  return asArray(value).flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (!isRecord(entry)) return [];
    const id = firstString(entry, "id", "issueId", "dependencyId");
    return id ? [id] : [];
  });
}

export function normalizeBoardTask(value: unknown): BoardTask | null {
  if (!isRecord(value)) return null;
  const id = firstString(value, "id", "issueId");
  if (!id) return null;
  const priorityRaw = pick(value, "priority", "prio");
  return {
    id,
    title: firstString(value, "title", "name", "summary") ?? id,
    status: firstString(value, "status", "state") ?? "open",
    priority:
      typeof priorityRaw === "number"
        ? `P${priorityRaw}`
        : asString(priorityRaw),
    type: firstString(value, "issue_type", "type", "kind"),
    assignee: firstString(value, "assignee", "owner"),
    description: firstString(value, "description", "body", "detail"),
    dependencies: dependencyIds(value.dependencies),
    blockedBy: dependencyIds(
      pick(value, "blocked_by", "blockedBy", "blockers", "dependsOn"),
    ),
    raw: value,
  };
}

export function normalizeBoard(value: unknown): BoardData {
  if (Array.isArray(value)) {
    return {
      state: "available",
      tasks: value
        .map(normalizeBoardTask)
        .filter((task): task is BoardTask => task !== null),
    };
  }
  if (!isRecord(value)) {
    return { state: "available", tasks: [] };
  }
  const state = value.state === "unavailable" ? "unavailable" : "available";
  const issues = pick(value, "issues", "tasks", "ready", "items");
  return {
    state,
    tasks: asArray(issues)
      .map(normalizeBoardTask)
      .filter((task): task is BoardTask => task !== null),
    reason: firstString(value, "reason", "error"),
    workspace: isRecord(value.workspace) ? value.workspace : undefined,
  };
}

export function normalizeRunTasks(value: unknown): RunTasks {
  if (Array.isArray(value)) {
    return {
      state: "available",
      runId: "",
      tasks: value
        .map(normalizeBoardTask)
        .filter((task): task is BoardTask => task !== null),
    };
  }
  if (!isRecord(value)) {
    return { state: "available", runId: "", tasks: [] };
  }
  return {
    state: value.state === "unavailable" ? "unavailable" : "available",
    runId: firstString(value, "runId") ?? "",
    agent: firstString(value, "agent", "agentId"),
    tasks: asArray(value.tasks)
      .map(normalizeBoardTask)
      .filter((task): task is BoardTask => task !== null),
    reason: firstString(value, "reason", "error"),
  };
}

export function normalizeBoardTaskDetail(value: unknown): BoardTaskDetail {
  if (!isRecord(value)) return { state: "unavailable" };
  if (isRecord(value.issue)) {
    return {
      state: value.state === "unavailable" ? "unavailable" : "available",
      task: normalizeBoardTask(value.issue) ?? undefined,
      reason: firstString(value, "reason", "error"),
    };
  }
  if (isRecord(value.task)) {
    return {
      state: value.state === "unavailable" ? "unavailable" : "available",
      task: normalizeBoardTask(value.task) ?? undefined,
      reason: firstString(value, "reason", "error"),
    };
  }
  const task = normalizeBoardTask(value);
  return task
    ? { state: "available", task }
    : {
        state: "unavailable",
        reason: firstString(value, "reason", "error") ?? "Issue unavailable",
      };
}

export function normalizeModulePayload(value: unknown): ModulePayload {
  if (!isRecord(value)) return { state: "unknown", data: value };
  const stateRaw = firstString(value, "state");
  const state =
    stateRaw === "available" || stateRaw === "unavailable"
      ? stateRaw
      : "unknown";
  const moduleValue = isRecord(value.module) ? value.module : undefined;
  const moduleId = moduleValue ? firstString(moduleValue, "id") : undefined;
  return {
    state,
    module: moduleValue
      ? {
          id: moduleId ?? "module",
          title: firstString(moduleValue, "title") ?? moduleId ?? "Module",
          section: normalizeSection(moduleValue.section, 0) ?? undefined,
        }
      : undefined,
    data: value.data,
    reason: firstString(value, "reason", "error"),
  };
}

export function mergeActivity(
  previous: ActivityEvent[],
  incoming: ActivityEvent[],
): ActivityEvent[] {
  const map = new Map<string, ActivityEvent>();
  for (const event of [...previous, ...incoming]) map.set(event.id, event);
  return [...map.values()].sort((a, b) => b.seq - a.seq);
}

export function mergeHistory(
  previous: HistoryMessage[],
  incoming: HistoryMessage[],
): HistoryMessage[] {
  const map = new Map<string, HistoryMessage>();
  for (const message of [...previous, ...incoming])
    map.set(message.id, message);
  return [...map.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

export function titleForSection(kind: SectionKind): string {
  switch (kind) {
    case "overview":
      return "Overview";
    case "timeline":
      return "Timeline";
    case "agents":
      return "Agents";
    case "goals":
      return "Goals";
    case "tasks":
      return "Tasks";
    case "activity":
      return "Activity";
    case "diagnostics":
      return "Diagnostics";
    case "artifacts":
      return "Artifacts";
    case "module":
      return "Module";
  }
}

export function fallbackPresentation(): Presentation {
  return {
    title: "Run",
    layout: "workflow",
    sections: [
      { id: "overview", title: "Overview", kind: "overview" },
      { id: "timeline", title: "Timeline", kind: "timeline" },
      { id: "agents", title: "Agents", kind: "agents" },
      { id: "activity", title: "Activity", kind: "activity" },
      { id: "artifacts", title: "Artifacts", kind: "artifacts" },
      { id: "diagnostics", title: "Diagnostics", kind: "diagnostics" },
    ],
  };
}

/** Prefer the run's resolved presentation, then the bootstrap map. */
export function presentationFor(
  run: RunDetail | null,
  summary: RunSummary | null,
  bootstrap: Bootstrap | null,
): Presentation {
  if (run?.presentation) return run.presentation;
  const strategy = run?.strategy ?? summary?.strategy;
  if (strategy && bootstrap?.presentations[strategy]) {
    return bootstrap.presentations[strategy];
  }
  return fallbackPresentation();
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

export function firstLine(value: string, limit = 140): string {
  const line = value.split(/\r?\n/).find((part) => part.trim() !== "") ?? "";
  const text = line.trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function goalFromAgent(agent: Agent, runName?: string): Goal {
  return {
    id: agent.id,
    title:
      runName?.trim() ||
      (agent.kind === "agent"
        ? `Agent ${agent.id}`
        : `${titleForKind(agent.kind)} ${agent.id}`),
    status: agent.status,
    turns: agent.turns,
    detail: agent.reason ?? agent.blocker,
    agentId: agent.id,
  };
}

function titleForKind(kind: string): string {
  return kind
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}
