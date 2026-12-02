/**
 * Structural copies of the shared wire shapes.
 *
 * These are intentionally local to the CLI so that help, parsing, config and
 * tests do not need to load the core server package. They mirror the names in
 * docs/contracts.md and are compatible with @nones/agentflow-core's exported types.
 */

export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}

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

export interface ArtifactDeclaration {
  id: string;
  type: "json" | "text" | "file";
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

export interface AgentFlowEvent {
  seq: number;
  type: string;
  runId?: string;
  waveId?: string;
  agentId?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface RunSnapshot {
  id?: string;
  runId?: string;
  status?: string;
  state?: string;
  waves?: unknown;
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
  append(id: string, input: { waves: WaveSpec[] }): Promise<unknown>;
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
  start(request: RunRequest): Promise<RunSnapshot>;
  waitWave(
    runId: string,
    waveIdOrOptions?: string | WaveWaitOptions,
    options?: WaveWaitOptions,
  ): Promise<RunSnapshot | Record<string, unknown>>;
  append(
    runId: string,
    wavesOrPlan: WaveSpec[] | { waves: WaveSpec[] } | WaveSpec,
  ): Promise<unknown>;
  status(runId: string): Promise<RunSnapshot>;
  send(
    runId: string,
    agentId: string,
    promptOrOptions:
      string | (Omit<SendOptions, "prompt"> & { prompt?: string }),
  ): Promise<unknown>;
  seal(runId: string): Promise<unknown>;
  output(
    runId: string,
    artifactId: string,
    options?: FlowOutputOptions,
  ): Promise<{ type: "json" | "text" | "file"; value: unknown }>;
  cancel(runId: string): Promise<unknown>;
  resume(
    runId: string,
    agentId: string,
    options?: { prompt?: string },
  ): Promise<unknown>;
  events(runId: string, options?: EventsOptions): Promise<AgentFlowEvent[]>;
  runs(): Promise<unknown>;
  limits(): Promise<unknown>;
}

export interface LoadedScript {
  path: string;
  fn: (flow: FlowFacade) => unknown | Promise<unknown>;
}
