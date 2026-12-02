/**
 * Structural copies of the shared AgentFlow contracts.
 *
 * The provider deliberately keeps its own declarations so that importing the
 * adapter never loads `@nones/agentflow-core` (which owns the server). These shapes
 * are assignable to the contract shapes in `docs/contracts.md`.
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
  onReceipt?: (id: string) => void;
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

export interface ModelRef {
  providerID: string;
  id: string;
}

/**
 * One model the connected local endpoint exposes. `id` is the exact
 * `provider/model` string usable verbatim in agent or profile configuration.
 * `provider` is the separate provider id when it is known.
 */
export interface ActiveModel {
  id: string;
  label?: string;
  provider?: string;
  description?: string;
  default?: boolean;
  reasoningEfforts?: string[];
}

/**
 * Authentication is always supplied as a reference. The HTTP client asks the
 * trusted host application to resolve the reference; it never reads token
 * files, environment variables, or credential stores itself.
 */
export interface AuthReferenceObject {
  type?: "bearer" | "header";
  /** Header name when `type` is `header`. */
  name?: string;
  /** Alias for the header name. */
  header?: string;
  /** Literal value supplied by the trusted host, not read from a store. */
  value?: string;
  /** Alias for a literal value. */
  token?: string;
  /** Credential reference resolved by `OpenCodeAdapterOptions.resolveCredential`. */
  ref?: string;
  /** Alias for a credential reference. */
  tokenRef?: string;
}

/** A bare string is treated as a bearer credential reference. */
export type AuthReference = string | AuthReferenceObject;

export interface OpenCodeTimeouts {
  /** Individual JSON request deadline. */
  requestMs?: number;
  /** How long to poll for the native session's concrete model. */
  sessionReadyMs?: number;
  /** Maximum observed turn duration. */
  turnMs?: number;
  /** Deadline for one `session/wait` attempt. */
  waitMs?: number;
}

export interface OpenCodeProfileSettings {
  /** Direct loopback endpoint, for example `http://127.0.0.1:4096`. */
  endpoint?: string;
  /** Named endpoint resolved by `OpenCodeAdapterOptions.resolveEndpoint`. */
  endpointName?: string;
  /** Authentication reference, resolved by the host application. */
  auth?: AuthReference;
  /** Default model for the profile, either `provider/id` or an object. */
  model?: string | ModelRef;
  /** Native location directory (passed as `location[directory]` when relevant). */
  directory?: string;
  /** Alias for `directory`. */
  cwd?: string;
  /** Delivery mode used by `turn`; defaults to `queue`. */
  turnDelivery?: "queue" | "steer";
  timeouts?: OpenCodeTimeouts;
  /** Non-secret headers merged into every request. */
  headers?: Record<string, string>;
  /** Disable SSE observation (message/wait polling is still used). */
  eventStream?: boolean;
  /**
   * Opt in to mirroring normalized visible history into the host store. Off by
   * default; `true` or `"enabled"` enable it, anything else leaves it off.
   */
  historyIntake?: boolean | "enabled" | "disabled";
}

export interface OpenCodeAdapterOptions {
  /** Adapter id exposed on `ProviderAdapter.id`. */
  id?: string;
  /** Injectable fetch, typed so tests never touch the network. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Injectable clock, in milliseconds. */
  now?: () => number;
  /** Injectable delay used while polling. */
  sleep?: (ms: number) => Promise<void>;
  /** Resolve `settings.endpointName` to a deliberate local endpoint. */
  resolveEndpoint?: (name: string) => string | undefined;
  /** Optional static named endpoints. */
  endpoints?: Record<string, string>;
  /**
   * Resolve an authentication reference. The function receives only the
   * reference string; credential contents are never inspected by the adapter.
   */
  resolveCredential?: (
    ref: string,
    profile: Profile,
  ) => string | undefined | Promise<string | undefined>;
  /** Non-secret headers merged into every request. */
  headers?: Record<string, string>;
  /** Allow non-loopback endpoints. Off by default; local-only is the norm. */
  allowNonLoopback?: boolean;
  /** Poll interval for session readiness and turn observation. */
  pollIntervalMs?: number;
  /** Default profile timeouts. */
  timeouts?: OpenCodeTimeouts;
  /** Use the experimental wait endpoint as a completion hint. */
  useWaitEndpoint?: boolean;
  /**
   * Fallback execution-context directory for profile-level operations such as
   * `doctor`. Explicit profile `settings.directory` / `settings.cwd` wins.
   */
  defaultCwd?: string;
}
