/**
 * Shared contracts for AgentFlow.
 *
 * These names are part of the cross-package contract in docs/contracts.md.
 * Strategies and providers should import them with `import type`.
 */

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

export interface AgentSpec {
  id: string;
  prompt: string;
  cwd: string;
  profile?: string;
  model?: string;
  settings?: Record<string, unknown>;
  strategy?: string;
  strategyInput?: unknown;
}

export interface WaveSpec {
  id: string;
  agents: AgentSpec[];
}

export type ArtifactType = "json" | "text" | "file";

export interface ArtifactDeclaration {
  id: string;
  type: ArtifactType;
  required?: boolean;
  schema?: Record<string, unknown>;
}

export interface RunPlan {
  waves: WaveSpec[];
  profile?: string;
  artifacts?: ArtifactDeclaration[];
  sealed?: boolean;
}

export interface RunRequest {
  id?: string;
  strategy: string;
  input: unknown;
  profile?: string;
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

export interface TurnRequest {
  sessionId: string;
  turnId: string;
  agent: AgentSpec;
  profile: Profile;
  prompt: string;
  signal?: AbortSignal;
  receipt?: string;
  onReceipt?: (id: string) => void;
  onEvent?: (event: { type: string; data?: unknown }) => void;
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

export interface ProviderAdapter {
  id: string;
  open(
    agent: AgentSpec,
    profile: Profile,
    session?: SessionConfiguration,
  ): Promise<string>;
  turn(request: TurnRequest): Promise<TurnResult>;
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

export interface Strategy {
  id: string;
  singleAdapter?: boolean;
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
  profile?: string;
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
}

export interface EventOptions {
  after?: number;
  agentId?: string;
}

export interface AppendRequest {
  waves: WaveSpec[];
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
   * Optional lifetime module call cap per agent. Omitted means unlimited.
   * A configured cap still pauses visibly when reached.
   */
  moduleCallLimit?: number;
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
  };
}

export interface ServeHandle {
  socketPath: string;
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
  close(): Promise<void>;
}
