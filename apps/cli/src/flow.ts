import { CliError, TimeoutError, UsageError } from "./errors";
import { emitArtifact, normalizeArtifact } from "./output";
import type {
  AgentFlowEvent,
  AgentResultSnapshot,
  AgentSnapshot,
  AgentStatus,
  AppendPlan,
  ArtifactSnapshot,
  ClientLike,
  EventsOptions,
  FlowFacade,
  FlowOutputOptions,
  OperatorOptions,
  RunRequest,
  RunSnapshot,
  RunStatus,
  ScriptRunRequest,
  SendOptions,
  StrategyRef,
  WaveSnapshot,
  WaveSpec,
  WaveStatus,
  WaveWaitOptions,
  Writer,
} from "./types";

export interface FlowOptions {
  cwd?: string;
  defaultProfile?: string;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomUUID?: () => string;
}

const WAVE_SUCCESS = new Set([
  "completed",
  "succeeded",
  "done",
  "success",
  "passed",
]);
const WAVE_FAILURE = new Set([
  "failed",
  "error",
  "blocked",
  "cancelled",
  "canceled",
  "interrupted",
  "skipped",
]);
const WAVE_TERMINAL = new Set([...WAVE_SUCCESS, ...WAVE_FAILURE, "paused"]);
const RUN_TERMINAL = new Set([
  ...WAVE_SUCCESS,
  ...WAVE_FAILURE,
  "paused",
  "terminated",
]);

const RUN_STATUSES = new Set<RunStatus>([
  "idle",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
const WAVE_STATUSES = new Set<WaveStatus>([
  "pending",
  "running",
  "paused",
  "completed",
  "failed",
  "blocked",
  "cancelled",
]);
const AGENT_STATUSES = new Set<AgentStatus>([
  "pending",
  "running",
  "paused",
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
]);
const TURN_STATUSES = new Set([
  "succeeded",
  "failed",
  "interrupted",
  "rate_limited",
]);

const LEGACY_RUN_STATUS: Record<string, RunStatus> = {
  succeeded: "completed",
  done: "completed",
  success: "completed",
  passed: "completed",
  error: "failed",
  canceled: "cancelled",
  interrupted: "failed",
  blocked: "failed",
  skipped: "failed",
  terminated: "cancelled",
  pending: "idle",
};
const LEGACY_WAVE_STATUS: Record<string, WaveStatus> = {
  succeeded: "completed",
  done: "completed",
  success: "completed",
  passed: "completed",
  error: "failed",
  canceled: "cancelled",
  interrupted: "blocked",
  skipped: "blocked",
  terminated: "cancelled",
};
const LEGACY_AGENT_STATUS: Record<string, AgentStatus> = {
  completed: "succeeded",
  done: "succeeded",
  success: "succeeded",
  passed: "succeeded",
  error: "failed",
  blocked: "failed",
  skipped: "failed",
  canceled: "cancelled",
  terminated: "cancelled",
};

export function createFlow(
  client: ClientLike,
  options: FlowOptions = {},
): FlowFacade {
  const cwd = options.cwd ?? process.cwd();
  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now ?? (() => Date.now());
  const nextId = options.randomUUID ?? (() => crypto.randomUUID());
  const defaultPollMs = Math.max(1, options.pollMs ?? 100);

  const flow: FlowFacade = {
    async start(request: ScriptRunRequest): Promise<RunSnapshot> {
      if (!request || typeof request !== "object") {
        throw new UsageError("start requires a run request object");
      }
      const resolved: RunRequest = {
        ...request,
        strategy: strategyId(request.strategy),
      };
      const input = request.input;
      const scriptProfile =
        input !== null &&
        typeof input === "object" &&
        "profile" in input &&
        typeof input.profile === "string" &&
        input.profile.length > 0;
      if (
        resolved.profile === undefined &&
        !scriptProfile &&
        options.defaultProfile !== undefined
      ) {
        resolved.profile = options.defaultProfile;
      }
      const result = await client.start(resolved);
      return asSnapshot(result);
    },

    async waitWave(
      runId: string,
      waveIdOrOptions?: string | WaveWaitOptions,
      maybeOptions?: WaveWaitOptions,
    ): Promise<RunSnapshot | WaveSnapshot> {
      const waveId =
        typeof waveIdOrOptions === "string" ? waveIdOrOptions : undefined;
      const waitOptions =
        typeof waveIdOrOptions === "object" && waveIdOrOptions !== null
          ? waveIdOrOptions
          : (maybeOptions ?? {});
      const timeoutMs = waitOptions.timeoutMs ?? 0;
      const pollMs = Math.max(1, waitOptions.pollMs ?? defaultPollMs);
      const startedAt = now();

      while (true) {
        const snapshot = asSnapshot(await client.status(runId));
        const wave =
          waveId === undefined ? undefined : findWave(snapshot, waveId);
        const runTerminal = isRunTerminal(snapshot);

        if (wave !== undefined && isWaveTerminal(wave)) return wave;
        if (waveId === undefined && allWavesTerminal(snapshot)) return snapshot;
        if (runTerminal) return wave ?? snapshot;

        const elapsed = now() - startedAt;
        if (timeoutMs > 0 && elapsed >= timeoutMs) {
          const target = waveId
            ? `wave "${waveId}" in run "${runId}"`
            : `run "${runId}"`;
          throw new TimeoutError(
            `timed out after ${timeoutMs}ms waiting for ${target}`,
          );
        }
        const remaining =
          timeoutMs > 0 ? Math.max(1, timeoutMs - elapsed) : pollMs;
        await sleep(Math.min(pollMs, remaining));
      }
    },

    async append(
      runId: string,
      wavesOrPlan: AppendPlan | WaveSpec[] | WaveSpec,
    ): Promise<RunSnapshot> {
      return asSnapshot(
        await client.append(runId, normalizeAppendPlan(wavesOrPlan)),
      );
    },

    async status(runId: string): Promise<RunSnapshot> {
      return asSnapshot(await client.status(runId));
    },

    async send(
      runId: string,
      agentId: string,
      promptOrOptions:
        string | (Omit<SendOptions, "prompt"> & { prompt?: string }),
    ): Promise<unknown> {
      const input: SendOptions =
        typeof promptOrOptions === "string"
          ? { prompt: promptOrOptions, delivery: "queue" }
          : {
              ...promptOrOptions,
              prompt: promptOrOptions.prompt ?? "",
              delivery: promptOrOptions.delivery ?? "queue",
            };
      if (input.prompt.length === 0) {
        throw new UsageError("send requires a non-empty prompt");
      }
      if (input.delivery !== "queue" && input.delivery !== "steer") {
        throw new UsageError('delivery must be "steer" or "queue"');
      }
      input.messageId ??= nextId();
      return client.send(runId, agentId, input);
    },

    async seal(runId: string): Promise<RunSnapshot> {
      return asSnapshot(await client.seal(runId));
    },

    async output(
      runId: string,
      artifactId: string,
      outputOptions: FlowOutputOptions = {},
    ): Promise<{ type: "json" | "text" | "file"; value: unknown }> {
      const result = await client.output(runId, artifactId);
      const normalized = normalizeArtifact(result);
      if (
        outputOptions.to !== undefined ||
        outputOptions.stdout !== undefined
      ) {
        const stdout = outputOptions.stdout ?? silentWriter;
        await emitArtifact(result, {
          stdout,
          ...(outputOptions.to !== undefined ? { to: outputOptions.to } : {}),
          ...(outputOptions.compact !== undefined
            ? { compact: outputOptions.compact }
            : {}),
          cwd: outputOptions.cwd ?? cwd,
        });
      }
      return normalized;
    },

    async cancel(runId: string): Promise<RunSnapshot> {
      return asSnapshot(await client.cancel(runId));
    },

    async resume(
      runId: string,
      agentId: string,
      resumeOptions: { prompt?: string } = {},
    ): Promise<RunSnapshot> {
      return asSnapshot(await client.resume(runId, agentId, resumeOptions));
    },

    async events(
      runId: string,
      eventOptions: EventsOptions = {},
    ): Promise<AgentFlowEvent[]> {
      if (typeof client.events !== "function") {
        throw new CliError(
          "the connected core client does not expose events()",
          {
            code: "RUNTIME",
          },
        );
      }
      const result = await client.events(runId, eventOptions);
      return normalizeEvents(result);
    },

    async runs(): Promise<RunSnapshot[]> {
      return asRunSnapshots(await client.runs());
    },

    async limits(): Promise<unknown> {
      return client.limits();
    },

    async pause(runId: string, options?: OperatorOptions): Promise<unknown> {
      return operator(
        client,
        "pauseRun",
        runId,
        options === undefined ? [] : [options],
      );
    },

    async continue(runId: string, options?: OperatorOptions): Promise<unknown> {
      return operator(
        client,
        "continueRun",
        runId,
        options === undefined ? [] : [options],
      );
    },

    async limit(
      runId: string,
      maxConcurrent: number,
      options?: OperatorOptions,
    ): Promise<unknown> {
      if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
        throw new UsageError("limit requires a positive concurrency cap");
      }
      return operator(client, "limitRun", runId, [
        maxConcurrent,
        ...(options === undefined ? [] : [options]),
      ]);
    },

    async retry(runId: string, options?: OperatorOptions): Promise<unknown> {
      return operator(
        client,
        "retryRun",
        runId,
        options === undefined ? [] : [options],
      );
    },

    async amend(
      runId: string,
      amendment: {
        plan?: unknown;
        json?: unknown;
        apply?: boolean;
        newRunId?: string;
      },
    ): Promise<unknown> {
      const input = amendment.json ?? amendment.plan;
      if (input === undefined) {
        throw new UsageError("amend requires a replacement plan");
      }
      const payload = {
        input,
        ...(amendment.newRunId === undefined
          ? {}
          : { newRunId: amendment.newRunId }),
        ...(amendment.apply === undefined ? {} : { apply: amendment.apply }),
      };
      return operator(client, "amendRun", runId, [payload]);
    },

    async drain(drainOptions: { graceMs?: number } = {}): Promise<unknown> {
      if (typeof client.drain !== "function") {
        throw new CliError(
          "the connected core client does not expose drain()",
          { code: "RUNTIME" },
        );
      }
      return client.drain(
        drainOptions.graceMs === undefined
          ? {}
          : { graceMs: drainOptions.graceMs },
      );
    },
  };

  return flow;
}

/**
 * Forward one lifecycle call. A client without the operator surface is a
 * capability gap, reported as a runtime error rather than a silent success.
 */
async function operator(
  client: ClientLike,
  method: keyof Pick<
    ClientLike,
    "pauseRun" | "continueRun" | "limitRun" | "retryRun" | "amendRun"
  >,
  runId: string,
  args: unknown[] = [],
): Promise<unknown> {
  const fn = client[method];
  if (typeof fn !== "function") {
    throw new CliError(
      `the connected core client does not expose ${method}()`,
      { code: "RUNTIME", hint: "start the daemon with the same CLI version" },
    );
  }
  return (fn as (...args: unknown[]) => Promise<unknown>).call(
    client,
    runId,
    ...args,
  );
}

const silentWriter: Writer = { write: () => undefined };

/**
 * Reduce a script strategy reference to the ID the daemon understands.
 *
 * A trusted script passes the imported strategy instance; the daemon executes
 * that registered instance. Only `id` is read here: `compile`/`decide` are
 * never called, and no method or other property is copied into the request.
 * A plain string remains accepted as the legacy wire form.
 */
function strategyId(value: StrategyRef): string {
  if (typeof value === "string") {
    if (value.length > 0) return value;
    throw new UsageError("start requires a non-empty strategy ID");
  }
  if (value !== null && typeof value === "object") {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  throw new UsageError(
    "start requires a strategy instance or a non-empty strategy ID",
    'import the strategy and pass the instance, for example `strategy: workflowStrategy` from "@nones/agentflow-strategy-workflow"',
  );
}

/**
 * Normalize an append source into the core request shape. Arrays and single
 * waves keep working; a plan object forwards `scripts` and `gates` unchanged so
 * trusted non-agent steps are never dropped at the CLI boundary.
 */
export function normalizeAppendPlan(input: unknown): AppendPlan {
  if (Array.isArray(input)) return { waves: input as WaveSpec[] };
  if (input && typeof input === "object") {
    const candidate = input as {
      waves?: unknown;
      agents?: unknown;
      id?: unknown;
      scripts?: unknown;
      gates?: unknown;
    };
    if (Array.isArray(candidate.waves)) {
      const plan: AppendPlan = { waves: candidate.waves as WaveSpec[] };
      copyAppendSteps(plan, candidate, "scripts");
      copyAppendSteps(plan, candidate, "gates");
      return plan;
    }
    if (Array.isArray(candidate.agents) && typeof candidate.id === "string") {
      return { waves: [input as WaveSpec] };
    }
  }
  throw new UsageError(
    "append requires an array of waves or an object with a waves array",
  );
}

function copyAppendSteps(
  plan: AppendPlan,
  source: { scripts?: unknown; gates?: unknown },
  key: "scripts" | "gates",
): void {
  const value = source[key];
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new UsageError(`append plan ${key} must be an array`);
  }
  plan[key] = value as NonNullable<AppendPlan[typeof key]>;
}

/**
 * Legacy waves-only view. Prefer `normalizeAppendPlan`: this helper cannot
 * carry `scripts` or `gates`, so an append caller must forward the full plan.
 */
export function normalizeWaves(input: unknown): WaveSpec[] {
  return normalizeAppendPlan(input).waves;
}

export function normalizeEvents(result: unknown): AgentFlowEvent[] {
  if (Array.isArray(result)) return result as AgentFlowEvent[];
  if (result && typeof result === "object") {
    const candidate = result as { events?: unknown };
    if (Array.isArray(candidate.events))
      return candidate.events as AgentFlowEvent[];
  }
  return [];
}

/**
 * Validate one run snapshot at the CLI wire boundary.
 *
 * Core always returns the native shape, but scripts and older daemons may
 * return a partial snapshot or the legacy `runId`/`state` aliases. The result
 * always carries the canonical `id`, `status`, `agents` and `waves` fields;
 * recognized aliases are preserved for callers that still read them.
 */
export function asSnapshot(result: unknown): RunSnapshot {
  if (!isRecord(result)) {
    throw invalidSnapshot("core returned a non-object run snapshot");
  }

  const id = nonEmptyString(result, "id") ?? nonEmptyString(result, "runId");
  if (id === undefined) {
    throw invalidSnapshot("run snapshot has no id or runId");
  }

  const planRecord = isRecord(result.plan) ? result.plan : undefined;
  const waves = normalizeWaveSnapshots(result.waves ?? planRecord?.waves);
  const agents =
    normalizeAgentSnapshots(result.agents, "") ??
    waves.flatMap((wave) => wave.agents);

  const snapshot: RunSnapshot = {
    id,
    status: normalizeRunStatus(result.status ?? result.state),
    strategy: stringValue(result, "strategy") ?? "",
    adapter: stringValue(result, "adapter") ?? "",
    sealed: booleanValue(result, "sealed") ?? false,
    waves,
    agents,
    artifacts: normalizeArtifactSnapshots(result.artifacts),
    createdAt: finiteNumber(result, "createdAt") ?? 0,
    updatedAt: finiteNumber(result, "updatedAt") ?? 0,
  };

  copyStrings(snapshot, result, [
    "name",
    "predecessorId",
    "successorId",
    "profile",
    "projectId",
    "projectDir",
    "scriptDigest",
    "invocationId",
    "error",
  ]);
  copyNumbers(snapshot, result, [
    "maxConcurrent",
    "activeTurns",
    "revision",
    "startedAt",
  ]);
  copyBooleans(snapshot, result, ["stopped", "terminal", "done"]);

  const runIdAlias = stringValue(result, "runId");
  if (runIdAlias !== undefined) snapshot.runId = runIdAlias;
  if (typeof result.state === "string") snapshot.state = snapshot.status;

  if (planRecord !== undefined) {
    snapshot.plan = {
      ...planRecord,
      waves: normalizeWaveSnapshots(planRecord.waves),
    };
  }

  copyAdditionalFields(snapshot, result);

  return snapshot;
}

/** Normalize the several list shapes a core client may answer with. */
export function asRunSnapshots(result: unknown): RunSnapshot[] {
  if (Array.isArray(result)) return result.map(asSnapshot);
  if (isRecord(result)) {
    if (Array.isArray(result.runs)) return result.runs.map(asSnapshot);
    if (typeof result.id === "string" || typeof result.runId === "string") {
      return [asSnapshot(result)];
    }
    return Object.values(result).filter(isRecord).map(asSnapshot);
  }
  return [];
}

export function runIdOf(snapshot: unknown): string | undefined {
  if (!snapshot || typeof snapshot !== "object") return undefined;
  const raw = snapshot as { id?: unknown; runId?: unknown };
  if (typeof raw.id === "string") return raw.id;
  if (typeof raw.runId === "string") return raw.runId;
  return undefined;
}

export function isRunTerminal(snapshot: RunSnapshot): boolean {
  if (snapshot.terminal === true || snapshot.done === true) return true;
  return RUN_TERMINAL.has(snapshot.status);
}

export function isWaveTerminal(wave: WaveSnapshot): boolean {
  return WAVE_TERMINAL.has(wave.status);
}

export function findWave(
  snapshot: RunSnapshot,
  waveId: string,
): WaveSnapshot | undefined {
  const waves = extractWaves(snapshot);
  if (!waves) return undefined;
  return waves.find((wave) => wave.id === waveId);
}

export function allWavesTerminal(snapshot: RunSnapshot): boolean {
  const waves = extractWaves(snapshot);
  if (!waves) return false;
  return waves.every((wave) => isWaveTerminal(wave));
}

export function extractWaves(
  snapshot: RunSnapshot,
): WaveSnapshot[] | undefined {
  if (!Array.isArray(snapshot.waves) || snapshot.waves.length === 0) {
    return undefined;
  }
  return snapshot.waves;
}

function normalizeWaveSnapshots(value: unknown): WaveSnapshot[] {
  if (Array.isArray(value)) {
    return value.map((entry, index) => normalizeWave(entry, index));
  }
  if (isRecord(value)) {
    return Object.entries(value).map(([id, entry], index) =>
      normalizeWave(entry, index, id),
    );
  }
  return [];
}

function normalizeWave(
  value: unknown,
  index: number,
  inheritedId?: string,
): WaveSnapshot {
  if (!isRecord(value)) {
    if (inheritedId !== undefined) {
      return {
        id: inheritedId,
        index,
        status: normalizeWaveStatus(value),
        agents: [],
      };
    }
    throw invalidSnapshot(`wave at index ${index} is not an object`);
  }

  const id =
    nonEmptyString(value, "id") ??
    nonEmptyString(value, "waveId") ??
    inheritedId;
  if (id === undefined) {
    throw invalidSnapshot(`wave at index ${index} has no id`);
  }

  const nestedStatus = isRecord(value.result) ? value.result.status : undefined;
  let status = normalizeWaveStatus(value.status ?? value.state);
  if (
    !WAVE_TERMINAL.has(status) &&
    typeof nestedStatus === "string" &&
    WAVE_TERMINAL.has(nestedStatus.toLowerCase())
  ) {
    status = normalizeWaveStatus(nestedStatus);
  }

  const wave: WaveSnapshot = {
    id,
    index: finiteNumber(value, "index") ?? index,
    status,
    agents: normalizeAgentSnapshots(value.agents, id) ?? [],
  };
  const hole = booleanValue(value, "hole");
  if (hole !== undefined) wave.hole = hole;
  if (Array.isArray(value.steps)) {
    wave.steps = value.steps as NonNullable<WaveSnapshot["steps"]>;
  }
  return wave;
}

function normalizeAgentSnapshots(
  value: unknown,
  waveId: string,
): AgentSnapshot[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((entry, index) => normalizeAgent(entry, waveId, index));
}

function normalizeAgent(
  value: unknown,
  waveId: string,
  index: number,
): AgentSnapshot {
  if (!isRecord(value)) {
    throw invalidSnapshot(`agent at index ${index} is not an object`);
  }

  const id = nonEmptyString(value, "id") ?? nonEmptyString(value, "agentId");
  if (id === undefined) {
    throw invalidSnapshot(`agent at index ${index} has no id`);
  }

  const agent: AgentSnapshot = {
    id,
    waveId: nonEmptyString(value, "waveId") ?? waveId,
    status: normalizeAgentStatus(value.status ?? value.state),
    turns: finiteNumber(value, "turns") ?? 0,
    strategy: stringValue(value, "strategy") ?? "",
    adapter: stringValue(value, "adapter") ?? "",
    prompt: stringValue(value, "prompt") ?? "",
  };

  copyStrings(agent, value, ["session", "profile"]);
  const result = normalizeAgentResult(value.result);
  if (result !== undefined) agent.result = result;
  return agent;
}

function normalizeAgentResult(value: unknown): AgentResultSnapshot | undefined {
  if (!isRecord(value)) return undefined;

  const result: AgentResultSnapshot = {};
  const status = nonEmptyString(value, "status");
  if (status !== undefined && TURN_STATUSES.has(status)) {
    result.status = status as AgentResultSnapshot["status"];
  }
  copyStrings(result, value, ["text", "error", "reason"]);
  if (isRecord(value.artifacts)) result.artifacts = { ...value.artifacts };
  return result;
}

function normalizeArtifactSnapshots(value: unknown): ArtifactSnapshot[] {
  if (!Array.isArray(value)) return [];

  const artifacts: ArtifactSnapshot[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry)) {
      throw invalidSnapshot(`artifact at index ${index} is not an object`);
    }
    const id = nonEmptyString(entry, "id");
    if (id === undefined) {
      throw invalidSnapshot(`artifact at index ${index} has no id`);
    }
    const type =
      entry.type === "json" || entry.type === "text" || entry.type === "file"
        ? entry.type
        : "json";
    const state =
      entry.state === "declared" ||
      entry.state === "staged" ||
      entry.state === "missing" ||
      entry.state === "invalid"
        ? entry.state
        : "declared";
    const artifact: ArtifactSnapshot = {
      id,
      type,
      required: booleanValue(entry, "required") ?? false,
      state,
    };
    const error = stringValue(entry, "error");
    if (error !== undefined) artifact.error = error;
    artifacts.push(artifact);
  }
  return artifacts;
}

function normalizeRunStatus(value: unknown): RunStatus {
  const status = typeof value === "string" ? value.toLowerCase() : "";
  if (RUN_STATUSES.has(status as RunStatus)) return status as RunStatus;
  const legacy = LEGACY_RUN_STATUS[status];
  if (legacy !== undefined) return legacy;
  if (status === "") return "running";
  throw invalidSnapshot(`run snapshot has an unknown status "${value}"`);
}

function normalizeWaveStatus(value: unknown): WaveStatus {
  const status = typeof value === "string" ? value.toLowerCase() : "";
  if (WAVE_STATUSES.has(status as WaveStatus)) return status as WaveStatus;
  const legacy = LEGACY_WAVE_STATUS[status];
  if (legacy !== undefined) return legacy;
  if (status === "") return "pending";
  throw invalidSnapshot(`wave has an unknown status "${value}"`);
}

function normalizeAgentStatus(value: unknown): AgentStatus {
  const status = typeof value === "string" ? value.toLowerCase() : "";
  if (AGENT_STATUSES.has(status as AgentStatus)) return status as AgentStatus;
  const legacy = LEGACY_AGENT_STATUS[status];
  if (legacy !== undefined) return legacy;
  if (status === "") return "pending";
  throw invalidSnapshot(`agent has an unknown status "${value}"`);
}

function copyStrings(
  target: object,
  source: Record<string, unknown>,
  keys: readonly string[],
): void {
  const record = target as Record<string, unknown>;
  for (const key of keys) {
    const value = stringValue(source, key);
    if (value !== undefined) record[key] = value;
  }
}

function copyNumbers(
  target: object,
  source: Record<string, unknown>,
  keys: readonly string[],
): void {
  const record = target as Record<string, unknown>;
  for (const key of keys) {
    const value = finiteNumber(source, key);
    if (value !== undefined) record[key] = value;
  }
}

function copyBooleans(
  target: object,
  source: Record<string, unknown>,
  keys: readonly string[],
): void {
  const record = target as Record<string, unknown>;
  for (const key of keys) {
    const value = booleanValue(source, key);
    if (value !== undefined) record[key] = value;
  }
}

const SNAPSHOT_FIELDS = new Set([
  "id",
  "runId",
  "status",
  "state",
  "strategy",
  "adapter",
  "sealed",
  "waves",
  "agents",
  "artifacts",
  "createdAt",
  "updatedAt",
  "name",
  "predecessorId",
  "successorId",
  "profile",
  "projectId",
  "projectDir",
  "scriptDigest",
  "invocationId",
  "error",
  "maxConcurrent",
  "activeTurns",
  "revision",
  "startedAt",
  "stopped",
  "terminal",
  "done",
  "plan",
]);

/** Preserve additive daemon fields without letting them replace native ones. */
function copyAdditionalFields(
  snapshot: RunSnapshot,
  source: Record<string, unknown>,
): void {
  const record = snapshot as Record<string, unknown>;
  for (const [key, value] of Object.entries(source)) {
    if (!SNAPSHOT_FIELDS.has(key)) record[key] = value;
  }
}

function stringValue(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function nonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = stringValue(record, key);
  return value !== undefined && value.length > 0 ? value : undefined;
}

function finiteNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function booleanValue(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function invalidSnapshot(message: string): CliError {
  return new CliError(message, {
    code: "RUNTIME",
    hint: "make sure the daemon and the CLI use compatible AgentFlow versions",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
