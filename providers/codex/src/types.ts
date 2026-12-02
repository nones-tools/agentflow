import type {
  Profile,
  ProviderAdapter,
  ProviderModel,
} from "@nones/agentflow-core/types";

export type {
  AgentSpec,
  CancelRequest,
  Profile,
  ProviderAdapter,
  ProviderEvent,
  RateLimitInfo,
  SendRequest,
  SessionConfiguration,
  SessionPermission,
  TurnRequest,
  TurnResult,
  TurnStatus,
} from "@nones/agentflow-core/types";

/**
 * One entry of the adapter model inventory. `id` is the exact value that must
 * be passed to the native CLI (`--model`); it is never re-derived or
 * normalized by a consumer.
 */
export type ModelInfo = ProviderModel;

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
