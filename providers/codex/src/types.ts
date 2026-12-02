/**
 * Structural copies of the shared AgentFlow contracts.
 *
 * The provider deliberately keeps its own declarations so that importing the
 * adapter never loads `@nones/agentflow-core` (which owns the server). These
 * shapes are assignable to the contract shapes in `docs/contracts.md`.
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

export type TurnStatus =
  "succeeded" | "failed" | "interrupted" | "rate_limited";

export interface RateLimitInfo {
  reason: "concurrency" | "rate" | "quota" | "unknown";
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
  /** Receipt from an earlier, possibly ambiguous, submission. */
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

export interface SessionPermission {
  action: string;
  resource: string;
  effect: "allow" | "deny";
}

export interface SessionConfiguration {
  instructions?: string;
  permissions?: readonly SessionPermission[];
}

/**
 * One entry of the adapter model inventory. `id` is the exact value that must
 * be passed to the native CLI (`--model`); it is never re-derived or
 * normalized by a consumer.
 */
export interface ModelInfo {
  id: string;
  label?: string;
  provider?: string;
  description?: string;
  default?: boolean;
  reasoningEfforts?: string[];
}

/** Read-only model inventory surface exposed by the Codex adapter. */
export interface ModelInventoryAdapter extends ProviderAdapter {
  listModels(profile: Profile): Promise<readonly ModelInfo[]>;
}

export type CodexSandbox =
  "read-only" | "workspace-write" | "danger-full-access";

export type CodexApprovalPolicy =
  "untrusted" | "on-failure" | "on-request" | "never";

export interface CodexTimeouts {
  /** Bounded initialize + `model/list` exchange with the app-server. */
  modelsMs?: number;
  /** Bounded shorthand probe that opens a fresh thread for `open`. */
  openMs?: number;
  /** Maximum observed turn duration. */
  turnMs?: number;
  /** Grace period after SIGTERM before SIGKILL escalation on abort. */
  killGraceMs?: number;
}

export interface CodexProfileSettings {
  /**
   * Official `model/list` inventory endpoint, for example
   * `http://127.0.0.1:4321/v1`. Loopback only.
   */
  modelsEndpoint?: string;
  /** Explicit model passed to `turn`; usually set through `profile.model`. */
  model?: string;
  /**
   * Sandbox passed on turns. Explicit and validated; there is deliberately no
   * implicit bypass default.
   */
  sandbox?: CodexSandbox;
  /** Approval policy passed on turns. Explicit and validated. */
  approvalPolicy?: CodexApprovalPolicy;
  /** Reasoning effort applied to turns when the selected model supports it. */
  reasoningEffort?: string;
  /** Per-turn model name suffix, for example `provider/model`. */
  modelProvider?: string;
  timeouts?: CodexTimeouts;
  /** Accepted for symmetry with the OpenCode adapter; not a credential source. */
  cwd?: string;
  directory?: string;
}

export interface CodexAdapterOptions {
  /** Adapter id exposed on `ProviderAdapter.id`. */
  id?: string;
  /** Bun.spawn-compatible seam; tests inject a fake without a real process. */
  spawn?: SpawnLike;
  /** Direct loopback `model/list` endpoint override for every profile. */
  modelsEndpoint?: string;
  /** Default sandbox for profiles that do not set one. */
  defaultSandbox?: CodexSandbox;
  /** Default approval policy for profiles that do not set one. */
  defaultApprovalPolicy?: CodexApprovalPolicy;
  /** Default profile timeouts. */
  timeouts?: CodexTimeouts;
  /** Grace period after SIGTERM before SIGKILL escalation. */
  killGraceMs?: number;
  /**
   * Hide model ids that only differ by service tier or cheap variant. Off by
   * default; hidden models are always excluded regardless of this flag.
   */
  collapseVariants?: boolean;
  /** Maximum paged `model/list` pages fetched for one inventory. */
  maxPages?: number;
  /** Explicit model listing page size requested from the app-server. */
  pageSize?: number;
}

/** Minimal structural view of a spawned child process. */
export interface SpawnResult {
  pid: number;
  /** Resolves with the OS exit code once the process has fully exited. */
  exited: Promise<number>;
  /** Each element is null once its stream is closed. */
  stdin: WritableStream<Uint8Array> | null;
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  /** Best-effort deliverable signal. */
  kill: (signal?: number | NodeJS.Signals) => void;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: "pipe" | "ignore" | "inherit";
  stdout?: "pipe" | "ignore" | "inherit";
  stderr?: "pipe" | "ignore" | "inherit";
  signal?: AbortSignal;
}

export type SpawnLike = (
  command: string[],
  options: SpawnOptions,
) => SpawnResult;
