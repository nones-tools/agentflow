import { CliError, TimeoutError, UsageError } from "./errors";
import { emitArtifact, normalizeArtifact } from "./output";
import type {
  AgentFlowEvent,
  ClientLike,
  EventsOptions,
  FlowFacade,
  FlowOutputOptions,
  OperatorOptions,
  RunRequest,
  RunSnapshot,
  SendOptions,
  WaveSpec,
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
    async start(request: RunRequest): Promise<RunSnapshot> {
      if (!request || typeof request !== "object") {
        throw new UsageError("start requires a run request object");
      }
      const resolved: RunRequest = { ...request };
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
    ): Promise<RunSnapshot | Record<string, unknown>> {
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
      wavesOrPlan: WaveSpec[] | { waves: WaveSpec[] } | WaveSpec,
    ): Promise<unknown> {
      return client.append(runId, { waves: normalizeWaves(wavesOrPlan) });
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

    async seal(runId: string): Promise<unknown> {
      return client.seal(runId);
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

    async cancel(runId: string): Promise<unknown> {
      return client.cancel(runId);
    },

    async resume(
      runId: string,
      agentId: string,
      resumeOptions: { prompt?: string } = {},
    ): Promise<unknown> {
      return client.resume(runId, agentId, resumeOptions);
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

    async runs(): Promise<unknown> {
      return client.runs();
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

export function normalizeWaves(input: unknown): WaveSpec[] {
  if (Array.isArray(input)) return input;
  if (input && typeof input === "object") {
    const candidate = input as {
      waves?: unknown;
      agents?: unknown;
      id?: unknown;
    };
    if (Array.isArray(candidate.waves)) return candidate.waves as WaveSpec[];
    if (Array.isArray(candidate.agents) && typeof candidate.id === "string") {
      return [input as WaveSpec];
    }
  }
  throw new UsageError(
    "append requires an array of waves or an object with a waves array",
  );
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

export function asSnapshot(result: unknown): RunSnapshot {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return result as RunSnapshot;
  }
  return { value: result };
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
  const status = statusOf(snapshot);
  return status !== undefined && RUN_TERMINAL.has(status);
}

export function isWaveTerminal(wave: Record<string, unknown>): boolean {
  if (wave.terminal === true || wave.done === true) return true;
  const status = statusOf(wave);
  if (status === undefined) return false;
  if (WAVE_TERMINAL.has(status)) return true;
  const result = wave.result;
  if (result && typeof result === "object") {
    const nested = statusOf(result as Record<string, unknown>);
    if (nested !== undefined && WAVE_TERMINAL.has(nested)) return true;
  }
  return false;
}

export function findWave(
  snapshot: RunSnapshot,
  waveId: string,
): Record<string, unknown> | undefined {
  const waves = extractWaves(snapshot);
  if (!waves) return undefined;
  return waves.find((wave) => wave.id === waveId || wave.waveId === waveId);
}

export function allWavesTerminal(snapshot: RunSnapshot): boolean {
  const waves = extractWaves(snapshot);
  if (!waves || waves.length === 0) return false;
  return waves.every((wave) => isWaveTerminal(wave));
}

export function extractWaves(
  snapshot: RunSnapshot,
): Record<string, unknown>[] | undefined {
  let waves: unknown = snapshot.waves;
  if (waves === undefined) {
    const plan = snapshot.plan;
    if (plan && typeof plan === "object") {
      waves = (plan as { waves?: unknown }).waves;
    }
  }
  if (Array.isArray(waves)) {
    return waves.filter(isRecord);
  }
  if (waves && typeof waves === "object") {
    return Object.entries(waves as Record<string, unknown>).map(
      ([id, value]) => {
        if (isRecord(value)) return { id, ...value };
        return { id, status: value };
      },
    );
  }
  return undefined;
}

function statusOf(value: Record<string, unknown>): string | undefined {
  for (const key of ["status", "state", "phase"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate.toLowerCase();
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
