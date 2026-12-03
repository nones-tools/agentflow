import type { HistoryCapability } from "./history";
/**
 * Shared contracts for AgentFlow.
 *
 * These names are part of the cross-package contract in docs/contracts.md.
 * Strategies and providers should import them with `import type`.
 */

import type { DrainOptions, DrainReport } from "./protocol";

export interface Profile {
  id: string;
  adapter: string;
  settings: Record<string, unknown>;
  model?: string;
  quotaGroup?: string;
  maxConcurrent?: number;
  initialConcurrent?: number;
  startsPerSecond?: number;
}

/**
 * Server-side defaults for one agent. The daemon merges these before an agent
 * is admitted, so `skillDirectories` and `contextFiles` inside `settings` are
 * applied exactly like values an agent declared in its script.
 *
 * Precedence: explicit agent script fields, then the named preset selected by
 * `AgentSpec.preset`, then the global `agentDefaults`.
 */
export interface AgentDefaults {
  profile?: string;
  model?: string;
  settings?: Record<string, unknown>;
}

export interface AgentSpec {
  id: string;
  prompt: string;
  cwd: string;
  profile?: string;
  model?: string;
  settings?: Record<string, unknown>;
  /**
   * Name of a configured subagent preset. Presets are never inferred; an agent
   * opts in explicitly and an unknown name is rejected before admission.
   */
  preset?: string;
  strategy?: string;
  strategyInput?: unknown;
}

export interface WaveSpec {
  id: string;
  agents: AgentSpec[];
  /**
   * Reserve this wave position without admitting work. A hole is persisted in
   * order, holds every later wave, and is filled by a later `append` with the
   * same wave id. A hole cannot declare agents.
   */
  hole?: boolean;
}

export type ArtifactType = "json" | "text" | "file";

export interface ArtifactDeclaration {
  id: string;
  type: ArtifactType;
  required?: boolean;
  schema?: Record<string, unknown>;
}

/**
 * Engine address of a non-agent step. It is `waveId/stepId`; a `/` is never an
 * engine agent ID, so step coordinates and agent IDs can never collide.
 */
export interface PlanStepRef {
  waveId: string;
  id: string;
}

/**
 * One non-agent step the engine binds to a trusted registry handler. The plan
 * only ever carries the handler *name* (and optional version pin); executable
 * text kept in a template source is rejected by plan validation.
 */
export interface PlanHandlerStep {
  /** Stable engine step ID, unique within its wave. */
  id: string;
  kind: "script" | "gate";
  /** Registry handler name; never executable source. */
  handler: string;
  /** When set, the registered handler must report exactly this version. */
  handlerVersion?: string;
  /** Steps that must settle before this one is admitted. */
  dependsOn?: PlanStepRef[];
  /** Prose only: a reusable, non-executable note for operators. */
  description?: string;
  waveId: string;
  cwd?: string;
}

export interface RunPlan {
  waves: WaveSpec[];
  profile?: string;
  artifacts?: ArtifactDeclaration[];
  sealed?: boolean;
  /** Trusted script steps, keyed by their wave. */
  scripts?: PlanHandlerStep[];
  /** Trusted verification gates, keyed by their wave. */
  gates?: PlanHandlerStep[];
  /** Persisted plan metadata (phases, rounds, steps, strategy envelope). */
  metadata?: RunPlanMetadata;
}

/**
 * Trusted context for one script or gate handler invocation. Non-agent steps do
 * not consume provider quota and are never re-admitted after an unknown effect
 * without an explicit operator decision.
 */
export interface PlanHandlerContext {
  runId: string;
  waveId: string;
  stepId: string;
  kind: "script" | "gate";
  handler: string;
  handlerVersion: string;
  /** The step's declared cwd (the round's phase cwd). */
  cwd: string;
  /** Steps discovered by the persisted plan that precede this one. */
  dependsOn: readonly PlanStepRef[];
  /** Known results of this run's steps that settled before admission. */
  upstream: ReadonlyMap<string, unknown>;
  signal?: AbortSignal;
}

/**
 * Raw handler output. `artifacts` uses plan artifact IDs; `data` is a bounded,
 * JSON-serializable value that becomes the result a gate verifies.
 */
export interface PlanHandlerOutput {
  status: "succeeded" | "failed";
  /** Gate verdict only. A script ignores it; a gate defaults to passed. */
  passed?: boolean;
  data?: unknown;
  artifacts?: Record<string, unknown>;
  reason?: string;
}

/** One trusted, versioned handler the daemon may run for a plan step. */
export interface PlanHandler {
  /** Exact handler name referenced by `PlanHandlerStep.handler`. */
  name: string;
  /** Monotonic handler revision. Recorded in every result. */
  version: string;
  kind: "script" | "gate";
  run: (
    context: PlanHandlerContext,
  ) => PlanHandlerOutput | Promise<PlanHandlerOutput>;
}

/** Durable state of one persisted non-agent step. */
export type PlanStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "blocked"
  | "cancelled";

/**
 * One durable result row for a script or gate. A running row without a result
 * is an unknown effect: recovery pauses it instead of replaying it.
 */
export interface PlanStepResult {
  runId: string;
  waveId: string;
  stepId: string;
  kind: "script" | "gate";
  handler: string;
  handlerVersion: string;
  status: PlanStepStatus;
  passed?: boolean;
  data?: unknown;
  reason?: string;
  error?: string;
  /** Declared working directory of the step. */
  cwd?: string;
  /** Step coordinates this step waited on, as declared by the plan. */
  dependsOn?: PlanStepRef[];
  /** Immutable attempt that produced the row. */
  attemptId: string;
  startedAt: number;
  finishedAt?: number;
  /** Source run of a reused result, when a successor kept it. */
  reusedFrom?: string;
}

export interface RunRequest {
  id?: string;
  strategy: string;
  input: unknown;
  profile?: string;
  /** Optional mutable display name persisted with the run. Names may repeat. */
  name?: string;
  /** Canonical project directory; `projectId` is derived from it when omitted. */
  projectDir?: string;
  /** Canonical project identity; defaults to `canonicalProjectId(projectDir)`. */
  projectId?: string;
  /**
   * SHA-256 of the exact script entry bytes that issued this start. Set by the
   * CLI's snapshot step; absent for embedded clients and legacy scripts.
   */
  scriptDigest?: string;
  /**
   * Identity of one script invocation. Every run created by the same
   * invocation shares it, so several runs stay distinct while their shared
   * provenance is still discoverable.
   */
  invocationId?: string;
}

export type TurnStatus =
  "succeeded" | "failed" | "interrupted" | "rate_limited";

export type RateLimitReason = "concurrency" | "rate" | "quota" | "unknown";

export interface RateLimitInfo {
  reason: RateLimitReason;
  retryAfterMs?: number;
  safeToRetry: boolean;
}

export interface TurnResult {
  status: TurnStatus;
  text?: string;
  error?: string;
  rateLimit?: RateLimitInfo;
  artifacts?: Record<string, unknown>;
}

export interface ProviderEvent {
  type: string;
  data?: unknown;
}

export interface TurnRequest {
  sessionId: string;
  turnId: string;
  agent: AgentSpec;
  profile: Profile;
  prompt: string;
  signal?: AbortSignal;
  receipt?: string;
  onReceipt?: (id: string, nativeSessionId?: string) => void;
  sessionConfiguration?: SessionConfiguration;
  onEvent?: (event: ProviderEvent) => void;
}

export interface SendRequest {
  sessionId: string;
  agent: AgentSpec;
  profile: Profile;
  prompt: string;
  delivery: "steer" | "queue";
  messageId: string;
}

export interface CancelRequest {
  sessionId: string;
  agent: AgentSpec;
  profile: Profile;
}

/**
 * Provider-neutral session permissions. The action/resource matcher is owned by
 * the adapter; AgentFlow only passes the validated intent through.
 */
export interface SessionPermission {
  action: string;
  resource: string;
  effect: "allow" | "deny";
}

/**
 * Applied once when a native session is opened, before any prompt. Modules are
 * optional, so an adapter receives this object only when one is configured.
 */
export interface SessionConfiguration {
  /** Session-only instructions. Not global provider configuration. */
  instructions?: string;
  permissions?: readonly SessionPermission[];
}

export interface ProviderModel {
  id: string;
  label?: string;
  provider?: string;
  description?: string;
  default?: boolean;
  reasoningEfforts?: string[];
}

export interface ProviderAdapter {
  id: string;
  listModels?(profile: Profile): Promise<readonly ProviderModel[]>;
  open(
    agent: AgentSpec,
    profile: Profile,
    session?: SessionConfiguration,
  ): Promise<string>;
  turn(request: TurnRequest): Promise<TurnResult>;
  createHistory?(profile: Profile): HistoryCapability | "disabled";
  reconcile?(request: TurnRequest): Promise<TurnResult | undefined>;
  send(request: SendRequest): Promise<{ receipt?: string }>;
  cancel(request: CancelRequest): Promise<void>;
  doctor(profile: Profile): Promise<unknown>;
}

/**
 * Trusted context for one module operation. `cwd` is the admitted agent cwd and
 * is never accepted from model arguments. Operations must use their own
 * configured workspace where the boundary requires it.
 */
export interface AgentFlowModuleOperationContext {
  runId: string;
  agentId: string;
  turnId: string;
  turn: number;
  /** 1-based module call number for this agent. */
  call: number;
  cwd: string;
  signal?: AbortSignal;
}

export interface AgentFlowModuleOperation {
  /** Globally unique, exact name, namespaced by the module id (for example `beads.ready`). */
  name: string;
  description?: string;
  handler: (
    args: unknown,
    context: AgentFlowModuleOperationContext,
  ) => unknown | Promise<unknown>;
}

/**
 * Extensible opt-in server module. Core imports no concrete module.
 */
export interface AgentFlowModule {
  /** Short lowercase id such as `beads`. */
  id: string;
  /** Concise session-only instructions; never a whole board dump. */
  instructions: string;
  operations: readonly AgentFlowModuleOperation[];
  permissions?: readonly SessionPermission[];
}

export interface TurnContext {
  agent: AgentSpec;
  result: TurnResult;
  turns: number;
  elapsedMs: number;
  verify?: (name: string, evidence: unknown) => Promise<boolean>;
}

export interface TurnDecision {
  status: "complete" | "continue" | "paused" | "failed";
  prompt?: string;
  reason?: string;
  artifacts?: Record<string, unknown>;
}

/**
 * One configuration-driven section in a strategy's presentation. This is
 * data only: it never affects compilation, scheduling, persistence or the
 * daemon protocol.
 */
export interface PresentationSection {
  id: string;
  title: string;
  kind:
    | "overview"
    | "timeline"
    | "agents"
    | "goals"
    | "tasks"
    | "activity"
    | "diagnostics"
    | "artifacts"
    | "module";
  module?: string;
}

/**
 * Optional presentation metadata a strategy may declare. UI consumers resolve
 * it with configuration; Core only stores and exposes the data.
 */
export interface PresentationConfiguration {
  title?: string;
  layout?: "workflow" | "agents" | "goals";
  sections?: readonly PresentationSection[];
}

export interface Strategy {
  id: string;
  singleAdapter?: boolean;
  /** Optional UI metadata; has no effect on compilation or execution. */
  presentationConfiguration?: PresentationConfiguration;
  compile(input: unknown): RunPlan;
  decide?(context: TurnContext): Promise<TurnDecision> | TurnDecision;
}

export type Verifier = (evidence: unknown) => boolean | Promise<boolean>;

export type RunStatus =
  "idle" | "running" | "paused" | "completed" | "failed" | "cancelled";

export type WaveStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled";

export type AgentStatus =
  | "pending"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled";

export type TurnState =
  | "admitted"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "rate_limited"
  | "cancelled";

export type ArtifactState = "declared" | "staged" | "missing" | "invalid";

export interface AgentResultSnapshot {
  status?: TurnStatus;
  text?: string;
  error?: string;
  reason?: string;
  artifacts?: Record<string, unknown>;
}

export interface AgentSnapshot {
  id: string;
  waveId: string;
  status: AgentStatus;
  session?: string;
  turns: number;
  strategy: string;
  profile?: string;
  adapter: string;
  prompt: string;
  result?: AgentResultSnapshot;
}

export interface WaveSnapshot {
  id: string;
  index: number;
  status: WaveStatus;
  agents: AgentSnapshot[];
  /** True while this wave is a reserved hole that has not been filled. */
  hole?: boolean;
  /** Persisted script and gate results belonging to this wave. */
  steps?: PlanStepResult[];
}

export interface ArtifactSnapshot {
  id: string;
  type: ArtifactType;
  required: boolean;
  state: ArtifactState;
  error?: string;
}

export interface RunSnapshot {
  id: string;
  status: RunStatus;
  strategy: string;
  /** Mutable display name; absent for legacy or unnamed runs. */
  name?: string;
  /**
   * Operator pause persisted across daemon generations. A stopped run admits no
   * new work until `continueRun` clears it; `status` may still read `paused`
   * for other reasons (quota, recovery, scheduler error).
   */
  stopped?: boolean;
  /** Per-run admission ceiling set by `limitRun`; unset means the group only. */
  maxConcurrent?: number;
  /** Number of in-flight native turns counted against `maxConcurrent`. */
  activeTurns?: number;
  /** Amendment lineage. Immutable once set. */
  predecessorId?: string;
  successorId?: string;
  /** Highest applied plan revision; absent when no amendment was applied. */
  revision?: number;
  profile?: string;
  /** Canonical project identity captured at start. */
  projectId?: string;
  /** Canonical project directory captured at start. */
  projectDir?: string;
  /**
   * SHA-256 of the script entry that issued the start, as recorded on the run.
   * Absent when the client did not supply one or the run predates the column.
   * The digest is a value the client already read; reading the script source
   * is never needed to expose it.
   */
  scriptDigest?: string;
  /** Script invocation that created this run; shared by every run it started. */
  invocationId?: string;
  adapter: string;
  sealed: boolean;
  waves: WaveSnapshot[];
  agents: AgentSnapshot[];
  artifacts: ArtifactSnapshot[];
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface EngineEvent {
  seq: number;
  runId: string;
  type: string;
  at: number;
  waveId?: string;
  agentId?: string;
  data?: unknown;
  /**
   * Durable provenance of the write that produced the event: the daemon
   * generation and, when applicable, the operator action receipt or plan
   * revision it belongs to.
   */
  origin?: EventOrigin;
}

export interface EventOrigin {
  /** Daemon generation that persisted the event. */
  daemon: number;
  /** Operator action receipt that caused the event. */
  actionId?: string;
  /** Plan revision in effect when the event was written. */
  revision?: number;
}

export interface EventOptions {
  after?: number;
  agentId?: string;
}

export interface AppendRequest {
  waves: WaveSpec[];
  /** Trusted script steps appended with these waves, keyed by their wave. */
  scripts?: PlanHandlerStep[];
  /** Trusted verification gates appended with these waves, keyed by their wave. */
  gates?: PlanHandlerStep[];
}

export interface SendOptions {
  prompt: string;
  delivery?: "steer" | "queue";
  fromRun?: string;
  messageId?: string;
}

export interface ResumeOptions {
  prompt?: string;
}

export type MessageState =
  | "queued"
  | "delivering"
  | "delivered"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface MessageSnapshot {
  id: string;
  runId: string;
  agentId: string;
  fromRun?: string;
  delivery: "steer" | "queue";
  state: MessageState;
  receipt?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface QuotaOptions {
  /** Successful native turns required before one slot is added back. */
  rampAfterSuccesses?: number;
  /** Maximum automatic re-admissions for a definite rate-limit rejection. */
  maxRateLimitRetries?: number;
  cooldownMinMs?: number;
  cooldownMaxMs?: number;
}

export interface QuotaGroupSnapshot {
  name: string;
  initialCap: number;
  cap: number;
  maxCap: number;
  active: number;
  cooldownUntil?: number;
  nextStartAt?: number;
  successStreak: number;
  rateLimitStreak: number;
  exhausted: boolean;
}

export interface LimitsSnapshot {
  groups: QuotaGroupSnapshot[];
  at: number;
}

// ------------------------------------------------------- operator operations

export type OperatorActionKind =
  "pause" | "continue" | "limit" | "retry" | "amend" | "drain" | "recover";

/**
 * One durable operator action. Duplicate calls with the same `id` return this
 * record instead of applying the change twice.
 */
export interface OperationReceipt {
  id: string;
  runId: string;
  kind: OperatorActionKind;
  actor: string;
  reason?: string;
  at: number;
  /** The value before the change (for example the previous concurrency cap). */
  oldValue?: unknown;
  newValue?: unknown;
  /** True when an identical earlier request already applied the change. */
  duplicate: boolean;
}

export interface PauseRunOptions {
  /** Stable receipt id; a repeat of the same id is idempotent. */
  actionId?: string;
  actor?: string;
  reason?: string;
}

export type ContinueRunOptions = PauseRunOptions;

export type LimitRunOptions = PauseRunOptions;

export interface RetryRunOptions extends PauseRunOptions {
  /** Restrict the retry to these stable step (agent) keys. */
  steps?: string[];
}

/**
 * Plan amendment. The successor run is created from the amended plan and the
 * predecessor keeps its record, results and a forward `successorId` link.
 */
export interface AmendRunRequest extends PauseRunOptions {
  /** Replacement plan. Validated exactly like a start request plan. */
  input: unknown;
  /** Reuse the source run's strategy by default. */
  strategy?: string;
  /** Explicit successor id; generated when omitted. */
  newRunId?: string;
  /** Defaults to `false`: a preview that persists nothing. */
  apply?: boolean;
}

/** A failed step eligible for `retryRun`. */
export interface RetryCandidate {
  agentId: string;
  waveId: string;
  status: AgentStatus;
  /** `failed` retries its deterministic failure; `blocked` never ran. */
  kind: "failed" | "blocked";
  /** False when an unknown side effect must be resolved first. */
  eligible: boolean;
  blocker?: string;
}

export interface PlanDiffEntry {
  change: "added" | "removed" | "changed";
  scope: "wave" | "agent" | "artifact" | "profile";
  id: string;
  /** Steps whose retained result stays valid. */
  keep: boolean;
}

export interface AmendPreview {
  runId: string;
  revision: number;
  applied: boolean;
  successorId?: string;
  diff: PlanDiffEntry[];
  /** Completed steps whose result would be reused by the successor. */
  reused: string[];
  /** Pending steps invalidated by a semantic change. */
  invalidated: string[];
}

/** One visible outcome of startup reconciliation. */
export interface RecoveryItem {
  runId: string;
  /** Monotonic per-run sequence number; stable across restarts. */
  seq: number;
  waveId?: string;
  agentId?: string;
  /** Non-agent step whose effect is unknown or whose verdict is pending. */
  stepId?: string;
  attemptId?: string;
  /** Daemon generation that observed the recovery decision. */
  daemon: number;
  action: "requeued" | "reconciled" | "interrupted" | "unchanged";
  reason: string;
  /**
   * Set when the step must not be retried automatically because a native
   * effect may have occurred. Present means "review before retry".
   */
  blocker?: string;
  at: number;
}

/** Bounded drain outcome. Concurrent or repeated calls share one record. */
export interface DrainSummary {
  id: string;
  /** `complete` when every admitted step settled inside the grace period. */
  outcome: "complete" | "timeout";
  graceMs: number;
  startedAt: number;
  finishedAt: number;
  /** Default surface: everything admitted by this engine. */
  scope: "daemon" | "run";
  runIds: string[];
  settled: number;
  interrupted: number;
  /** True once the store is released; a second call sees the same summary. */
  closed: boolean;
}

/** Extensible, storage-level lifecycle state for a workflow plan. */
export type PlanPhaseMode = "wave" | "sequence" | "parallel";

export interface PlanPhaseDescriptor {
  id: string;
  index: number;
  /** Name used for inspection; defaults to `id`. */
  name?: string;
  mode: PlanPhaseMode;
  waveIds: string[];
}

export interface PlanRoundDescriptor {
  phaseId: string;
  round: number;
  /** Persisted round decision when a goal gate gated the round. */
  goal?: string;
  reason?: string;
  nextRound?: number;
  evidence?: unknown;
}

export interface PlanStepDescriptor {
  /** Stable step identity: an agent ID or a `<waveId>/<stepId>` step key. */
  id: string;
  phaseId: string;
  waveId: string;
  kind: "agent" | "script" | "gate";
  /** Local step ID for non-agent steps (unique within its wave). */
  stepId?: string;
  /** Steps that must settle before admission. */
  dependsOn?: PlanStepRef[];
  /** Registry handler name and version for a script or gate step. */
  handler?: string;
  handlerVersion?: string;
  /** Declared cwd for a non-agent step. */
  cwd?: string;
  profile?: string;
  model?: string;
}

/**
 * Adapter-neutral strategy envelope persisted with a durable plan. The engine
 * never interprets `payload`; it only round-trips it so recovery can rebind a
 * registered handler by `id` and `version`.
 */
export interface PlanStrategyEnvelope {
  id: string;
  version: number;
  payload?: unknown;
}

export interface RunPlanMetadata {
  version: number;
  phases: PlanPhaseDescriptor[];
  rounds: PlanRoundDescriptor[];
  steps: PlanStepDescriptor[];
  envelope?: PlanStrategyEnvelope;
}

export interface ArtifactOutput {
  id: string;
  type: ArtifactType;
  required: boolean;
  state: ArtifactState;
  value?: unknown;
  path?: string;
}

export interface EngineOptions {
  stateDir: string;
  profiles: Profile[];
  defaultProfile?: string;
  adapters: ProviderAdapter[];
  strategies: Strategy[];
  verifiers?: Record<string, Verifier>;
  quota?: QuotaOptions;
  /** Trusted opt-in modules. Omitted or empty means no module surface at all. */
  modules?: AgentFlowModule[];
  /**
   * Defaults applied by the daemon to every admitted agent before its effective
   * spec is persisted. Omitted means no defaults.
   */
  agentDefaults?: AgentDefaults;
  /**
   * Named subagent presets, selected explicitly by `AgentSpec.preset`. Applied
   * after `agentDefaults` and before the agent's own fields.
   */
  subagents?: Record<string, AgentDefaults>;
  /**
   * Optional lifetime module call cap per agent. Omitted means unlimited.
   * A configured cap still pauses visibly when reached.
   */
  moduleCallLimit?: number;
  /**
   * Trusted script and gate handlers, keyed by exact `name@version`. A plan that
   * references an unregistered handler is rejected before admission; the engine
   * never executes executable text carried by a template.
   */
  handlers?: PlanHandler[];
}

export interface Engine {
  /** Resolves once startup recovery has settled. */
  ready(): Promise<void>;

  start(request: RunRequest): Promise<RunSnapshot>;
  runs(): RunSnapshot[];
  status(id: string): RunSnapshot;
  events(id: string, options?: EventOptions): EngineEvent[];

  append(id: string, request: AppendRequest): Promise<RunSnapshot>;
  send(
    id: string,
    agentId: string,
    options: SendOptions,
  ): Promise<MessageSnapshot>;
  seal(id: string): Promise<RunSnapshot>;
  cancel(id: string): Promise<RunSnapshot>;
  resume(
    id: string,
    agentId: string,
    options?: ResumeOptions,
  ): Promise<RunSnapshot>;

  // ------------------------------------------------- operator lifecycle (RPC)
  /** Persist an operator stop. Known in-flight turns settle by default. */
  pauseRun(id: string, options?: PauseRunOptions): Promise<OperationReceipt>;
  /** Reopen admission and continue persisted ready work. */
  continueRun(
    id: string,
    options?: ContinueRunOptions,
  ): Promise<OperationReceipt>;
  /** Set the per-run admission ceiling without interrupting admitted turns. */
  limitRun(
    id: string,
    maxConcurrent: number,
    options?: LimitRunOptions,
  ): Promise<OperationReceipt>;
  /** Retry eligible failed/blocked steps; never replays unknown effects. */
  retryRun(id: string, options?: RetryRunOptions): Promise<OperationReceipt>;
  /** Preview or apply a plan amendment and link the successor run. */
  amendRun(id: string, request: AmendRunRequest): Promise<AmendPreview>;
  /** Bounded graceful drain; a second call returns the same summary. */
  drain(graceMs?: number): Promise<DrainSummary>;

  /** Durable operator receipts, oldest first. */
  operations(id: string): OperationReceipt[];
  /** Startup reconciliation items for one run (empty before recovery). */
  recovery(id: string): RecoveryItem[];
  /** Persisted plan metadata for a run. */
  plan(id: string): RunPlanMetadata | undefined;
  /** Durable script and gate results for a run, in execution order. */
  steps(id: string): PlanStepResult[];

  limits(): LimitsSnapshot;
  output(id: string, artifactId: string): ArtifactOutput;
  close(): Promise<void>;
}

export interface ServeOptions extends EngineOptions {
  /**
   * Unix socket path. Defaults to `<stateDir>/s.sock`. Keep it short because
   * Unix domain socket paths are limited to about 104 bytes on macOS.
   */
  socketPath?: string;
  rpc?: {
    maxRequestBytes?: number;
    idleTimeoutMs?: number;
    /** Grace used by a drain that does not carry its own deadline. */
    drainGraceMs?: number;
  };
}

export interface ServeHandle {
  socketPath: string;
  /**
   * Graceful drain: starts or joins the single shutdown operation, releases
   * the socket path and the lock, and resolves with the drain report.
   */
  drain(options?: DrainOptions): Promise<DrainReport>;
  close(): Promise<void>;
}

export interface ClientEventsOptions extends EventOptions {
  /** Total time to wait for new events. Defaults to zero (one poll). */
  waitMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface ClientOptions {
  socketPath: string;
  timeoutMs?: number;
}

export interface Client {
  start(request: RunRequest): Promise<RunSnapshot>;
  runs(): Promise<RunSnapshot[]>;
  status(id: string): Promise<RunSnapshot>;
  events(id: string, options?: ClientEventsOptions): Promise<EngineEvent[]>;

  append(id: string, request: AppendRequest): Promise<RunSnapshot>;
  send(
    id: string,
    agentId: string,
    options: SendOptions,
  ): Promise<MessageSnapshot>;
  seal(id: string): Promise<RunSnapshot>;
  cancel(id: string): Promise<RunSnapshot>;
  resume(
    id: string,
    agentId: string,
    options?: ResumeOptions,
  ): Promise<RunSnapshot>;

  limits(): Promise<LimitsSnapshot>;
  output(id: string, artifactId: string): Promise<ArtifactOutput>;

  /**
   * Provisional lifecycle operators. They resolve against the durable engine
   * and fail with `capability` while the daemon does not implement them.
   */
  pauseRun(id: string, options?: PauseRunOptions): Promise<OperationReceipt>;
  continueRun(
    id: string,
    options?: ContinueRunOptions,
  ): Promise<OperationReceipt>;
  limitRun(
    id: string,
    maxConcurrent: number,
    options?: LimitRunOptions,
  ): Promise<OperationReceipt>;
  retryRun(id: string, options?: RetryRunOptions): Promise<OperationReceipt>;
  amendRun(id: string, amendment: AmendRunRequest): Promise<AmendPreview>;
  operations(id: string): Promise<OperationReceipt[]>;
  recovery(id: string): Promise<RecoveryItem[]>;

  /** Asks the daemon to drain gracefully and returns its report. */
  drain(options?: DrainOptions): Promise<DrainReport>;

  close(): Promise<void>;
}
