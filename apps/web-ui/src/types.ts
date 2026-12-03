import type { Server } from "bun";
import type {
  InspectionSummary,
  LogsPage,
  PhaseSummary,
  PresentationConfiguration,
  PresentationSection,
  RunHeader,
  RunStatus,
  StepSummary,
} from "@nones/agentflow-core";
import type { CliConfig, Env, LoadedConfig } from "@nones/agentflow";

export type {
  PresentationConfiguration,
  PresentationSection,
} from "@nones/agentflow-core";

/** The single JSON envelope every API route uses. */
export type WebUiEnvelope<T> =
  { ok: true; data: T } | { ok: false; error: string };

/**
 * Trusted server-side context for one operator-enabled extension module.
 * `projectDir` is the fixed managed project the server was started for; it is
 * never selected by a browser request.
 */
export interface WebUiModuleContext {
  projectDir: string;
  /** Loopback URL of this console, for documentation and local links. */
  url: string;
}

/**
 * Operator-selected extension module. Modules come from a trusted AgentFlow
 * config (`ui.modules`) and are instantiated by that config, never fetched or
 * imported from a browser request.
 */
export interface WebUiModule {
  id: string;
  title: string;
  section?: PresentationSection;
  load: (
    context: WebUiModuleContext,
  ) => Record<string, unknown> | unknown | Promise<unknown>;
}

export interface WebUiModuleDescriptor {
  id: string;
  title: string;
  section?: PresentationSection;
}

export interface WebUiBootstrap {
  project: string;
  presentation: Record<string, PresentationConfiguration>;
  modules: WebUiModuleDescriptor[];
  demo: boolean;
}

export interface WebUiProjectIdentity {
  id?: string;
  dir?: string;
}

/** One bounded run summary. `agents` is optional and only set by richer stores. */
export interface WebUiRunSummary {
  id: string;
  name?: string;
  status: RunStatus;
  strategy: string;
  adapter: string;
  createdAt: number;
  updatedAt: number;
  project?: WebUiProjectIdentity;
  sealed?: boolean;
  stopped?: boolean;
  error?: string;
  agents?: WebUiRunAgentSummary[];
}

export interface WebUiRunAgentSummary {
  id: string;
  status: string;
  waveId: string;
  kind: string;
}

/** Redacted, presentation-safe run configuration. */
export interface WebUiRunConfig {
  profileId?: string;
  model?: string;
  adapter: string;
  strategy: string;
  planDigest?: string;
  maxConcurrent?: number;
  settings?: Record<string, unknown>;
}

export interface WebUiRunArtifact {
  id: string;
  type: string;
  state: string;
  required: boolean;
}

/** Safe projection of a persisted nested goal agent. */
export interface WebUiGoal {
  id: string;
  agentId: string;
  title: string;
  maxTurns?: number;
  turns: number;
  status: string;
  reason?: string;
}

/**
 * Normalized run detail. It intentionally carries no prompts, provider
 * thought text, tool arguments, environment contents or unredacted settings.
 */
export interface WebUiRunDetail {
  id: string;
  name?: string;
  status: RunStatus;
  strategy: string;
  adapter: string;
  createdAt: number;
  updatedAt: number;
  sealed: boolean;
  stopped: boolean;
  source: "persisted";
  project: WebUiProjectIdentity;
  header: RunHeader;
  summary: InspectionSummary;
  /** Waves/phases in stable index order. */
  waves: PhaseSummary[];
  /** Agents and non-agent steps, including their persisted status and reason. */
  agents: StepSummary[];
  /** Persisted nested goal agents (`spec.strategy === "goal"`), never prompts. */
  goals: WebUiGoal[];
  artifacts: WebUiRunArtifact[];
  config: WebUiRunConfig;
  presentation: PresentationConfiguration;
}

export type WebUiActivity = LogsPage;

export type WebUiHistoryState =
  "ok" | "empty" | "error" | "unavailable" | "truncated";

export interface WebUiHistoryPart {
  id: string;
  kind: "text" | "tool" | "reasoning" | "unknown";
  type?: string;
  name?: string;
  status?: string;
  text?: string;
  state: string;
  length?: number;
  timeStart?: number;
  timeEnd?: number;
}

export interface WebUiHistoryMessage {
  id: string;
  role: "assistant" | "user" | "unknown";
  text: string;
  textState: string;
  createdAt?: number;
  completedAt?: number;
  model?: { providerID: string; id: string };
  usage?: Record<string, number>;
  usageState: string;
  unmappedCounters: string[];
  parts: WebUiHistoryPart[];
  omissions: string[];
}

export interface WebUiHistoryReasoning {
  present: boolean;
  parts: number;
  /** Provider-reported reasoning token counter, when the provider exposed one. */
  reportedTokens?: number;
}

/**
 * Normalized visible agent history. Raw provider reasoning text and tool
 * arguments are never present: reasoning is reported only as counters.
 */
export interface WebUiHistory {
  state: WebUiHistoryState;
  runId: string;
  agentId: string;
  provider?: string;
  sessionId?: string;
  capturedAt?: number;
  messages: WebUiHistoryMessage[];
  usage?: Record<string, number>;
  reasoning: WebUiHistoryReasoning;
  truncated: boolean;
  total: number;
  hasOmissions: boolean;
  nextCursor?: number;
  reason?: string;
  error?: string;
}

export interface WebUiBoard {
  state: "available" | "unavailable";
  issues: Record<string, unknown>[];
  reason?: string;
  workspace?: Record<string, unknown>;
}

export interface WebUiBoardIssue {
  state: "available" | "unavailable";
  issue?: Record<string, unknown>;
  reason?: string;
}

/** Bounded run-scoped tasks from the CLI's linked board projection. */
export interface WebUiRunTasks {
  state: "available" | "unavailable";
  runId: string;
  agent?: string;
  tasks: Record<string, unknown>[];
  reason?: string;
}

export interface WebUiModulePayload {
  state: "available" | "unavailable" | "unknown";
  module: WebUiModuleDescriptor;
  data?: Record<string, unknown> | unknown;
  reason?: string;
  truncated?: boolean;
}

export interface WebUiHealth {
  status: "ok";
  version: string;
  project: string;
  demo: boolean;
  readOnly: true;
  port: number;
  url: string;
  daemon: "online" | "offline" | "unknown";
  persistence: "present" | "absent";
}

export interface LoadConfigLike {
  (options: {
    cwd?: string;
    env?: Env;
    explicitPath?: string;
  }): Promise<LoadedConfig>;
}

export interface BoardLoaderLike {
  (options: { cwd: string }): Promise<unknown>;
}

export interface ServeWebUiOptions {
  /** Project directory whose config, runs and board are in scope. */
  projectDir?: string;
  /** Compatibility alias for `projectDir`. */
  cwd?: string;
  /** Explicit AgentFlow config path (`--config`). */
  configPath?: string;
  /** Loopback port; `0` asks the OS for a free port. */
  port?: number;
  /** Only loopback hosts are accepted. Defaults to `127.0.0.1`. */
  hostname?: string;
  /** Explicit, visibly marked fixture mode. */
  demo?: boolean;
  env?: Env;
  /** Injectable for tests and embedders; defaults to the CLI trust loader. */
  loadConfig?: LoadConfigLike;
  /** Injectable board loader; never selected by a browser request. */
  loadBoard?: BoardLoaderLike;
  /** Injectable daemon liveness probe for tests. */
  probeDaemon?: (socketPath: string | undefined) => Promise<boolean>;
  now?: () => number;
  version?: string;
  /** Root directory containing `index.html` and browser assets. */
  webRoot?: string;
}

export interface WebUiHandle {
  url: string;
  hostname: string;
  port: number;
  project: string;
  demo: boolean;
  server: Server<unknown>;
  config: CliConfig;
  close(): Promise<void>;
}

export interface WebUiRuntime {
  projectDir: string;
  url: string;
  demo: boolean;
  version: string;
  config: CliConfig;
  stateDir?: string;
  socketPath?: string;
  databasePath?: string;
  modules: readonly WebUiModule[];
  loadBoard?: BoardLoaderLike;
  probeDaemon?: (socketPath: string | undefined) => Promise<boolean>;
  now: () => number;
  webRoot: string;
}

export interface ApiRequestContext {
  runtime: WebUiRuntime;
  request: Request;
  url: URL;
}
