import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  prepareArtifact,
  readArtifactOutput,
  requiredArtifactFailure,
  stagedValueJson,
} from "./artifacts";
import { AgentFlowError, asAgentFlowError } from "./errors";
import { newId } from "./ids";
import {
  assertSerializable,
  fromJson,
  isPlainObject,
  sleep,
  toJson,
} from "./json";
import {
  createModuleBroker,
  moduleResultPrompt,
  parseModuleToolReply,
  type ModuleBroker,
} from "./modules";
import { QuotaManager, quotaGroupName } from "./quota";
import { Store, type QuotaRateLimitResult } from "./store";
import type {
  AgentResultSnapshot,
  AgentSpec,
  AppendRequest,
  ArtifactDeclaration,
  ArtifactOutput,
  Engine,
  EngineEvent,
  EngineOptions,
  EventOptions,
  LimitsSnapshot,
  MessageSnapshot,
  MessageState,
  Profile,
  ProviderAdapter,
  RateLimitInfo,
  ResumeOptions,
  RunPlan,
  RunRequest,
  RunSnapshot,
  RunStatus,
  SendOptions,
  Strategy,
  TurnDecision,
  TurnRequest,
  TurnResult,
  WaveSpec,
  WaveStatus,
} from "./types";
import {
  validateAdapters,
  validateProfiles,
  validateRunPlan,
  validateStrategies,
} from "./validation";

const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

const TERMINAL_WAVE: ReadonlySet<WaveStatus> = new Set([
  "completed",
  "failed",
  "blocked",
  "cancelled",
]);

interface ResolvedAgent {
  spec: AgentSpec;
  profile: Profile;
  profileId: string;
  adapter: string;
  strategy: Strategy;
}

interface InflightHandle {
  runId: string;
  controller: AbortController;
}

export function createEngine(options: EngineOptions): Engine {
  return new EngineImpl(options);
}

export class EngineImpl implements Engine {
  private readonly store: Store;
  private readonly quota: QuotaManager;
  private readonly profiles: Map<string, Profile>;
  private readonly defaultProfile?: string;
  private readonly adapters: Map<string, ProviderAdapter>;
  private readonly strategies: Map<string, Strategy>;
  private readonly modules: ModuleBroker;
  private readonly moduleCallLimit?: number;
  private readonly verifiers: Record<
    string,
    (evidence: unknown) => boolean | Promise<boolean>
  >;
  private readonly readyPromise: Promise<void>;

  private closed = false;
  private recoveryDone = false;
  private readonly runAborts = new Map<string, AbortController>();
  private readonly turnHandles = new Map<string, InflightHandle>();
  private readonly schedulers = new Map<string, Promise<void>>();
  private readonly pendingSchedules = new Set<string>();
  private readonly executingAgents = new Set<string>();
  private readonly drainingMessages = new Set<string>();

  constructor(options: EngineOptions) {
    if (!isPlainObject(options)) {
      throw new AgentFlowError(
        "validation",
        "engine options must be an object",
      );
    }
    if (typeof options.stateDir !== "string" || options.stateDir === "") {
      throw new AgentFlowError(
        "validation",
        "stateDir must be a non-empty string",
      );
    }
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    const stateDirectory = lstatSync(options.stateDir);
    if (
      !stateDirectory.isDirectory() ||
      (typeof process.getuid === "function" &&
        stateDirectory.uid !== process.getuid()) ||
      (stateDirectory.mode & 0o777) !== 0o700
    ) {
      throw new AgentFlowError(
        "validation",
        "stateDir must be an owner-only directory with mode 0700",
      );
    }

    const profiles = validateProfiles(options.profiles);
    const adapters = validateAdapters(options.adapters);
    const strategies = validateStrategies(options.strategies);
    this.modules = createModuleBroker(options.modules);
    if (options.moduleCallLimit !== undefined) {
      if (
        typeof options.moduleCallLimit !== "number" ||
        !Number.isSafeInteger(options.moduleCallLimit) ||
        options.moduleCallLimit < 1
      ) {
        throw new AgentFlowError(
          "validation",
          "moduleCallLimit must be a positive safe integer",
        );
      }
      this.moduleCallLimit = options.moduleCallLimit;
    }
    if (
      options.defaultProfile !== undefined &&
      typeof options.defaultProfile !== "string"
    ) {
      throw new AgentFlowError("validation", "defaultProfile must be a string");
    }
    this.profiles = new Map(profiles.map((profile) => [profile.id, profile]));
    this.defaultProfile = options.defaultProfile;
    if (
      this.defaultProfile !== undefined &&
      !this.profiles.has(this.defaultProfile)
    ) {
      throw new AgentFlowError(
        "validation",
        `default profile ${this.defaultProfile} is not configured`,
      );
    }
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.strategies = new Map(
      strategies.map((strategy) => [strategy.id, strategy]),
    );
    this.verifiers = options.verifiers ?? {};

    const root = join(options.stateDir, "state.db");
    this.store = new Store(root);
    try {
      chmodSync(root, 0o600);
    } catch {
      // Best effort; the parent directory is owner-only.
    }
    this.quota = new QuotaManager(this.store, options.quota);

    for (const profile of profiles) this.quota.ensure(profile);

    this.readyPromise = this.recover();
    // Avoid unhandled rejection warnings while still rejecting every public
    // call that awaits readiness.
    this.readyPromise.catch(() => {});
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  // ------------------------------------------------------------- requests

  async start(request: RunRequest): Promise<RunSnapshot> {
    await this.readyPromise;
    this.ensureOpen();
    if (!isPlainObject(request)) {
      throw new AgentFlowError("validation", "run request must be an object");
    }
    if (typeof request.strategy !== "string" || request.strategy === "") {
      throw new AgentFlowError("validation", "request.strategy must be set");
    }
    if (request.profile !== undefined && typeof request.profile !== "string") {
      throw new AgentFlowError(
        "validation",
        "request.profile must be a string",
      );
    }
    try {
      assertSerializable(request.input, "request.input");
    } catch (error) {
      throw new AgentFlowError("validation", (error as Error).message);
    }
    const strategy = this.strategies.get(request.strategy);
    if (strategy === undefined) {
      throw new AgentFlowError(
        "validation",
        `strategy ${request.strategy} is not registered`,
      );
    }

    let rawPlan: RunPlan;
    try {
      rawPlan = strategy.compile(request.input);
    } catch (error) {
      throw new AgentFlowError(
        "validation",
        `strategy ${strategy.id} failed to compile its input: ${(error as Error).message}`,
      );
    }
    const plan = validateRunPlan(rawPlan);
    const runProfile = this.profileFor(request.profile ?? plan.profile);

    const runId =
      request.id === undefined ? newId("run") : validateRunId(request.id);
    if (this.store.hasRun(runId)) {
      throw new AgentFlowError("conflict", `run ${runId} already exists`);
    }

    const resolved: ResolvedAgent[] = [];
    for (const wave of plan.waves) {
      for (const spec of wave.agents) {
        resolved.push(this.resolveAgent(spec, runProfile, strategy));
      }
    }

    const now = Date.now();
    this.store.tx(() => {
      this.store.insertRun({
        id: runId,
        strategy: strategy.id,
        requestJson: toJson(request),
        profileId: runProfile.id,
        profileJson: toJson(runProfile),
        adapter: runProfile.adapter,
        sealed: plan.sealed,
        status: "idle",
        createdAt: now,
      });
      let index = 0;
      for (const wave of plan.waves) {
        this.store.insertWave(runId, {
          id: wave.id,
          index,
          status: "pending",
          createdAt: now,
        });
        index += 1;
        for (const spec of wave.agents) {
          const match = resolved.find((entry) => entry.spec.id === spec.id);
          if (match === undefined) {
            throw new AgentFlowError(
              "internal",
              `agent ${spec.id} was not resolved`,
            );
          }
          this.store.insertAgent(runId, {
            id: spec.id,
            waveId: wave.id,
            specJson: toJson(spec),
            profileId: match.profileId,
            profileJson: toJson(match.profile),
            adapter: match.adapter,
            strategy: match.strategy.id,
            strategyInputJson:
              spec.strategyInput === undefined
                ? undefined
                : toJson(spec.strategyInput),
            status: "pending",
            createdAt: now,
          });
        }
      }
      for (const artifact of plan.artifacts) {
        this.store.insertArtifact(runId, artifact, now);
      }
      this.store.emit({
        runId,
        type: "run.created",
        data: {
          strategy: strategy.id,
          profile: runProfile.id,
          adapter: runProfile.adapter,
          sealed: plan.sealed,
          waves: plan.waves.length,
          agents: resolved.length,
        },
      });
    });

    this.scheduleRun(runId);
    return this.snapshot(runId);
  }

  runs(): RunSnapshot[] {
    this.ensureOpen();
    return this.store.listRunSnapshots();
  }

  status(id: string): RunSnapshot {
    this.ensureOpen();
    return this.snapshot(id);
  }

  events(id: string, options: EventOptions = {}): EngineEvent[] {
    this.ensureOpen();
    this.requireRun(id);
    if (options.after !== undefined) {
      if (
        typeof options.after !== "number" ||
        !Number.isFinite(options.after) ||
        options.after < 0
      ) {
        throw new AgentFlowError(
          "validation",
          "events.after must be a non-negative number",
        );
      }
    }
    if (options.agentId !== undefined && typeof options.agentId !== "string") {
      throw new AgentFlowError("validation", "events.agentId must be a string");
    }
    return this.store.listEvents(id, options);
  }

  async append(id: string, request: AppendRequest): Promise<RunSnapshot> {
    await this.readyPromise;
    this.ensureOpen();
    const run = this.requireRun(id);
    if (run.sealed === 1) {
      throw new AgentFlowError("sealed", `run ${id} is sealed`);
    }
    if (run.status === "cancelled") {
      throw new AgentFlowError("conflict", `run ${id} is cancelled`);
    }
    if (TERMINAL_RUN.has(run.status)) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} is ${run.status} and cannot accept waves`,
      );
    }
    if (!isPlainObject(request) || !Array.isArray(request.waves)) {
      throw new AgentFlowError(
        "validation",
        "append request.waves must be an array",
      );
    }
    const plan = validateRunPlan({ waves: request.waves });
    const runProfile =
      run.profile_json === null
        ? this.profileFor()
        : fromJson<Profile>(run.profile_json, this.profileFor());
    const runStrategy = this.strategies.get(run.strategy);
    if (runStrategy === undefined) {
      throw new AgentFlowError(
        "conflict",
        `run strategy ${run.strategy} is no longer registered`,
      );
    }

    const existingWaves = new Map(
      this.store.getWaveRows(id).map((wave) => [wave.id, wave]),
    );
    const existingAgents = new Set(
      this.store.getAgentRows(id).map((agent) => agent.id),
    );
    let nextIndex = this.store.getWaveRows(id).length;
    const now = Date.now();

    interface PendingWave {
      wave: WaveSpec;
      existing: boolean;
      index: number;
      resolved: ResolvedAgent[];
    }
    const pending: PendingWave[] = [];
    for (const wave of plan.waves) {
      const existing = existingWaves.get(wave.id);
      if (existing !== undefined) {
        if (
          existing.status === "completed" ||
          existing.status === "failed" ||
          existing.status === "blocked" ||
          existing.status === "cancelled"
        ) {
          throw new AgentFlowError(
            "conflict",
            `wave ${wave.id} is ${existing.status} and is immutable`,
          );
        }
      }
      for (const spec of wave.agents) {
        if (existingAgents.has(spec.id)) {
          throw new AgentFlowError(
            "validation",
            `agent id ${spec.id} already exists in run ${id}`,
          );
        }
        existingAgents.add(spec.id);
      }
      const resolved = wave.agents.map((spec) =>
        this.resolveAgent(spec, runProfile, runStrategy),
      );
      pending.push({
        wave,
        existing: existing !== undefined,
        index: existing === undefined ? nextIndex : existing.idx,
        resolved,
      });
      if (existing === undefined) nextIndex += 1;
    }

    this.store.tx(() => {
      for (const entry of pending) {
        if (!entry.existing) {
          this.store.insertWave(id, {
            id: entry.wave.id,
            index: entry.index,
            status: "pending",
            createdAt: now,
          });
        }
        for (const spec of entry.wave.agents) {
          const match = entry.resolved.find(
            (candidate) => candidate.spec.id === spec.id,
          );
          if (match === undefined) {
            throw new AgentFlowError(
              "internal",
              `agent ${spec.id} was not resolved`,
            );
          }
          this.store.insertAgent(id, {
            id: spec.id,
            waveId: entry.wave.id,
            specJson: toJson(spec),
            profileId: match.profileId,
            profileJson: toJson(match.profile),
            adapter: match.adapter,
            strategy: match.strategy.id,
            strategyInputJson:
              spec.strategyInput === undefined
                ? undefined
                : toJson(spec.strategyInput),
            status: "pending",
            createdAt: now,
          });
        }
        this.store.emit({
          runId: id,
          waveId: entry.wave.id,
          type: entry.existing ? "wave.appended" : "wave.added",
          data: { agents: entry.wave.agents.map((agent) => agent.id) },
        });
      }
      this.store.emit({
        runId: id,
        type: "run.appended",
        data: {
          waves: plan.waves.length,
          agents: plan.waves.reduce(
            (total, wave) => total + wave.agents.length,
            0,
          ),
        },
      });
    });

    this.scheduleRun(id);
    return this.snapshot(id);
  }

  async send(
    id: string,
    agentId: string,
    options: SendOptions,
  ): Promise<MessageSnapshot> {
    await this.readyPromise;
    this.ensureOpen();
    const run = this.requireRun(id);
    if (run.sealed === 1) {
      throw new AgentFlowError("sealed", `run ${id} is sealed`);
    }
    if (TERMINAL_RUN.has(run.status)) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} is ${run.status} and cannot accept messages`,
      );
    }
    if (!isPlainObject(options) || typeof options.prompt !== "string") {
      throw new AgentFlowError(
        "validation",
        "send options.prompt must be a string",
      );
    }
    const agent = this.store.getAgentRow(id, agentId);
    if (agent === undefined) {
      throw new AgentFlowError(
        "not_found",
        `agent ${agentId} does not exist in run ${id}`,
      );
    }
    if (agent.session_id === null) {
      throw new AgentFlowError(
        "conflict",
        `agent ${agentId} has no provider session yet`,
      );
    }
    const delivery = options.delivery ?? "steer";
    if (delivery !== "steer" && delivery !== "queue") {
      throw new AgentFlowError(
        "validation",
        "send options.delivery must be steer or queue",
      );
    }
    if (options.fromRun !== undefined) {
      if (typeof options.fromRun !== "string") {
        throw new AgentFlowError(
          "validation",
          "send options.fromRun must be a string",
        );
      }
      this.requireRun(options.fromRun);
    }
    let messageId: string;
    if (options.messageId === undefined) {
      messageId = newId("message");
    } else {
      if (typeof options.messageId !== "string" || options.messageId === "") {
        throw new AgentFlowError(
          "validation",
          "send options.messageId must be a non-empty string",
        );
      }
      messageId = options.messageId;
    }
    if (this.store.getMessageRow(messageId) !== undefined) {
      throw new AgentFlowError(
        "conflict",
        `message ${messageId} already exists`,
      );
    }

    const now = Date.now();
    const initial: MessageState =
      delivery === "queue" ? "queued" : "delivering";
    this.store.tx(() => {
      this.store.insertMessage({
        id: messageId,
        runId: id,
        agentId,
        fromRun: options.fromRun,
        prompt: options.prompt,
        delivery,
        state: initial,
        sessionId: agent.session_id ?? undefined,
        createdAt: now,
      });
      this.store.emit({
        runId: id,
        agentId,
        type: delivery === "queue" ? "message.queued" : "message.delivering",
        data: {
          messageId,
          delivery,
          ...(options.fromRun === undefined
            ? {}
            : { fromRun: options.fromRun }),
        },
      });
    });

    if (delivery === "queue") {
      await this.drainQueuedMessages(id);
      const snapshot = this.store.messageSnapshot(messageId);
      if (snapshot === undefined) {
        throw new AgentFlowError(
          "internal",
          `message ${messageId} disappeared`,
        );
      }
      return snapshot;
    }

    const snapshot = await this.deliverMessage(messageId);
    if (snapshot === undefined) {
      throw new AgentFlowError("internal", `message ${messageId} disappeared`);
    }
    if (snapshot.state === "failed") {
      throw new AgentFlowError(
        "capability",
        snapshot.error ?? `message ${messageId} was rejected`,
        { messageId },
      );
    }
    if (snapshot.state === "interrupted") {
      throw new AgentFlowError(
        "interrupted",
        snapshot.error ?? `message ${messageId} has an unknown outcome`,
        { messageId },
      );
    }
    return snapshot;
  }

  async seal(id: string): Promise<RunSnapshot> {
    await this.readyPromise;
    this.ensureOpen();
    const run = this.requireRun(id);
    if (run.status === "cancelled") {
      throw new AgentFlowError("conflict", `run ${id} is cancelled`);
    }
    if (run.sealed === 0) {
      this.store.tx(() => {
        this.store.updateRun(id, {
          sealed: 1,
          updated_at: Date.now(),
        });
        this.store.emit({ runId: id, type: "run.sealed" });
      });
    }
    this.scheduleRun(id);
    return this.snapshot(id);
  }

  async cancel(id: string): Promise<RunSnapshot> {
    await this.readyPromise;
    this.ensureOpen();
    const run = this.requireRun(id);
    if (run.status === "cancelled") return this.snapshot(id);
    if (TERMINAL_RUN.has(run.status)) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} is ${run.status} and cannot be cancelled`,
      );
    }

    const inflight = this.store.listInflightTurnRows(id);
    const groupCounts = new Map<string, number>();
    const cancelRequests: Array<{
      adapter: ProviderAdapter;
      agent: AgentSpec;
      profile: Profile;
      sessionId: string;
    }> = [];
    for (const turn of inflight) {
      const agent = this.store.getAgentRow(id, turn.agent_id);
      if (agent === undefined) continue;
      const profile = fromJson<Profile>(agent.profile_json, {
        id: agent.profile_id,
        adapter: agent.adapter,
        settings: {},
      });
      const group = quotaGroupName(profile);
      groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
      const adapter = this.adapters.get(agent.adapter);
      if (adapter !== undefined && turn.session_id !== null) {
        cancelRequests.push({
          adapter,
          agent: fromJson<AgentSpec>(agent.spec_json, {
            id: agent.id,
            prompt: "",
            cwd: ".",
          }),
          profile,
          sessionId: turn.session_id,
        });
      }
    }

    const now = Date.now();
    this.store.tx(() => {
      this.store.updateRun(id, {
        status: "cancelled",
        error: "run cancelled",
        updated_at: now,
      });
      for (const wave of this.store.getWaveRows(id)) {
        if (!TERMINAL_WAVE.has(wave.status)) {
          this.store.updateWave(id, wave.id, {
            status: "cancelled",
            finished_at: now,
          });
          this.store.emit({
            runId: id,
            waveId: wave.id,
            type: "wave.cancelled",
          });
        }
      }
      for (const agent of this.store.getAgentRows(id)) {
        if (agent.status !== "succeeded" && agent.status !== "cancelled") {
          this.store.updateAgent(id, agent.id, {
            status: "cancelled",
            error: "run cancelled",
            finished_at: now,
          });
          this.store.emit({
            runId: id,
            waveId: agent.wave_id,
            agentId: agent.id,
            type: "agent.cancelled",
          });
        }
      }
      for (const turn of inflight) {
        this.store.updateTurn(turn.id, {
          state: "cancelled",
          error: "run cancelled",
          finished_at: now,
        });
        this.store.emit({
          runId: id,
          waveId: turn.wave_id,
          agentId: turn.agent_id,
          type: "turn.cancelled",
          data: { turnId: turn.id },
        });
      }
      for (const message of [
        ...this.store
          .listMessageRows(id)
          .filter(
            (entry) => entry.state === "queued" || entry.state === "delivering",
          ),
      ]) {
        this.store.updateMessage(message.id, {
          state: "cancelled",
          error: "run cancelled",
          updated_at: now,
        });
        this.store.emit({
          runId: id,
          agentId: message.agent_id,
          type: "message.cancelled",
          data: { messageId: message.id },
        });
      }
      this.store.emit({ runId: id, type: "run.cancelled" });
    });

    for (const [group, count] of groupCounts)
      this.store.releaseQuota(group, count);
    this.abortRun(id);
    for (const request of cancelRequests) {
      void request.adapter
        .cancel({
          sessionId: request.sessionId,
          agent: request.agent,
          profile: request.profile,
        })
        .catch(() => {});
    }
    return this.snapshot(id);
  }

  async resume(
    id: string,
    agentId: string,
    options: ResumeOptions = {},
  ): Promise<RunSnapshot> {
    await this.readyPromise;
    this.ensureOpen();
    const run = this.requireRun(id);
    if (run.status === "cancelled") {
      throw new AgentFlowError("conflict", `run ${id} is cancelled`);
    }
    if (run.status === "completed") {
      throw new AgentFlowError("conflict", `run ${id} is completed`);
    }
    if (!isPlainObject(options)) {
      throw new AgentFlowError(
        "validation",
        "resume options must be an object",
      );
    }
    const prompt = options.prompt;
    if (prompt !== undefined && typeof prompt !== "string") {
      throw new AgentFlowError(
        "validation",
        "resume options.prompt must be a string",
      );
    }
    const agent = this.store.getAgentRow(id, agentId);
    if (agent === undefined) {
      throw new AgentFlowError(
        "not_found",
        `agent ${agentId} does not exist in run ${id}`,
      );
    }
    if (agent.status !== "paused" && agent.status !== "interrupted") {
      throw new AgentFlowError(
        "conflict",
        `agent ${agentId} is ${agent.status}; only paused or interrupted agents can resume`,
      );
    }
    const profile = fromJson<Profile>(agent.profile_json, {
      id: agent.profile_id,
      adapter: agent.adapter,
      settings: {},
    });
    this.store.clearQuotaExhausted(quotaGroupName(profile));

    const now = Date.now();
    this.store.tx(() => {
      this.store.updateAgent(id, agentId, {
        status: "pending",
        error: null,
        next_prompt: prompt ?? null,
        finished_at: null,
      });
      const wave = this.store.getWaveRow(id, agent.wave_id);
      if (
        wave !== undefined &&
        (wave.status === "paused" || wave.status === "pending")
      ) {
        this.store.updateWave(id, wave.id, {
          status: "pending",
          started_at: null,
          finished_at: null,
        });
      }
      this.store.updateRun(id, {
        status: "running",
        error: null,
        updated_at: now,
      });
      this.store.emit({
        runId: id,
        waveId: agent.wave_id,
        agentId,
        type: "agent.resumed",
        data: {
          ...(prompt === undefined ? {} : { prompt }),
        },
      });
      this.store.emit({ runId: id, type: "run.resumed" });
    });

    this.scheduleRun(id);
    return this.snapshot(id);
  }

  limits(): LimitsSnapshot {
    this.ensureOpen();
    return this.quota.limits();
  }

  output(id: string, artifactId: string): ArtifactOutput {
    this.ensureOpen();
    this.requireRun(id);
    return readArtifactOutput(this.store, id, artifactId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.runAborts.values()) controller.abort();
    for (const handle of this.turnHandles.values()) {
      handle.controller.abort();
    }

    const inflight = this.store.listInflightTurnRows();
    const groupCounts = new Map<string, number>();
    const affectedRuns = new Set<string>();
    for (const turn of inflight) {
      affectedRuns.add(turn.run_id);
      const agent = this.store.getAgentRow(turn.run_id, turn.agent_id);
      if (agent === undefined) continue;
      const profile = fromJson<Profile>(agent.profile_json, {
        id: agent.profile_id,
        adapter: agent.adapter,
        settings: {},
      });
      const group = quotaGroupName(profile);
      groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
    }
    const now = Date.now();
    try {
      this.store.tx(() => {
        for (const turn of inflight) {
          this.store.updateTurn(turn.id, {
            state: "interrupted",
            error: "daemon stopped while the turn was in flight",
            finished_at: now,
          });
          this.store.emit({
            runId: turn.run_id,
            waveId: turn.wave_id,
            agentId: turn.agent_id,
            type: "turn.interrupted",
            data: { turnId: turn.id, reason: "daemon_stopped" },
          });
        }
        for (const message of this.store.listDeliveringMessageRows()) {
          this.store.updateMessage(message.id, {
            state: "interrupted",
            error: "daemon stopped while the message was in flight",
            updated_at: now,
          });
          this.store.emit({
            runId: message.run_id,
            agentId: message.agent_id,
            type: "message.interrupted",
            data: { messageId: message.id, reason: "daemon_stopped" },
          });
        }
        for (const runId of affectedRuns) {
          this.store.updateRun(runId, {
            status: "paused",
            error: "daemon stopped with in-flight work",
            updated_at: now,
          });
          this.store.emit({
            runId,
            type: "run.paused",
            data: { reason: "daemon_stopped" },
          });
          for (const agent of this.store.getAgentRows(runId)) {
            if (agent.status === "running") {
              this.store.updateAgent(runId, agent.id, {
                status: "interrupted",
                error: "daemon stopped while the turn was in flight",
                finished_at: now,
              });
              this.store.emit({
                runId,
                waveId: agent.wave_id,
                agentId: agent.id,
                type: "agent.interrupted",
                data: { reason: "daemon_stopped" },
              });
            }
          }
        }
      });
    } catch {
      // Closing is best effort; recovery on the next start is the authority.
    }
    for (const [group, count] of groupCounts) {
      try {
        this.store.releaseQuota(group, count);
      } catch {
        // Ignore during shutdown.
      }
    }

    await Promise.race([
      Promise.allSettled([...this.schedulers.values()]),
      sleep(100),
    ]);
    try {
      this.store.close();
    } catch {
      // Ignore a second close.
    }
  }

  // ------------------------------------------------------------ scheduling

  private scheduleRun(runId: string): void {
    if (this.closed || !this.recoveryDone) return;
    const active = this.schedulers.get(runId);
    if (active !== undefined) {
      this.pendingSchedules.add(runId);
      return;
    }
    let promise: Promise<void>;
    promise = this.runScheduler(runId)
      .catch((error) => {
        if (this.closed) return;
        this.handleSchedulerError(runId, error);
      })
      .finally(() => {
        if (this.schedulers.get(runId) === promise) {
          this.schedulers.delete(runId);
        }
        if (this.pendingSchedules.delete(runId)) {
          this.scheduleRun(runId);
        }
      });
    this.schedulers.set(runId, promise);
  }

  private async runScheduler(runId: string): Promise<void> {
    while (!this.closed) {
      const run = this.store.getRunRow(runId);
      if (run === undefined) return;
      if (TERMINAL_RUN.has(run.status) || run.status === "paused") return;

      const waves = this.store.getWaveRows(runId);
      const actionable = waves.find((wave) => !TERMINAL_WAVE.has(wave.status));
      if (actionable === undefined) {
        await this.drainQueuedMessages(runId);
        const current = this.store.getRunRow(runId);
        if (current === undefined || this.closed) return;
        if (current.status === "paused" || TERMINAL_RUN.has(current.status)) {
          return;
        }
        if (this.store.listQueuedMessageRows(runId).length > 0) {
          // Delivery is still in progress; its completion will reschedule.
          return;
        }
        this.finalizeRun(runId);
        return;
      }

      const earlier = waves.filter((wave) => wave.idx < actionable.idx);
      if (
        earlier.some(
          (wave) =>
            wave.status === "failed" ||
            wave.status === "blocked" ||
            wave.status === "cancelled",
        )
      ) {
        this.store.tx(() => {
          this.store.updateWave(runId, actionable.id, {
            status: "blocked",
            finished_at: Date.now(),
          });
          this.store.emit({
            runId,
            waveId: actionable.id,
            type: "wave.blocked",
          });
        });
        continue;
      }
      if (earlier.some((wave) => wave.status === "paused")) {
        this.store.tx(() => {
          this.store.updateRun(runId, {
            status: "paused",
            error: "a prerequisite wave is paused",
            updated_at: Date.now(),
          });
          this.store.emit({
            runId,
            type: "run.paused",
            data: { reason: "prerequisite_paused" },
          });
        });
        return;
      }

      if (actionable.status === "paused") return;

      if (actionable.status === "pending") {
        const now = Date.now();
        this.store.tx(() => {
          this.store.updateRun(runId, {
            status: "running",
            error: null,
            updated_at: now,
          });
          this.store.updateWave(runId, actionable.id, {
            status: "running",
            started_at: now,
          });
          this.store.emit({
            runId,
            waveId: actionable.id,
            type: "wave.started",
            data: {
              agents: this.store
                .getAgentRows(runId)
                .filter((agent) => agent.wave_id === actionable.id)
                .map((agent) => agent.id),
            },
          });
          this.store.emit({
            runId,
            type: "run.started",
            data: { waveId: actionable.id },
          });
        });
      }

      await this.executeWave(runId, actionable.id);
    }
  }

  private async executeWave(runId: string, waveId: string): Promise<void> {
    while (!this.closed) {
      const run = this.store.getRunRow(runId);
      if (
        run === undefined ||
        TERMINAL_RUN.has(run.status) ||
        run.status === "paused"
      ) {
        return;
      }
      const pending = this.store
        .getAgentRows(runId)
        .filter(
          (agent) => agent.wave_id === waveId && agent.status === "pending",
        );
      if (pending.length === 0) break;
      await Promise.all(
        pending.map((agent) => this.executeAgent(runId, agent.id)),
      );
    }

    if (this.closed) return;
    const run = this.store.getRunRow(runId);
    if (run === undefined || run.status === "cancelled") return;
    const agents = this.store
      .getAgentRows(runId)
      .filter((agent) => agent.wave_id === waveId);
    const now = Date.now();

    if (agents.some((agent) => agent.status === "failed")) {
      this.store.tx(() => {
        this.store.updateWave(runId, waveId, {
          status: "failed",
          finished_at: now,
        });
        this.store.emit({
          runId,
          waveId,
          type: "wave.failed",
        });
        const failedWave = this.store.getWaveRow(runId, waveId);
        if (failedWave !== undefined) {
          for (const wave of this.store.getWaveRows(runId)) {
            if (wave.idx > failedWave.idx && wave.status === "pending") {
              this.store.updateWave(runId, wave.id, {
                status: "blocked",
                finished_at: now,
              });
              this.store.emit({
                runId,
                waveId: wave.id,
                type: "wave.blocked",
              });
            }
          }
        }
        this.store.updateRun(runId, {
          status: "failed",
          error: "an agent failed",
          updated_at: now,
        });
        this.store.emit({
          runId,
          type: "run.failed",
          data: { reason: "agent_failed", waveId },
        });
      });
      return;
    }

    if (
      agents.some(
        (agent) => agent.status === "paused" || agent.status === "interrupted",
      )
    ) {
      this.store.tx(() => {
        this.store.updateWave(runId, waveId, {
          status: "paused",
          finished_at: now,
        });
        this.store.emit({ runId, waveId, type: "wave.paused" });
        this.store.updateRun(runId, {
          status: "paused",
          error: "an agent needs operator attention",
          updated_at: now,
        });
        this.store.emit({
          runId,
          type: "run.paused",
          data: { reason: "agent_paused", waveId },
        });
      });
      return;
    }

    if (agents.some((agent) => agent.status === "cancelled")) return;

    this.store.tx(() => {
      this.store.updateWave(runId, waveId, {
        status: "completed",
        finished_at: now,
      });
      this.store.emit({
        runId,
        waveId,
        type: "wave.completed",
      });
    });
    await this.drainQueuedMessages(runId);
  }

  private finalizeRun(runId: string): void {
    const run = this.store.getRunRow(runId);
    if (run === undefined) return;
    if (TERMINAL_RUN.has(run.status) || run.status === "paused") return;
    const waves = this.store.getWaveRows(runId);
    if (waves.some((wave) => !TERMINAL_WAVE.has(wave.status))) return;

    const now = Date.now();
    if (waves.some((wave) => wave.status === "cancelled")) {
      if (run.status !== "cancelled") {
        this.store.tx(() => {
          this.store.updateRun(runId, {
            status: "cancelled",
            updated_at: now,
          });
          this.store.emit({ runId, type: "run.cancelled" });
        });
      }
      return;
    }
    if (
      waves.some(
        (wave) => wave.status === "failed" || wave.status === "blocked",
      )
    ) {
      if (run.status !== "failed") {
        this.store.tx(() => {
          this.store.updateRun(runId, {
            status: "failed",
            error: "a wave failed or was blocked",
            updated_at: now,
          });
          this.store.emit({
            runId,
            type: "run.failed",
            data: { reason: "wave_failed_or_blocked" },
          });
        });
      }
      return;
    }
    const failure =
      run.sealed === 1 ? requiredArtifactFailure(this.store, runId) : undefined;
    if (failure !== undefined) {
      this.store.tx(() => {
        for (const artifact of this.store.getArtifactRows(runId)) {
          if (artifact.state === "declared") {
            this.store.updateArtifact(runId, artifact.id, {
              state: "missing",
              error: "required artifact was not produced",
              updated_at: now,
            });
            this.store.emit({
              runId,
              type: "artifact.missing",
              data: { artifactId: artifact.id },
            });
          }
        }
        this.store.updateRun(runId, {
          status: "failed",
          error: failure,
          updated_at: now,
        });
        this.store.emit({
          runId,
          type: "run.failed",
          data: { reason: "artifact_invalid", error: failure },
        });
      });
      return;
    }

    if (run.sealed === 1) {
      if (run.status !== "completed") {
        this.store.tx(() => {
          this.store.updateRun(runId, {
            status: "completed",
            error: null,
            updated_at: now,
          });
          this.store.emit({ runId, type: "run.completed" });
        });
      }
      return;
    }

    if (run.status !== "idle") {
      this.store.tx(() => {
        this.store.updateRun(runId, {
          status: "idle",
          error: null,
          updated_at: now,
        });
        this.store.emit({ runId, type: "run.idle" });
      });
    }
  }

  private handleSchedulerError(runId: string, error: unknown): void {
    if (this.closed) return;
    const failure = asAgentFlowError(error);
    try {
      const run = this.store.getRunRow(runId);
      if (run === undefined || TERMINAL_RUN.has(run.status)) return;
      const now = Date.now();
      this.store.tx(() => {
        this.store.updateRun(runId, {
          status: "paused",
          error: `scheduler error: ${failure.message}`,
          updated_at: now,
        });
        this.store.emit({
          runId,
          type: "run.paused",
          data: { reason: "scheduler_error", error: failure.message },
        });
      });
    } catch {
      // The store may already be closed.
    }
  }

  // ---------------------------------------------------------------- agents

  private async executeAgent(runId: string, agentId: string): Promise<void> {
    const key = `${runId}/${agentId}`;
    if (this.executingAgents.has(key)) return;
    this.executingAgents.add(key);
    try {
      await this.executeAgentInner(runId, agentId);
    } finally {
      this.executingAgents.delete(key);
      if (!this.closed) {
        void this.drainQueuedMessages(runId).catch(() => {});
        this.scheduleRun(runId);
      }
    }
  }

  private async executeAgentInner(
    runId: string,
    agentId: string,
  ): Promise<void> {
    let agent = this.store.getAgentRow(runId, agentId);
    if (agent === undefined || agent.status !== "pending") return;
    const adapter = this.adapters.get(agent.adapter);
    if (adapter === undefined) {
      this.markAgent(agent, "interrupted", {
        reason: `adapter ${agent.adapter} is not registered`,
        error: `adapter ${agent.adapter} is not registered`,
      });
      return;
    }
    const profile = fromJson<Profile>(agent.profile_json, {
      id: agent.profile_id,
      adapter: agent.adapter,
      settings: {},
    });
    const spec = fromJson<AgentSpec>(agent.spec_json, {
      id: agent.id,
      prompt: "",
      cwd: ".",
    });
    const strategy = this.strategies.get(agent.strategy);
    if (strategy === undefined) {
      this.markAgent(agent, "interrupted", {
        reason: `strategy ${agent.strategy} is not registered`,
      });
      return;
    }

    const startedAt = Date.now();
    this.store.tx(() => {
      this.store.updateAgent(runId, agentId, {
        status: "running",
        error: null,
        started_at: startedAt,
      });
      this.store.emit({
        runId,
        waveId: agent.wave_id,
        agentId,
        type: "agent.started",
      });
    });

    let sessionId = agent.session_id;
    if (sessionId === null) {
      const sessionConfig = this.modules.sessionConfiguration();
      try {
        // Only pass the third argument when a module is configured; providers
        // keep their previous request body/behavior otherwise.
        sessionId =
          sessionConfig === undefined
            ? await adapter.open(spec, profile)
            : await adapter.open(spec, profile, sessionConfig);
      } catch (error) {
        if (this.closed) return;
        this.markAgent(agent, "interrupted", {
          reason: `provider did not open a session: ${asAgentFlowError(error).message}`,
        });
        return;
      }
      if (this.closed) return;
      this.store.tx(() => {
        this.store.updateAgent(runId, agentId, { session_id: sessionId });
        this.store.emit({
          runId,
          waveId: agent.wave_id,
          agentId,
          type: "session.opened",
          data: { sessionId },
        });
      });
    }

    let prompt = agent.next_prompt ?? spec.prompt;
    if (agent.next_prompt !== null) {
      this.store.updateAgent(runId, agentId, { next_prompt: null });
    }
    let rateLimitAttempts = 0;

    while (!this.closed) {
      if (this.isAgentStopped(runId, agentId)) return;
      const currentAgent = this.store.getAgentRow(runId, agentId);
      if (currentAgent === undefined) return;
      const currentRun = this.store.getRunRow(runId);
      if (currentRun === undefined) return;

      const group = this.quota.ensure(profile);
      const runAbort = this.getRunAbort(runId);
      const acquired = await this.quota.acquire(
        group,
        () => this.isAgentStopped(runId, agentId),
        runAbort.signal,
      );
      if (!acquired.ok) {
        if (acquired.reason === "exhausted") {
          this.markAgent(currentAgent, "paused", {
            reason: "shared quota is exhausted",
            error: "quota exhausted",
          });
        } else if (acquired.reason === "missing") {
          this.markAgent(currentAgent, "interrupted", {
            reason: "quota group is missing",
          });
        }
        return;
      }

      const turnId = newId("turn");
      const turnNumber = currentAgent.turns + 1;
      const session =
        this.store.getAgentRow(runId, agentId)?.session_id ?? sessionId;
      if (session === null) {
        this.store.releaseQuota(group);
        this.markAgent(currentAgent, "interrupted", {
          reason: "agent has no provider session",
        });
        return;
      }

      try {
        this.store.tx(() => {
          this.store.insertTurn({
            id: turnId,
            runId,
            waveId: currentAgent.wave_id,
            agentId,
            number: turnNumber,
            prompt,
            sessionId: session,
            createdAt: Date.now(),
          });
          this.store.updateAgent(runId, agentId, {
            turns: turnNumber,
            status: "running",
            next_prompt: null,
          });
          this.store.updateTurn(turnId, {
            state: "running",
            started_at: Date.now(),
          });
          this.store.emit({
            runId,
            waveId: currentAgent.wave_id,
            agentId,
            type: "turn.admitted",
            data: { turnId, number: turnNumber },
          });
          this.store.emit({
            runId,
            waveId: currentAgent.wave_id,
            agentId,
            type: "turn.started",
            data: { turnId, number: turnNumber },
          });
        });
      } catch (error) {
        this.store.releaseQuota(group);
        throw error;
      }

      const controller = new AbortController();
      this.turnHandles.set(turnId, { runId, controller });
      let interimRateLimit: QuotaRateLimitResult | undefined;
      let interimRateLimitInfo: RateLimitInfo | undefined;
      const request: TurnRequest = {
        sessionId: session,
        turnId,
        agent: spec,
        profile,
        prompt,
        signal: controller.signal,
        onReceipt: (receipt) => {
          if (this.closed) return;
          try {
            const turn = this.store.getTurnRow(turnId);
            if (turn === undefined) return;
            if (turn.state !== "admitted" && turn.state !== "running") return;
            if (turn.receipt === receipt) return;
            this.store.tx(() => {
              this.store.updateTurn(turnId, { receipt });
              this.store.emit({
                runId,
                waveId: currentAgent.wave_id,
                agentId,
                type: "turn.receipt",
                data: { turnId, receipt },
              });
            });
          } catch {
            // Receipt persistence is best effort inside the adapter callback;
            // the durable admission row still prevents an automatic resubmit.
          }
        },
        onEvent: (event) => {
          if (this.closed) return;
          const activeTurn = this.store.getTurnRow(turnId);
          if (
            activeTurn === undefined ||
            (activeTurn.state !== "admitted" && activeTurn.state !== "running")
          ) {
            return;
          }
          if (event.type === "provider.rate_limit") {
            const info = providerRateLimitInfo(event.data);
            if (info !== undefined) {
              try {
                const policy = this.quota.recordRateLimit(group, info);
                if (policy !== undefined) {
                  interimRateLimit = policy;
                  interimRateLimitInfo = info;
                  this.store.emit({
                    runId,
                    waveId: currentAgent.wave_id,
                    agentId,
                    type: policy.terminal
                      ? "quota.exhausted"
                      : "quota.rate_limited",
                    data: {
                      source: "provider_event",
                      turnId,
                      group: policy.group.name,
                      reason: info.reason,
                      ...(info.retryAfterMs === undefined
                        ? {}
                        : { retryAfterMs: info.retryAfterMs }),
                      cap: policy.group.cap,
                      cooldownUntil: policy.group.cooldownUntil,
                      terminal: policy.terminal,
                    },
                  });
                }
              } catch {
                // A quota signal must never disturb the active turn.
              }
            }
          }
          try {
            this.store.tx(() => {
              this.store.emit({
                runId,
                waveId: currentAgent.wave_id,
                agentId,
                type: "provider.event",
                data: {
                  turnId,
                  providerType: event.type,
                  data: event.data,
                },
              });
            });
          } catch {
            // Ignore unserializable provider diagnostics.
          }
        },
      };

      let result: TurnResult;
      try {
        result = await adapter.turn(request);
      } catch (error) {
        this.turnHandles.delete(turnId);
        if (this.closed) return;
        const turn = this.store.getTurnRow(turnId);
        if (turn?.state === "cancelled") return;
        this.store.releaseQuota(group);
        const failure = asAgentFlowError(error);
        const now = Date.now();
        this.store.tx(() => {
          this.store.updateTurn(turnId, {
            state: "interrupted",
            error: failure.message,
            finished_at: now,
          });
          this.store.emit({
            runId,
            waveId: currentAgent.wave_id,
            agentId,
            type: "turn.interrupted",
            data: { turnId, error: failure.message },
          });
          this.store.updateAgent(runId, agentId, {
            status: "interrupted",
            error: failure.message,
            result_json: toJson({
              status: "interrupted",
              error: failure.message,
              reason: "provider_call_uncertain",
            } satisfies AgentResultSnapshot),
            finished_at: now,
          });
          this.store.emit({
            runId,
            waveId: currentAgent.wave_id,
            agentId,
            type: "agent.interrupted",
            data: { reason: "provider_call_uncertain", error: failure.message },
          });
        });
        return;
      } finally {
        this.turnHandles.delete(turnId);
      }

      if (this.closed) return;
      const turnRow = this.store.getTurnRow(turnId);
      if (turnRow === undefined || turnRow.state === "cancelled") return;
      this.store.releaseQuota(group);
      this.persistTurnResult(
        runId,
        currentAgent.wave_id,
        agentId,
        turnId,
        result,
      );

      if (result.status === "succeeded") {
        const groupSnapshot = this.quota.recordSuccess(group);
        if (groupSnapshot !== undefined) {
          this.store.emit({
            runId,
            type: "quota.turn_succeeded",
            data: {
              group: groupSnapshot.name,
              cap: groupSnapshot.cap,
              successStreak: groupSnapshot.successStreak,
            },
          });
        }

        // Module replies are intercepted on successful turns before strategy
        // decisions and artifact staging. With no module configured this is a
        // single boolean check and the reply stays ordinary assistant text.
        if (this.modules.enabled) {
          const moduleOutcome = await this.handleModuleToolReply({
            runId,
            agentId,
            turnId,
            turnNumber,
            spec,
            resultText: result.text,
            signal: runAbort.signal,
          });
          if (this.closed || this.isAgentStopped(runId, agentId)) return;
          if (moduleOutcome !== undefined) {
            if (moduleOutcome === "paused") return;
            prompt = moduleOutcome;
            rateLimitAttempts = 0;
            continue;
          }
        }

        this.stageArtifacts(runId, currentAgent, result.artifacts);
        if (this.isAgentStopped(runId, agentId)) return;

        let decision: TurnDecision | undefined;
        if (strategy.decide !== undefined) {
          try {
            decision = await strategy.decide({
              agent: spec,
              result,
              turns: turnNumber,
              elapsedMs: Date.now() - startedAt,
              verify: (name, evidence) => this.verify(name, evidence),
            });
          } catch (error) {
            if (this.isAgentStopped(runId, agentId)) return;
            const failure = asAgentFlowError(error);
            this.markAgent(currentAgent, "failed", {
              reason: `strategy decision failed: ${failure.message}`,
              error: failure.message,
              result: { status: "failed", error: failure.message },
            });
            return;
          }
        }
        if (this.isAgentStopped(runId, agentId)) return;

        if (decision === undefined || decision.status === "complete") {
          const staged = this.stageArtifacts(
            runId,
            currentAgent,
            decision?.artifacts,
          );
          this.markAgent(currentAgent, "succeeded", {
            reason: decision?.reason,
            result: {
              status: "succeeded",
              ...(result.text === undefined ? {} : { text: result.text }),
              ...(decision?.reason === undefined
                ? {}
                : { reason: decision.reason }),
              ...(Object.keys(staged).length === 0
                ? {}
                : { artifacts: staged }),
            },
          });
          return;
        }
        if (decision.status === "continue") {
          if (typeof decision.prompt !== "string" || decision.prompt === "") {
            this.markAgent(currentAgent, "paused", {
              reason: "strategy requested continue without a prompt",
            });
            return;
          }
          this.stageArtifacts(runId, currentAgent, decision.artifacts);
          this.store.updateAgent(runId, agentId, {
            next_prompt: decision.prompt,
          });
          prompt = decision.prompt;
          rateLimitAttempts = 0;
          continue;
        }
        if (decision.status === "paused") {
          this.stageArtifacts(runId, currentAgent, decision.artifacts);
          this.markAgent(currentAgent, "paused", {
            reason: decision.reason ?? "strategy paused the agent",
            result: {
              status: result.status,
              ...(result.text === undefined ? {} : { text: result.text }),
              ...(decision.reason === undefined
                ? {}
                : { reason: decision.reason }),
            },
          });
          return;
        }
        this.stageArtifacts(runId, currentAgent, decision.artifacts);
        this.markAgent(currentAgent, "failed", {
          reason: decision.reason ?? "strategy failed the agent",
          result: {
            status: "failed",
            error: decision.reason ?? "strategy failed the agent",
          },
        });
        return;
      }

      if (result.status === "rate_limited") {
        const info = result.rateLimit ??
          interimRateLimitInfo ?? {
            reason: "unknown" as const,
            safeToRetry: false,
          };
        // An interim provider event already applied this turn's quota signal.
        // Do not apply the same rejection twice when the final result repeats it.
        const sameSignal =
          interimRateLimit !== undefined &&
          (result.rateLimit === undefined ||
            result.rateLimit.reason === interimRateLimitInfo?.reason);
        const policy = sameSignal
          ? interimRateLimit
          : this.quota.recordRateLimit(group, info);
        if (policy !== undefined && !sameSignal) {
          this.store.emit({
            runId,
            type: policy.terminal ? "quota.exhausted" : "quota.rate_limited",
            data: {
              group: policy.group.name,
              reason: info.reason,
              safeToRetry: info.safeToRetry,
              cap: policy.group.cap,
              cooldownUntil: policy.group.cooldownUntil,
              terminal: policy.terminal,
            },
          });
        }
        rateLimitAttempts += 1;
        if (
          policy === undefined ||
          policy.terminal ||
          !info.safeToRetry ||
          rateLimitAttempts > this.quota.maxRateLimitRetries
        ) {
          this.markAgent(currentAgent, "paused", {
            reason: policy?.terminal
              ? "shared quota is exhausted"
              : "rate limit could not be retried safely",
            error: result.error ?? `rate limited: ${info.reason}`,
            result: {
              status: "rate_limited",
              ...(result.error === undefined ? {} : { error: result.error }),
            },
          });
          return;
        }
        // The next acquire call waits for the group cooldown. The rejection was
        // definite, so bounded re-admission is safe.
        continue;
      }

      if (result.status === "failed") {
        this.markAgent(currentAgent, "failed", {
          reason: result.error ?? "native turn failed",
          error: result.error,
          result: {
            status: "failed",
            ...(result.error === undefined ? {} : { error: result.error }),
          },
        });
        return;
      }

      this.markAgent(currentAgent, "interrupted", {
        reason: result.error ?? "native turn was interrupted",
        error: result.error,
        result: {
          status: "interrupted",
          ...(result.error === undefined ? {} : { error: result.error }),
        },
      });
      return;
    }
  }

  private async handleModuleToolReply(input: {
    runId: string;
    agentId: string;
    turnId: string;
    turnNumber: number;
    spec: AgentSpec;
    resultText: string | undefined;
    signal: AbortSignal;
  }): Promise<string | "paused" | undefined> {
    const reply = parseModuleToolReply(input.resultText);
    if (reply === undefined) return undefined;

    if (reply.kind === "invalid") {
      // A mixed JSON/artifact reply or malformed envelope must be visible, not
      // silently treated as a successful ordinary answer.
      if (this.closed || this.isAgentStopped(input.runId, input.agentId)) {
        return "paused";
      }
      this.store.emit({
        runId: input.runId,
        agentId: input.agentId,
        type: "module.tool_rejected",
        data: {
          reason: "invalid_protocol",
          detail: reply.reason.slice(0, 200),
          turnId: input.turnId,
          turn: input.turnNumber,
        },
      });
      const agent = this.store.getAgentRow(input.runId, input.agentId);
      if (agent !== undefined) {
        this.markAgent(agent, "paused", {
          reason: `invalid AgentFlow module action reply: ${reply.reason}`,
          error: "invalid module action reply",
        });
      }
      return "paused";
    }

    const priorCalls = this.store.countAgentEvents(
      input.runId,
      input.agentId,
      "module.tool_call",
    );
    if (
      this.moduleCallLimit !== undefined &&
      priorCalls >= this.moduleCallLimit
    ) {
      const agent = this.store.getAgentRow(input.runId, input.agentId);
      if (agent !== undefined) {
        this.markAgent(agent, "paused", {
          reason: `module call limit (${this.moduleCallLimit}) reached`,
          error: "module call limit reached",
        });
      }
      return "paused";
    }

    // Re-check cancellation immediately before handing control to a module.
    if (
      this.closed ||
      this.isAgentStopped(input.runId, input.agentId) ||
      input.signal.aborted
    ) {
      return "paused";
    }

    const call = priorCalls + 1;
    const operation = this.modules.operation(reply.call.name);
    this.store.emit({
      runId: input.runId,
      agentId: input.agentId,
      type: "module.tool_call",
      data: {
        name: reply.call.name,
        turnId: input.turnId,
        turn: input.turnNumber,
        call,
        known: operation !== undefined,
      },
    });

    if (operation === undefined) {
      // Unknown (or non-enabled write) operation: no execution and no hidden
      // success. Return a bounded error in the same session; an explicit
      // moduleCallLimit (when configured) prevents an unbounded loop.
      const rejected = {
        name: reply.call.name.slice(0, 128),
        ok: false,
        json: JSON.stringify({
          error: "unknown or disabled module operation",
        }),
        call,
        turnId: input.turnId,
      };
      this.store.emit({
        runId: input.runId,
        agentId: input.agentId,
        type: "module.tool_result",
        data: {
          name: rejected.name,
          turnId: input.turnId,
          turn: input.turnNumber,
          call,
          ok: false,
          settlement: "unknown_operation",
        },
      });
      return moduleResultPrompt(rejected, this.moduleCallLimit);
    }

    const result = await this.modules.invoke(operation, reply.call.arguments, {
      runId: input.runId,
      agentId: input.agentId,
      turnId: input.turnId,
      turn: input.turnNumber,
      call,
      cwd: input.spec.cwd,
      signal: input.signal,
    });

    if (
      this.closed ||
      this.isAgentStopped(input.runId, input.agentId) ||
      input.signal.aborted
    ) {
      return "paused";
    }

    this.store.emit({
      runId: input.runId,
      agentId: input.agentId,
      type: "module.tool_result",
      data: {
        name: result.name,
        turnId: input.turnId,
        turn: input.turnNumber,
        call: result.call,
        ok: result.ok,
      },
    });

    return moduleResultPrompt(result, this.moduleCallLimit);
  }

  private persistTurnResult(
    runId: string,
    waveId: string,
    agentId: string,
    turnId: string,
    result: TurnResult,
  ): void {
    const now = Date.now();
    this.store.tx(() => {
      this.store.updateTurn(turnId, {
        state: result.status,
        result_json: toJson(result),
        error: result.error ?? null,
        finished_at: now,
      });
      this.store.emit({
        runId,
        waveId,
        agentId,
        type: `turn.${result.status}`,
        data: {
          turnId,
          ...(result.error === undefined ? {} : { error: result.error }),
          ...(result.rateLimit === undefined
            ? {}
            : { rateLimit: result.rateLimit }),
        },
      });
    });
  }

  private stageArtifacts(
    runId: string,
    agent: { id: string; wave_id: string; spec_json: string },
    artifacts: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    if (artifacts === undefined) return {};
    const spec = fromJson<AgentSpec>(agent.spec_json, {
      id: agent.id,
      prompt: "",
      cwd: ".",
    });
    const declarations = new Map(
      this.store.getArtifactRows(runId).map((row) => [
        row.id,
        fromJson<ArtifactDeclaration>(row.declaration_json, {
          id: row.id,
          type: "text",
        }),
      ]),
    );
    const merged: Record<string, unknown> = {};
    for (const [artifactId, raw] of Object.entries(artifacts)) {
      const declaration = declarations.get(artifactId);
      if (declaration === undefined) {
        this.store.emit({
          runId,
          waveId: agent.wave_id,
          agentId: agent.id,
          type: "artifact.undeclared",
          data: { artifactId },
        });
        continue;
      }
      if (raw === undefined) continue;
      const prepared = prepareArtifact(declaration, raw, spec.cwd);
      this.store.tx(() => {
        this.store.updateArtifact(runId, artifactId, {
          state: prepared.state,
          value_json:
            prepared.value === undefined
              ? null
              : stagedValueJson(prepared.value),
          path: prepared.path ?? null,
          error: prepared.error ?? null,
          agent_id: agent.id,
          wave_id: agent.wave_id,
          updated_at: Date.now(),
        });
        this.store.emit({
          runId,
          waveId: agent.wave_id,
          agentId: agent.id,
          type:
            prepared.state === "staged"
              ? "artifact.staged"
              : "artifact.invalid",
          data: {
            artifactId,
            ...(prepared.error === undefined ? {} : { error: prepared.error }),
          },
        });
      });
      if (prepared.state === "staged") merged[artifactId] = prepared.value;
    }
    return merged;
  }

  private markAgent(
    agent: { id: string; run_id: string; wave_id: string },
    status: "succeeded" | "failed" | "paused" | "interrupted",
    options: {
      reason?: string;
      error?: string;
      result?: AgentResultSnapshot;
    } = {},
  ): void {
    const now = Date.now();
    this.store.tx(() => {
      this.store.updateAgent(agent.run_id, agent.id, {
        status,
        error: options.error ?? null,
        ...(options.result === undefined
          ? {}
          : { result_json: toJson(options.result) }),
        finished_at: now,
      });
      this.store.emit({
        runId: agent.run_id,
        waveId: agent.wave_id,
        agentId: agent.id,
        type: `agent.${status}`,
        data: {
          ...(options.reason === undefined ? {} : { reason: options.reason }),
          ...(options.error === undefined ? {} : { error: options.error }),
        },
      });
    });
  }

  private verify(name: string, evidence: unknown): Promise<boolean> {
    const verifier = this.verifiers[name];
    if (verifier === undefined) return Promise.resolve(false);
    return Promise.resolve()
      .then(() => verifier(evidence))
      .then((result) => result === true)
      .catch(() => false);
  }

  // -------------------------------------------------------------- messages

  private async deliverMessage(
    messageId: string,
  ): Promise<MessageSnapshot | undefined> {
    const message = this.store.getMessageRow(messageId);
    if (message === undefined) return undefined;
    const agent = this.store.getAgentRow(message.run_id, message.agent_id);
    if (agent === undefined) {
      this.messageState(messageId, "failed", "agent no longer exists");
      return this.store.messageSnapshot(messageId);
    }
    if (agent.session_id === null) {
      this.messageState(messageId, "failed", "agent has no provider session");
      return this.store.messageSnapshot(messageId);
    }
    const adapter = this.adapters.get(agent.adapter);
    if (adapter === undefined) {
      this.messageState(
        messageId,
        "failed",
        `adapter ${agent.adapter} missing`,
      );
      return this.store.messageSnapshot(messageId);
    }
    const profile = fromJson<Profile>(agent.profile_json, {
      id: agent.profile_id,
      adapter: agent.adapter,
      settings: {},
    });
    const spec = fromJson<AgentSpec>(agent.spec_json, {
      id: agent.id,
      prompt: "",
      cwd: ".",
    });

    try {
      const response = await adapter.send({
        sessionId: agent.session_id,
        agent: spec,
        profile,
        prompt: message.prompt,
        delivery: message.delivery,
        messageId,
      });
      this.store.tx(() => {
        this.store.updateMessage(messageId, {
          state: "delivered",
          receipt: response.receipt ?? null,
          error: null,
          updated_at: Date.now(),
        });
        this.store.emit({
          runId: message.run_id,
          agentId: message.agent_id,
          type: "message.delivered",
          data: {
            messageId,
            ...(response.receipt === undefined
              ? {}
              : { receipt: response.receipt }),
          },
        });
      });
    } catch (error) {
      const failure = asAgentFlowError(error);
      const capability =
        failure.code === "capability" ||
        (typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "capability");
      const run = this.store.getRunRow(message.run_id);
      const state: MessageState =
        run?.status === "cancelled"
          ? "cancelled"
          : capability
            ? "failed"
            : "interrupted";
      this.messageState(messageId, state, failure.message);
    }
    return this.store.messageSnapshot(messageId);
  }

  private messageState(
    messageId: string,
    state: MessageState,
    error?: string,
  ): void {
    const message = this.store.getMessageRow(messageId);
    if (message === undefined) return;
    this.store.tx(() => {
      this.store.updateMessage(messageId, {
        state,
        error: error ?? null,
        updated_at: Date.now(),
      });
      this.store.emit({
        runId: message.run_id,
        agentId: message.agent_id,
        type: `message.${state}`,
        data: { messageId, ...(error === undefined ? {} : { error }) },
      });
    });
  }

  private async drainQueuedMessages(runId: string): Promise<void> {
    if (this.closed) return;
    if (this.drainingMessages.has(runId)) return;
    this.drainingMessages.add(runId);
    let delivered = false;
    try {
      while (!this.closed) {
        const run = this.store.getRunRow(runId);
        if (run === undefined) return;
        if (run.status === "paused" || run.status === "cancelled") return;
        const queued = this.store.listQueuedMessageRows(runId);
        if (queued.length === 0) break;
        let progressed = false;
        for (const message of queued) {
          const agent = this.store.getAgentRow(runId, message.agent_id);
          if (agent === undefined) {
            this.messageState(message.id, "failed", "agent no longer exists");
            progressed = true;
            continue;
          }
          if (agent.status === "running") continue;
          if (agent.session_id === null) {
            this.messageState(
              message.id,
              "failed",
              "agent has no provider session",
            );
            progressed = true;
            continue;
          }
          this.store.tx(() => {
            this.store.updateMessage(message.id, {
              state: "delivering",
              updated_at: Date.now(),
            });
            this.store.emit({
              runId,
              agentId: message.agent_id,
              type: "message.delivering",
              data: { messageId: message.id },
            });
          });
          const snapshot = await this.deliverMessage(message.id);
          progressed = true;
          if (snapshot !== undefined && snapshot.state === "delivered") {
            delivered = true;
          } else {
            return;
          }
        }
        if (!progressed) break;
      }
    } finally {
      this.drainingMessages.delete(runId);
    }
    if (delivered && !this.closed) this.scheduleRun(runId);
  }

  // ---------------------------------------------------------------- helpers

  private resolveAgent(
    spec: AgentSpec,
    runProfile: Profile,
    runStrategy: Strategy,
  ): ResolvedAgent {
    const profile =
      spec.profile === undefined ? runProfile : this.profiles.get(spec.profile);
    if (profile === undefined) {
      throw new AgentFlowError(
        "validation",
        `profile ${spec.profile} is not configured`,
      );
    }
    if (profile.adapter !== runProfile.adapter) {
      throw new AgentFlowError(
        "adapter_mismatch",
        `agent ${spec.id} uses adapter ${profile.adapter}; run ${runProfile.id} uses ${runProfile.adapter}. Different adapters require a separate run.`,
        {
          agentId: spec.id,
          profile: profile.id,
          adapter: profile.adapter,
          runAdapter: runProfile.adapter,
        },
      );
    }
    const strategyId = spec.strategy ?? runStrategy.id;
    const strategy = this.strategies.get(strategyId);
    if (strategy === undefined) {
      throw new AgentFlowError(
        "validation",
        `strategy ${strategyId} for agent ${spec.id} is not registered`,
      );
    }
    this.quota.ensure(profile);
    return {
      spec,
      profile,
      profileId: profile.id,
      adapter: profile.adapter,
      strategy,
    };
  }

  private profileFor(name?: string): Profile {
    const id = name ?? this.defaultProfile;
    if (id === undefined) {
      throw new AgentFlowError(
        "validation",
        "no profile selected; pass request.profile, plan.profile, or defaultProfile",
      );
    }
    const profile = this.profiles.get(id);
    if (profile === undefined) {
      throw new AgentFlowError("validation", `profile ${id} is not configured`);
    }
    return profile;
  }

  private requireRun(id: string): NonNullable<ReturnType<Store["getRunRow"]>> {
    const run = this.store.getRunRow(id);
    if (run === undefined) {
      throw new AgentFlowError("not_found", `run ${id} does not exist`);
    }
    return run;
  }

  private snapshot(id: string): RunSnapshot {
    const snapshot = this.store.getRunSnapshot(id);
    if (snapshot === undefined) {
      throw new AgentFlowError("not_found", `run ${id} does not exist`);
    }
    return snapshot;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new AgentFlowError("closed", "engine is closed");
    }
  }

  private isAgentStopped(runId: string, agentId: string): boolean {
    if (this.closed) return true;
    const run = this.store.getRunRow(runId);
    if (run === undefined) return true;
    if (run.status === "cancelled" || run.status === "failed") return true;
    if (run.status === "completed" || run.status === "paused") return true;
    const agent = this.store.getAgentRow(runId, agentId);
    if (agent === undefined) return true;
    return agent.status === "cancelled";
  }

  private getRunAbort(runId: string): AbortController {
    let controller = this.runAborts.get(runId);
    if (controller === undefined) {
      controller = new AbortController();
      this.runAborts.set(runId, controller);
    }
    return controller;
  }

  private abortRun(runId: string): void {
    const runAbort = this.runAborts.get(runId);
    if (runAbort !== undefined) runAbort.abort();
    for (const [turnId, handle] of this.turnHandles) {
      if (handle.runId === runId) handle.controller.abort();
    }
  }

  // -------------------------------------------------------------- recovery

  private async recover(): Promise<void> {
    const now = Date.now();
    const delivering = this.store.listDeliveringMessageRows();
    this.store.tx(() => {
      this.store.resetQuotaActive();
      for (const message of delivering) {
        this.store.updateMessage(message.id, {
          state: "interrupted",
          error: "daemon restarted while the message was in flight",
          updated_at: now,
        });
        this.store.emit({
          runId: message.run_id,
          agentId: message.agent_id,
          type: "message.interrupted",
          data: { messageId: message.id, reason: "restart_unknown_outcome" },
        });
      }
    });

    const inflight = this.store.listInflightTurnRows();
    for (const turn of inflight) {
      const agent = this.store.getAgentRow(turn.run_id, turn.agent_id);
      if (agent === undefined) continue;
      const adapter = this.adapters.get(agent.adapter);
      const spec = fromJson<AgentSpec>(agent.spec_json, {
        id: agent.id,
        prompt: "",
        cwd: ".",
      });
      const profile = fromJson<Profile>(agent.profile_json, {
        id: agent.profile_id,
        adapter: agent.adapter,
        settings: {},
      });
      let reconciled: TurnResult | undefined;
      if (adapter?.reconcile !== undefined && turn.session_id !== null) {
        try {
          reconciled = await adapter.reconcile({
            sessionId: turn.session_id,
            turnId: turn.id,
            agent: spec,
            profile,
            prompt: turn.prompt,
            ...(turn.receipt === null ? {} : { receipt: turn.receipt }),
          });
        } catch {
          reconciled = undefined;
        }
      }
      if (reconciled === undefined) {
        this.interruptRecoveredTurn(
          turn,
          "provider outcome is unknown after restart",
        );
      } else {
        this.applyReconciledTurn(turn, reconciled);
      }
    }

    for (const agent of this.store.listRunningAgentRows()) {
      const inflightForAgent = this.store
        .listInflightTurnRows(agent.run_id)
        .some((turn) => turn.agent_id === agent.id);
      if (inflightForAgent) continue;
      const turns = this.store.getTurnRows(agent.run_id, agent.id);
      const last = turns[turns.length - 1];
      if (last === undefined) {
        this.store.tx(() => {
          this.store.updateAgent(agent.run_id, agent.id, {
            status: "pending",
            error: null,
            started_at: null,
          });
          this.store.emit({
            runId: agent.run_id,
            waveId: agent.wave_id,
            agentId: agent.id,
            type: "agent.recovered",
            data: { action: "requeued" },
          });
        });
        continue;
      }
      if (last.state === "rate_limited") {
        this.store.tx(() => {
          this.store.updateAgent(agent.run_id, agent.id, {
            status: "pending",
            error: null,
            started_at: null,
          });
          this.store.emit({
            runId: agent.run_id,
            waveId: agent.wave_id,
            agentId: agent.id,
            type: "agent.recovered",
            data: { action: "retry_definite_rejection" },
          });
        });
        continue;
      }
      if (last.state === "succeeded") {
        // The native turn succeeded but the strategy decision was not made
        // durable before the restart. Do not submit another native turn.
        this.pauseRecoveredAgent(
          agent.run_id,
          agent.id,
          agent.wave_id,
          "turn succeeded but its strategy decision was interrupted",
        );
        continue;
      }
      if (last.state === "failed") {
        this.store.tx(() => {
          this.store.updateAgent(agent.run_id, agent.id, {
            status: "failed",
            error: last.error,
            finished_at: now,
          });
          this.store.emit({
            runId: agent.run_id,
            waveId: agent.wave_id,
            agentId: agent.id,
            type: "agent.failed",
            data: { reason: "recovered_failed_turn" },
          });
        });
        continue;
      }
      this.pauseRecoveredAgent(
        agent.run_id,
        agent.id,
        agent.wave_id,
        last.error ?? "agent was running without a durable turn",
      );
    }

    const open = this.store.listOpenRunRows();
    for (const run of open) {
      try {
        this.store.tx(() => {
          this.store.emit({
            runId: run.id,
            type: "run.recovered",
            data: { status: run.status },
          });
        });
      } catch {
        // Recovery events are diagnostic only.
      }
      if (run.status === "idle" || run.status === "running") {
        this.scheduleRun(run.id);
      }
    }

    this.recoveryDone = true;
    // A started scheduler refuses to run before recovery marks itself done.
    for (const run of this.store.listOpenRunRows()) {
      if (run.status === "idle" || run.status === "running") {
        this.scheduleRun(run.id);
      }
    }
  }

  private interruptRecoveredTurn(
    turn: NonNullable<ReturnType<Store["getTurnRow"]>>,
    reason: string,
  ): void {
    const now = Date.now();
    this.store.tx(() => {
      this.store.updateTurn(turn.id, {
        state: "interrupted",
        error: reason,
        finished_at: now,
      });
      this.store.emit({
        runId: turn.run_id,
        waveId: turn.wave_id,
        agentId: turn.agent_id,
        type: "turn.interrupted",
        data: { turnId: turn.id, reason: "restart_unknown_outcome" },
      });
      this.store.updateAgent(turn.run_id, turn.agent_id, {
        status: "interrupted",
        error: reason,
        finished_at: now,
      });
      this.store.updateWave(turn.run_id, turn.wave_id, {
        status: "paused",
        finished_at: now,
      });
      this.store.updateRun(turn.run_id, {
        status: "paused",
        error: reason,
        updated_at: now,
      });
      this.store.emit({
        runId: turn.run_id,
        waveId: turn.wave_id,
        agentId: turn.agent_id,
        type: "agent.interrupted",
        data: { reason: "restart_unknown_outcome" },
      });
      this.store.emit({
        runId: turn.run_id,
        type: "run.paused",
        data: { reason: "restart_unknown_outcome" },
      });
    });
  }

  private applyReconciledTurn(
    turn: NonNullable<ReturnType<Store["getTurnRow"]>>,
    result: TurnResult,
  ): void {
    const now = Date.now();
    const agent = this.store.getAgentRow(turn.run_id, turn.agent_id);
    if (agent === undefined) return;
    const strategy = this.strategies.get(agent.strategy);
    const moduleReply =
      result.status === "succeeded" &&
      this.modules.enabled &&
      parseModuleToolReply(result.text) !== undefined;
    const requiresDecision =
      result.status === "succeeded" &&
      (strategy?.decide !== undefined || moduleReply);
    const pauseReason = moduleReply
      ? "module action outcome is unresolved after restart; it was not replayed"
      : "turn succeeded but its strategy decision was interrupted";
    const staged =
      result.status === "succeeded" && !requiresDecision
        ? this.stageArtifacts(turn.run_id, agent, result.artifacts)
        : {};
    this.store.tx(() => {
      this.store.updateTurn(turn.id, {
        state: result.status,
        result_json: toJson(result),
        error: result.error ?? null,
        finished_at: now,
      });
      this.store.emit({
        runId: turn.run_id,
        waveId: turn.wave_id,
        agentId: turn.agent_id,
        type: `turn.${result.status}`,
        data: { turnId: turn.id, reconciled: true },
      });
      if (result.status === "succeeded" && !requiresDecision) {
        this.store.updateAgent(turn.run_id, turn.agent_id, {
          status: "succeeded",
          error: null,
          result_json: toJson({
            status: "succeeded",
            ...(result.text === undefined ? {} : { text: result.text }),
            ...(Object.keys(staged).length === 0 ? {} : { artifacts: staged }),
          } satisfies AgentResultSnapshot),
          finished_at: now,
        });
        this.store.emit({
          runId: turn.run_id,
          waveId: turn.wave_id,
          agentId: turn.agent_id,
          type: "agent.succeeded",
          data: { reconciled: true },
        });
      } else if (result.status === "failed") {
        this.store.updateAgent(turn.run_id, turn.agent_id, {
          status: "failed",
          error: result.error ?? "reconciled failed turn",
          finished_at: now,
        });
        this.store.emit({
          runId: turn.run_id,
          waveId: turn.wave_id,
          agentId: turn.agent_id,
          type: "agent.failed",
          data: { reconciled: true },
        });
      } else {
        const reason = requiresDecision
          ? pauseReason
          : (result.error ?? `reconciled ${result.status} turn`);
        this.store.updateAgent(turn.run_id, turn.agent_id, {
          status: "interrupted",
          error: reason,
          finished_at: now,
        });
        this.store.updateWave(turn.run_id, turn.wave_id, {
          status: "paused",
          finished_at: now,
        });
        this.store.updateRun(turn.run_id, {
          status: "paused",
          error: reason,
          updated_at: now,
        });
        this.store.emit({
          runId: turn.run_id,
          waveId: turn.wave_id,
          agentId: turn.agent_id,
          type: "agent.interrupted",
          data: { reason: "reconciled_needs_decision" },
        });
        this.store.emit({
          runId: turn.run_id,
          type: "run.paused",
          data: { reason: "reconciled_needs_decision" },
        });
      }
    });
  }

  private pauseRecoveredAgent(
    runId: string,
    agentId: string,
    waveId: string,
    reason: string,
  ): void {
    const now = Date.now();
    this.store.tx(() => {
      this.store.updateAgent(runId, agentId, {
        status: "interrupted",
        error: reason,
        finished_at: now,
      });
      this.store.updateWave(runId, waveId, {
        status: "paused",
        finished_at: now,
      });
      this.store.updateRun(runId, {
        status: "paused",
        error: reason,
        updated_at: now,
      });
      this.store.emit({
        runId,
        waveId,
        agentId,
        type: "agent.interrupted",
        data: { reason: "restart_decision_interrupted" },
      });
      this.store.emit({
        runId,
        type: "run.paused",
        data: { reason: "restart_decision_interrupted" },
      });
    });
  }
}

function validateRunId(id: unknown): string {
  if (typeof id !== "string" || id.trim() === "") {
    throw new AgentFlowError(
      "validation",
      "request.id must be a non-empty string",
    );
  }
  if (id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new AgentFlowError("validation", "request.id is not a valid id");
  }
  return id;
}

const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  "concurrency",
  "rate",
  "quota",
  "unknown",
]);

/**
 * Reads the normalized interim provider signal. Malformed or non-object data is
 * treated as an unknown 429 because the provider has still signalled pressure.
 */
function providerRateLimitInfo(data: unknown): RateLimitInfo | undefined {
  if (data === undefined) {
    return { reason: "unknown", safeToRetry: false };
  }
  if (!isPlainObject(data)) return undefined;
  const rawReason = data.reason;
  const reason =
    typeof rawReason === "string" && RATE_LIMIT_REASONS.has(rawReason)
      ? (rawReason as RateLimitInfo["reason"])
      : "unknown";
  const retryAfterMs =
    typeof data.retryAfterMs === "number" &&
    Number.isFinite(data.retryAfterMs) &&
    data.retryAfterMs >= 0
      ? data.retryAfterMs
      : undefined;
  return {
    reason,
    safeToRetry: false,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
