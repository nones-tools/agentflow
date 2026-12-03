/**
 * Shared wire shapes used by the CLI.
 *
 * Canonical names are type-only aliases of `@nones/agentflow-core/types`, so
 * they stay exactly aligned without loading core's server code at runtime.
 * Only the CLI-local envelopes and the typed script request are declared here.
 */

import type {
  AgentResultSnapshot,
  AgentSnapshot as CoreAgentSnapshot,
  AgentSpec as CoreAgentSpec,
  AgentStatus,
  ArtifactDeclaration as CoreArtifactDeclaration,
  ArtifactSnapshot,
  PlanHandlerStep,
  Profile as CoreProfile,
  RunPlan as CoreRunPlan,
  RunRequest as CoreRunRequest,
  RunSnapshot as CoreRunSnapshot,
  RunStatus,
  Strategy,
  WaveSnapshot as CoreWaveSnapshot,
  WaveSpec as CoreWaveSpec,
  WaveStatus,
} from "@nones/agentflow-core/types";

/** Canonical agent specification accepted by core, including named presets. */
export type AgentSpec = CoreAgentSpec;

/** Canonical per-agent state returned by core. */
export type AgentSnapshot = CoreAgentSnapshot;

/** Canonical per-wave state returned by core, including `hole` and `steps`. */
export type WaveSnapshot = CoreWaveSnapshot;

/** Canonical run profile shared with core. */
export type Profile = CoreProfile;

/** Canonical wave specification shared with core. */
export type WaveSpec = CoreWaveSpec;

/**
 * One append operation: waves plus the trusted non-agent steps that fill them.
 * Mirrors the core append request without inventing a CLI-only envelope.
 */
export interface AppendPlan {
  waves: WaveSpec[];
  scripts?: PlanHandlerStep[];
  gates?: PlanHandlerStep[];
}

/** Canonical artifact declaration shared with core. */
export type ArtifactDeclaration = CoreArtifactDeclaration;

/** Canonical run plan shared with core. */
export type RunPlan = CoreRunPlan;

/** Canonical serialized start request. `strategy` is always an ID on the wire. */
export type RunRequest = CoreRunRequest;

export type {
  AgentResultSnapshot,
  AgentStatus,
  ArtifactSnapshot,
  RunStatus,
  Strategy,
  WaveStatus,
};

export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}

/**
 * A strategy instance imported by a trusted script, or the legacy wire ID.
 *
 * Scripts normally pass the imported instance directly:
 * `flow.start({ strategy: workflowStrategy, input })`. Only the instance's
 * `id` crosses the socket; no method is called or serialized. The string form
 * stays accepted so existing scripts and hand-written JSON keep working.
 */
export type StrategyRef = Strategy | string;

/**
 * Request shape accepted by `FlowFacade.start` in the CLI process. The raw
 * `RunRequest` remains the serialized wire shape; `start` narrows this typed
 * request to a strategy ID before calling the client.
 */
export interface ScriptRunRequest extends Omit<RunRequest, "strategy"> {
  strategy: StrategyRef;
}

/** Operator receipt: a durable record of one applied lifecycle change. */
export interface OperationReceipt {
  id: string;
  runId: string;
  kind: string;
  actor: string;
  reason?: string;
  at: number;
  oldValue?: unknown;
  newValue?: unknown;
  duplicate: boolean;
  [key: string]: unknown;
}

/** Stable receipt options shared by every lifecycle operator. */
export interface OperatorOptions {
  actionId?: string;
  actor?: string;
  reason?: string;
}

/** Amendment payload as the core client's `amendRun(id, amendment)` takes it. */
export interface AmendInput {
  input: unknown;
  strategy?: string;
  newRunId?: string;
  apply?: boolean;
}

/** Bounded drain report shared by `shutdown`, `restart` and SIGINT/SIGTERM. */
export interface DrainReport {
  id: string;
  /** `complete` or `timeout` from core; `drained`/`grace_timeout` tolerated. */
  outcome: string;
  graceMs: number;
  startedAt: number;
  finishedAt: number;
  scope: string;
  runIds: string[];
  settled: number;
  interrupted: number;
  closed: boolean;
  [key: string]: unknown;
}

export interface AgentFlowEvent {
  seq: number;
  type: string;
  runId?: string;
  waveId?: string;
  agentId?: string;
  data?: unknown;
  [key: string]: unknown;
}

/**
 * Canonical run state plus the legacy aliases older daemons may return.
 *
 * `id`, `status`, `agents` and `waves` are always the native core fields after
 * the flow facade normalizes a response. The aliases stay readable for scripts
 * written against 0.1, but new code should use the canonical names.
 */
export interface RunSnapshot extends CoreRunSnapshot {
  /** Legacy wire alias for `id`; canonical `id` wins when both are present. */
  runId?: string;
  /** Legacy wire alias for `status`; always normalized to the run vocabulary. */
  state?: RunStatus;
  /** Legacy run-listing timestamp accepted from older daemons. */
  startedAt?: number;
  /** Legacy terminal markers accepted from older engines. */
  terminal?: boolean;
  done?: boolean;
  /** Legacy plan envelope used when waves were returned inside a plan. */
  plan?: {
    waves?: WaveSnapshot[];
    [key: string]: unknown;
  };
  /**
   * Additive daemon fields stay readable without weakening the native fields
   * above. Core remains the source of truth for the canonical snapshot.
   */
  [key: string]: unknown;
}

export interface SendOptions {
  prompt: string;
  delivery?: "steer" | "queue";
  fromRun?: string;
  messageId?: string;
}

export interface EventsOptions {
  after?: number;
  agentId?: string;
}

export interface ArtifactResult {
  type?: string;
  value?: unknown;
  data?: unknown;
  path?: string;
  file?: string;
  content?: string | Uint8Array | ArrayBuffer;
  [key: string]: unknown;
}

/**
 * The subset of core's createClient surface the CLI relies on. Optional
 * methods are tolerated for forward/backward compatibility with the server.
 */
export interface ClientLike {
  start(request: RunRequest): Promise<unknown>;
  runs(): Promise<unknown>;
  status(id: string): Promise<unknown>;
  events?(id: string, options?: EventsOptions): Promise<unknown>;
  append(id: string, input: AppendPlan): Promise<unknown>;
  send(id: string, agentId: string, input: SendOptions): Promise<unknown>;
  seal(id: string): Promise<unknown>;
  cancel(id: string): Promise<unknown>;
  resume(
    id: string,
    agentId: string,
    input?: { prompt?: string },
  ): Promise<unknown>;
  limits(): Promise<unknown>;
  output(id: string, artifactId: string): Promise<unknown>;
  /** Lifecycle operators; a daemon without them answers a capability error. */
  pauseRun?(id: string, options?: OperatorOptions): Promise<unknown>;
  continueRun?(id: string, options?: OperatorOptions): Promise<unknown>;
  limitRun?(
    id: string,
    maxConcurrent: number,
    options?: OperatorOptions,
  ): Promise<unknown>;
  retryRun?(
    id: string,
    options?: OperatorOptions & { steps?: string[] },
  ): Promise<unknown>;
  amendRun?(id: string, amendment: AmendInput): Promise<unknown>;
  /** Bounded graceful drain; read-only reads stay available inside grace. */
  drain?(options?: { graceMs?: number }): Promise<unknown>;
  /** Daemon inspection surface; absent until the read API lands. */
  inspect?(args: Record<string, unknown>): Promise<unknown>;
  logs?(args: Record<string, unknown>): Promise<unknown>;
  close?(): Promise<void> | void;
}

export interface WaveWaitOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export interface FlowOutputOptions {
  to?: string;
  stdout?: Writer;
  compact?: boolean;
  cwd?: string;
}

export interface FlowFacade {
  start(request: ScriptRunRequest): Promise<RunSnapshot>;
  /**
   * Wait for one wave (when a wave id is given) or for every wave in the run.
   * A named wait returns the canonical wave; a run wait returns its snapshot.
   */
  waitWave(
    runId: string,
    waveIdOrOptions?: string | WaveWaitOptions,
    options?: WaveWaitOptions,
  ): Promise<RunSnapshot | WaveSnapshot>;
  append(
    runId: string,
    wavesOrPlan: AppendPlan | WaveSpec[] | WaveSpec,
  ): Promise<RunSnapshot>;
  status(runId: string): Promise<RunSnapshot>;
  send(
    runId: string,
    agentId: string,
    promptOrOptions:
      string | (Omit<SendOptions, "prompt"> & { prompt?: string }),
  ): Promise<unknown>;
  seal(runId: string): Promise<RunSnapshot>;
  output(
    runId: string,
    artifactId: string,
    options?: FlowOutputOptions,
  ): Promise<{ type: "json" | "text" | "file"; value: unknown }>;
  cancel(runId: string): Promise<RunSnapshot>;
  resume(
    runId: string,
    agentId: string,
    options?: { prompt?: string },
  ): Promise<RunSnapshot>;
  events(runId: string, options?: EventsOptions): Promise<AgentFlowEvent[]>;
  runs(): Promise<RunSnapshot[]>;
  limits(): Promise<unknown>;
  /** Lifecycle operators, mirroring the core client surface. */
  pause(runId: string, options?: OperatorOptions): Promise<unknown>;
  continue(runId: string, options?: OperatorOptions): Promise<unknown>;
  limit(
    runId: string,
    maxConcurrent: number,
    options?: OperatorOptions,
  ): Promise<unknown>;
  retry(runId: string, options?: OperatorOptions): Promise<unknown>;
  amend(
    runId: string,
    input: {
      plan?: unknown;
      json?: unknown;
      apply?: boolean;
      newRunId?: string;
    },
  ): Promise<unknown>;
  /** Bounded graceful drain of the connected daemon. */
  drain(options?: { graceMs?: number }): Promise<unknown>;
}

export interface LoadedScript {
  path: string;
  fn: (flow: FlowFacade) => unknown | Promise<unknown>;
}
