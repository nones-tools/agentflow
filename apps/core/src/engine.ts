import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  prepareArtifact,
  readArtifactOutput,
  requiredArtifactFailure,
  stagedValueJson,
} from "./artifacts";
import { AgentFlowError, asAgentFlowError } from "./errors";
import { configureSession } from "./session-configuration";
import { newId } from "./ids";
import { HistoryStore, readProviderHistory } from "./history";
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
import {
  Store,
  canonicalProjectId,
  planStepRowToResult,
  type QuotaRateLimitResult,
} from "./store";
import type { PlanStepRow } from "./store";
import type {
  AgentDefaults,
  AgentResultSnapshot,
  AgentSpec,
  AmendPreview,
  AmendRunRequest,
  AppendRequest,
  ArtifactDeclaration,
  ArtifactOutput,
  ContinueRunOptions,
  DrainSummary,
  Engine,
  EngineEvent,
  EngineOptions,
  EventOptions,
  LimitRunOptions,
  LimitsSnapshot,
  MessageSnapshot,
  MessageState,
  OperationReceipt,
  OperatorActionKind,
  PauseRunOptions,
  PlanDiffEntry,
  PlanHandler,
  PlanHandlerContext,
  PlanHandlerOutput,
  PlanHandlerStep,
  PlanPhaseDescriptor,
  PlanStepDescriptor,
  PlanStepRef,
  PlanStepResult,
  PlanStrategyEnvelope,
  Profile,
  ProviderAdapter,
  RateLimitInfo,
  RecoveryItem,
  ResumeOptions,
  RetryCandidate,
  RetryRunOptions,
  RunPlan,
  RunPlanMetadata,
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
  applyAgentDefaults,
  handlerKey,
  validateAdapters,
  validateAgentDefaults,
  validateAgentDefaultsMap,
  validateHandlers,
  validateProfiles,
  validateRunPlan,
  validateStrategies,
  type ValidatedPlan,
} from "./validation";

const TERMINAL_RUN: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/** Default drain grace when `drain()` is called without an argument. */
const DEFAULT_DRAIN_GRACE_MS = 5_000;
const DRAIN_OUTCOME_UNKNOWN =
  "drain exceeded its grace period; outcome unknown";
const DRAIN_PAUSED_RUN = "daemon drain timed out with in-flight work";

/** Default actor recorded on operator actions that do not name one. */
const OPERATOR_ACTOR = "operator";

/** Normalized operator options shared by every operator action. */
interface OperatorOptions {
  actor: string;
  reason?: string;
  actionId?: string;
}

/** Outcome of waiting for one run+quota turn slot before admission. */
interface WaitOutcome {
  ok: boolean;
  reason?: "stopped" | "cancelled" | "exhausted" | "missing";
}

const TERMINAL_WAVE: ReadonlySet<WaveStatus> = new Set([
  "completed",
  "failed",
  "blocked",
  "cancelled",
]);

/** Highest plan metadata version this build writes. */
const PLAN_METADATA_VERSION = 1;

/**
 * Domain-separated SHA-256 over JSON. Used for plan and step-semantics digests;
 * it is only compared, so the exact algorithm is not a wire contract.
 */
function digest(kind: string, value: unknown): string {
  return new Bun.CryptoHasher("sha256")
    .update(`${kind}\u0000${toJson(value)}`)
    .digest("hex");
}

function optionalString<T extends object>(
  value: T,
  key: string,
  fallback?: string,
): string | undefined {
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === "string" && raw !== "" ? raw : fallback;
}

/** SHA-256 hex of exact bytes; the only digest a script snapshot may report. */
const SCRIPT_DIGEST_SHAPE = /^[0-9a-f]{64}$/u;

/**
 * Validate optional script provenance. It is caller-supplied data about the
 * script that issued the start, so a malformed value is rejected instead of
 * being stored as if it were authoritative. Absent stays absent: embedded
 * clients and legacy scripts keep working unchanged.
 */
function resolveScriptProvenance(request: RunRequest): {
  scriptDigest?: string;
  invocationId?: string;
} {
  const raw = request as unknown as Record<string, unknown>;
  const scriptDigest = raw.scriptDigest;
  if (scriptDigest !== undefined) {
    if (
      typeof scriptDigest !== "string" ||
      !SCRIPT_DIGEST_SHAPE.test(scriptDigest)
    ) {
      throw new AgentFlowError(
        "validation",
        "request.scriptDigest must be a lowercase SHA-256 hex digest",
      );
    }
  }
  const invocationId = raw.invocationId;
  if (invocationId !== undefined) {
    if (
      typeof invocationId !== "string" ||
      invocationId.trim() === "" ||
      invocationId.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(invocationId)
    ) {
      throw new AgentFlowError(
        "validation",
        "request.invocationId must be a non-empty string of at most 256 characters without control characters",
      );
    }
  }
  return {
    ...(scriptDigest === undefined ? {} : { scriptDigest }),
    ...(invocationId === undefined ? {} : { invocationId }),
  };
}

/**
 * Adapter-neutral plan metadata persisted with every run. A strategy may embed
 * `plan.metadata` (phases, rounds, steps and its own envelope) once types.ts
 * carries it; otherwise the default wave barrier synthesizes one phase per wave
 * and one agent step per agent. Nothing here is interpreted by the scheduler.
 */
function derivePlanMetadata(
  plan: RunPlan,
  strategy: Strategy,
): RunPlanMetadata {
  const raw = plan as unknown as { metadata?: unknown };
  if (isPlainObject(raw.metadata)) {
    const meta = raw.metadata as Partial<RunPlanMetadata>;
    if (
      Array.isArray(meta.phases) &&
      Array.isArray(meta.steps) &&
      meta.phases.every(
        (phase) => isPlainObject(phase) && typeof phase.id === "string",
      ) &&
      meta.steps.every(
        (step) => isPlainObject(step) && typeof step.id === "string",
      )
    ) {
      return {
        version:
          typeof meta.version === "number"
            ? meta.version
            : PLAN_METADATA_VERSION,
        phases: meta.phases.map((phase, index) => ({
          id: phase.id,
          index: typeof phase.index === "number" ? phase.index : index,
          ...(typeof phase.name === "string" ? { name: phase.name } : {}),
          mode:
            phase.mode === "sequence" || phase.mode === "parallel"
              ? phase.mode
              : "wave",
          waveIds: Array.isArray(phase.waveIds)
            ? phase.waveIds.filter((id): id is string => typeof id === "string")
            : [],
        })),
        rounds: Array.isArray(meta.rounds)
          ? meta.rounds.filter(
              (round) =>
                isPlainObject(round) && typeof round.phaseId === "string",
            )
          : [],
        steps: meta.steps.map((step) => ({
          id: step.id,
          phaseId: step.phaseId,
          waveId: step.waveId,
          kind:
            step.kind === "script" || step.kind === "gate"
              ? step.kind
              : "agent",
          ...(step.profile === undefined ? {} : { profile: step.profile }),
          ...(step.model === undefined ? {} : { model: step.model }),
        })),
        ...(isPlainObject(meta.envelope) && typeof meta.envelope.id === "string"
          ? {
              envelope: {
                id: meta.envelope.id,
                version:
                  typeof meta.envelope.version === "number"
                    ? meta.envelope.version
                    : 1,
                ...(meta.envelope.payload === undefined
                  ? {}
                  : { payload: meta.envelope.payload }),
              } satisfies PlanStrategyEnvelope,
            }
          : {}),
      };
    }
  }

  const phases: PlanPhaseDescriptor[] = [];
  const steps: PlanStepDescriptor[] = [];
  for (const [index, wave] of plan.waves.entries()) {
    const phaseId = wave.id;
    phases.push({
      id: phaseId,
      index,
      name: wave.id,
      mode: "wave",
      waveIds: [wave.id],
    });
    for (const spec of wave.agents) {
      steps.push({
        id: spec.id,
        phaseId,
        waveId: wave.id,
        kind: "agent",
        ...(spec.profile === undefined ? {} : { profile: spec.profile }),
        ...(spec.model === undefined ? {} : { model: spec.model }),
      });
    }
  }
  return {
    version: PLAN_METADATA_VERSION,
    phases,
    rounds: [],
    steps,
    envelope: {
      id: strategy.id,
      version: 1,
      payload: { barrier: "wave" },
    },
  };
}

/**
 * Semantics of one step that must match before a retained result is reused.
 * It hashes the *effective* spec together with the same profile ID and that
 * profile's configured model, so changing a default or the profile model
 * invalidates a previously completed result.
 */
function stepSemantics(spec: AgentSpec, profile: Profile): string {
  return digest("step-semantics", {
    prompt: spec.prompt,
    cwd: spec.cwd,
    profile: profile.id,
    profileModel: profile.model ?? profile.settings.model ?? null,
    model: spec.model ?? null,
    settings: spec.settings ?? null,
    strategy: spec.strategy ?? null,
    input: spec.strategyInput ?? null,
  });
}

/** Stable step coordinates used by the plan, results and dependencies. */
function stepKey(waveId: string, stepId: string): string {
  return `${waveId}/${stepId}`;
}

/** Bounded, JSON-safe handler data. Handlers cannot smuggle unbounded values. */
const PLAN_STEP_DATA_MAX_BYTES = 64 * 1024;

/**
 * Persisted adapter identity of a run whose plan has no agent steps and whose
 * engine has no profiles. No provider adapter is looked up or created.
 */
const HANDLER_ONLY_ADAPTER = "none";

/** One declared non-agent step resolved against the trusted registry. */
interface BoundStep {
  waveId: string;
  step: PlanHandlerStep;
  handler: PlanHandler;
  dependsOn: PlanStepRef[];
  cwd: string;
}

/**
 * Wave and step identities a plan binding may refer to. A start request supplies
 * only its own plan; an append adds the persisted waves, agents and steps so a
 * new step can depend on earlier work without rewriting it.
 */
interface PlanStepGraph {
  /** Final wave order, including persisted waves for an append. */
  waveOrder: ReadonlyMap<string, number>;
  /** Persisted step keys (`waveId/stepId`) that already exist. */
  persistedStepKeys: ReadonlySet<string>;
  /** Agent IDs per wave, including appended agents. */
  agentIdsByWave: ReadonlyMap<string, ReadonlySet<string>>;
}

function planStepGraph(plan: ValidatedPlan): PlanStepGraph {
  return {
    waveOrder: new Map(plan.waves.map((wave, index) => [wave.id, index])),
    persistedStepKeys: new Set<string>(),
    agentIdsByWave: new Map(
      plan.waves.map((wave) => [
        wave.id,
        new Set(wave.agents.map((agent) => agent.id)),
      ]),
    ),
  };
}

/**
 * Registry handler name and registered version of one declared step. A plan
 * without an explicit `handlerVersion` resolves the only registered revision of
 * that name; an ambiguous or missing name is rejected, never guessed.
 */
function bindHandler(
  registry: ReadonlyMap<string, PlanHandler[]>,
  step: PlanHandlerStep,
): { handler: PlanHandler; version: string } {
  const candidates = registry.get(step.handler) ?? [];
  const compatible = candidates.filter((entry) => entry.kind === step.kind);
  if (step.handlerVersion !== undefined) {
    const exact = compatible.find(
      (entry) => entry.version === step.handlerVersion,
    );
    if (exact === undefined) {
      throw new AgentFlowError(
        "validation",
        `plan.${step.kind}s ${step.id}: no trusted ${step.kind} handler ${step.handler}@${step.handlerVersion} is registered`,
      );
    }
    return { handler: exact, version: exact.version };
  }
  if (compatible.length === 0) {
    throw new AgentFlowError(
      "validation",
      `plan.${step.kind}s ${step.id}: no trusted ${step.kind} handler named ${step.handler} is registered`,
    );
  }
  if (compatible.length > 1) {
    throw new AgentFlowError(
      "validation",
      `plan.${step.kind}s ${step.id}: handler ${step.handler} has several registered versions; the plan must pin handlerVersion`,
    );
  }
  const only = compatible[0] as PlanHandler;
  return { handler: only, version: only.version };
}

/**
 * Bind every declared non-agent step before admission. Graph errors are fatal;
 * an unregistered handler is reported as a blocker so a persisted plan stays
 * readable while the run waits for the handler instead of dropping the step.
 */
function bindPlanSteps(
  plan: ValidatedPlan,
  planMeta: RunPlanMetadata | undefined,
  registry: ReadonlyMap<string, PlanHandler[]>,
  graph: PlanStepGraph = planStepGraph(plan),
): { steps: BoundStep[]; blockers: string[] } {
  const waveOrder = graph.waveOrder;
  const declared = [...plan.scripts, ...plan.gates];
  const declaredByKey = new Map<string, PlanHandlerStep>();
  for (const step of declared) {
    const key = stepKey(step.waveId, step.id);
    if (graph.persistedStepKeys.has(key)) {
      throw new AgentFlowError("validation", `plan step ${key} already exists`);
    }
    if (declaredByKey.has(key)) {
      throw new AgentFlowError("validation", `duplicate plan step ${key}`);
    }
    declaredByKey.set(key, step);
  }
  const graphVisits = new Set<string>();
  const graphResolved = new Set<string>();
  function visit(step: PlanHandlerStep): void {
    const key = stepKey(step.waveId, step.id);
    if (graphResolved.has(key)) return;
    if (graphVisits.has(key))
      throw new AgentFlowError("validation", `cycle at plan step ${key}`);
    graphVisits.add(key);
    for (const ref of step.dependsOn ?? []) {
      const row = declaredByKey.get(stepKey(ref.waveId, ref.id));
      if (row !== undefined) visit(row);
    }
    graphVisits.delete(key);
    graphResolved.add(key);
  }
  for (const step of declared) visit(step);

  const blockers: string[] = [];
  const bound: BoundStep[] = [];
  for (const step of declared) {
    const waveId = step.waveId;
    let handler: PlanHandler;
    let version: string;
    try {
      const match = bindHandler(registry, step);
      handler = match.handler;
      version = match.version;
    } catch (error) {
      if (error instanceof AgentFlowError && error.code === "validation") {
        blockers.push(error.message);
        continue;
      }
      throw error;
    }
    const meta = planMeta?.steps.find(
      (descriptor) =>
        descriptor.kind === step.kind &&
        descriptor.waveId === waveId &&
        descriptor.stepId === step.id,
    );
    const dependsOn = (step.dependsOn ?? []).map((ref) => {
      const key = stepKey(ref.waveId, ref.id);
      if (!waveOrder.has(ref.waveId)) {
        throw new AgentFlowError(
          "validation",
          `plan.${step.kind}s ${step.id}: dependency ${key} names an unknown wave`,
        );
      }
      const parent = declaredByKey.get(key);
      const parentIndex = waveOrder.get(ref.waveId)!;
      const childIndex = waveOrder.get(waveId)!;
      const persisted = graph.persistedStepKeys.has(key);
      if (
        parentIndex > childIndex ||
        (parent === undefined && parentIndex === childIndex && !persisted)
      ) {
        throw new AgentFlowError(
          "validation",
          `plan step ${step.id} cannot depend on ${key} before its admission`,
        );
      }
      if (parent === undefined && !persisted) {
        const agentExists = graph.agentIdsByWave.get(ref.waveId)?.has(ref.id);
        if (!agentExists) {
          throw new AgentFlowError(
            "validation",
            `plan step ${step.id} has unknown dependency ${key}`,
          );
        }
      }
      return { waveId: ref.waveId, id: ref.id };
    });
    const cwd = step.cwd ?? meta?.cwd ?? process.cwd();
    bound.push({
      waveId,
      step: { ...step, handlerVersion: version },
      handler,
      dependsOn,
      cwd,
    });
  }
  return { steps: bound, blockers };
}

/**
 * Accept only the documented handler result shape. A gate that reports
 * `succeeded` without a verdict defaults to passed; anything else is rejected
 * instead of being guessed, so a malformed verdict can never silently pass.
 */
function normalizeHandlerOutput(
  output: Record<string, unknown>,
  kind: "script" | "gate",
): {
  status: "succeeded" | "failed";
  passed?: boolean;
  data?: unknown;
  reason?: string;
} {
  if (output.status !== "succeeded" && output.status !== "failed") {
    throw new AgentFlowError(
      "validation",
      `a ${kind} handler must return status succeeded or failed`,
    );
  }
  if (output.passed !== undefined && typeof output.passed !== "boolean") {
    throw new AgentFlowError(
      "validation",
      `a ${kind} handler returned a non-boolean passed verdict`,
    );
  }
  if (output.reason !== undefined && typeof output.reason !== "string") {
    throw new AgentFlowError(
      "validation",
      `a ${kind} handler returned a non-string reason`,
    );
  }
  if (output.artifacts !== undefined) {
    throw new AgentFlowError(
      "validation",
      `a ${kind} handler cannot produce artifacts in this engine version`,
    );
  }
  if (output.data !== undefined) {
    try {
      assertSerializable(output.data, "handler.data");
    } catch (error) {
      throw new AgentFlowError(
        "validation",
        `a ${kind} handler returned data that cannot be persisted: ${(error as Error).message}`,
      );
    }
  }
  const passed =
    kind === "gate"
      ? ((output.passed as boolean | undefined) ?? true)
      : undefined;
  const status =
    kind === "gate" && passed === false
      ? "failed"
      : (output.status as "succeeded" | "failed");
  return {
    status,
    passed,
    ...(output.data === undefined ? {} : { data: output.data }),
    ...(output.reason === undefined ? {} : { reason: output.reason as string }),
  };
}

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

/**
 * Validate optional named-run/project metadata and derive the canonical project
 * identity. `projectDir` is normalized; `projectId` defaults to its canonical
 * form and may be supplied explicitly by callers that own their own identity.
 */
function resolveRunMetadata(request: RunRequest): {
  name?: string;
  projectId?: string;
  projectDir?: string;
} {
  if (request.name !== undefined) {
    if (typeof request.name !== "string" || request.name.trim() === "") {
      throw new AgentFlowError(
        "validation",
        "request.name must be a non-empty string",
      );
    }
  }
  let projectDir: string | undefined;
  if (request.projectDir !== undefined) {
    if (
      typeof request.projectDir !== "string" ||
      request.projectDir.trim() === ""
    ) {
      throw new AgentFlowError(
        "validation",
        "request.projectDir must be a non-empty string",
      );
    }
    projectDir = canonicalProjectId(request.projectDir);
  }
  let projectId: string | undefined;
  if (request.projectId !== undefined) {
    if (
      typeof request.projectId !== "string" ||
      request.projectId.trim() === ""
    ) {
      throw new AgentFlowError(
        "validation",
        "request.projectId must be a non-empty string",
      );
    }
    projectId = request.projectId;
  }
  projectId ??= projectDir === undefined ? undefined : projectDir;
  return { name: request.name, projectId, projectDir };
}

export class EngineImpl implements Engine {
  private readonly store: Store;
  private readonly quota: QuotaManager;
  private readonly profiles: Map<string, Profile>;
  private readonly defaultProfile?: string;
  private readonly agentDefaults?: AgentDefaults;
  private readonly subagents: Record<string, AgentDefaults>;
  private readonly adapters: Map<string, ProviderAdapter>;
  private readonly strategies: Map<string, Strategy>;
  private readonly modules: ModuleBroker;
  private readonly moduleCallLimit?: number;
  /** Trusted handlers by exact name, then by registered version. */
  private readonly handlers: Map<string, PlanHandler[]>;
  private readonly verifiers: Record<
    string,
    (evidence: unknown) => boolean | Promise<boolean>
  >;
  private readonly artifactRoot: string;
  private readonly readyPromise: Promise<void>;

  private closed = false;
  private recoveryDone = false;
  private readonly runAborts = new Map<string, AbortController>();
  private readonly turnHandles = new Map<string, InflightHandle>();
  private readonly schedulers = new Map<string, Promise<void>>();
  private readonly pendingSchedules = new Set<string>();
  private readonly executingAgents = new Set<string>();
  private readonly executingSteps = new Set<string>();
  private readonly drainingMessages = new Set<string>();

  /** Instance identity stamped into durable event provenance. */
  private readonly generation: number = Date.now();
  private drainPromise?: Promise<DrainSummary>;
  private drainSummary?: DrainSummary;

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
    const handlers = validateHandlers(options.handlers);
    const registry = new Map<string, PlanHandler[]>();
    for (const handler of handlers) {
      const versions = registry.get(handler.name) ?? [];
      versions.push(handler);
      registry.set(handler.name, versions);
    }
    this.handlers = registry;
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
    this.agentDefaults = validateAgentDefaults(
      options.agentDefaults,
      "agentDefaults",
    );
    this.subagents = validateAgentDefaultsMap(options.subagents, "subagents");
    if (
      this.agentDefaults?.profile !== undefined &&
      !this.profiles.has(this.agentDefaults.profile)
    ) {
      throw new AgentFlowError(
        "validation",
        `agentDefaults selects profile ${this.agentDefaults.profile}, which is not configured`,
      );
    }
    for (const [name, defaults] of Object.entries(this.subagents)) {
      if (
        defaults.profile !== undefined &&
        !this.profiles.has(defaults.profile)
      ) {
        throw new AgentFlowError(
          "validation",
          `subagent preset ${name} selects profile ${defaults.profile}, which is not configured`,
        );
      }
    }
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.strategies = new Map(
      strategies.map((strategy) => [strategy.id, strategy]),
    );
    this.verifiers = options.verifiers ?? {};

    const root = join(options.stateDir, "state.db");
    this.artifactRoot = join(options.stateDir, "artifacts");
    this.store = new Store(root);
    this.store.generation = this.generation;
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
    const { name, projectId, projectDir } = resolveRunMetadata(request);
    const provenance = resolveScriptProvenance(request);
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
    const runProfile = this.selectRunProfile(request.profile, plan);
    const planMeta = derivePlanMetadata(plan, strategy);
    const binding = bindPlanSteps(plan, planMeta, this.handlers);
    if (binding.blockers.length > 0) {
      throw new AgentFlowError("validation", binding.blockers.join(", "));
    }
    const planDigest = digest("plan", plan);
    const phaseByWave = new Map(
      planMeta.steps
        .filter((step) => step.waveId !== undefined)
        .map((step) => [step.waveId as string, step.phaseId]),
    );

    const runId =
      request.id === undefined ? newId("run") : validateRunId(request.id);
    if (this.store.hasRun(runId)) {
      throw new AgentFlowError("conflict", `run ${runId} already exists`);
    }

    const resolved: ResolvedAgent[] = [];
    for (const wave of plan.waves) {
      for (const spec of wave.agents) {
        if (runProfile === undefined) {
          throw new AgentFlowError(
            "validation",
            `agent ${spec.id} needs a configured profile`,
          );
        }
        resolved.push(this.resolveAgent(spec, runProfile, strategy));
      }
    }

    const now = Date.now();
    this.store.tx(() => {
      this.store.insertRun({
        id: runId,
        strategy: strategy.id,
        requestJson: toJson(request),
        ...(runProfile === undefined ? {} : { profileId: runProfile.id }),
        ...(runProfile === undefined
          ? {}
          : { profileJson: toJson(runProfile) }),
        adapter: runProfile?.adapter ?? HANDLER_ONLY_ADAPTER,
        sealed: plan.sealed,
        status: "idle",
        createdAt: now,
        ...(name === undefined ? {} : { name }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(projectDir === undefined ? {} : { projectDir }),
        planDigest,
        ...(optionalString(request, "createdBy") === undefined
          ? {}
          : { createdBy: optionalString(request, "createdBy") as string }),
        ...provenance,
      });
      let index = 0;
      for (const wave of plan.waves) {
        this.store.insertWave(runId, {
          id: wave.id,
          index,
          status: "pending",
          createdAt: now,
          phaseId: phaseByWave.get(wave.id),
          hole: wave.hole === true,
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
            specJson: toJson(match.spec),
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
            stepKey: spec.id,
            stepKind: "agent",
            semanticsDigest: stepSemantics(match.spec, match.profile),
          });
        }
      }
      for (const artifact of plan.artifacts) {
        this.store.insertArtifact(runId, artifact, now);
      }
      for (const entry of binding.steps) {
        this.store.insertPlanStep(runId, {
          waveId: entry.waveId,
          stepId: entry.step.id,
          kind: entry.step.kind,
          handler: entry.step.handler,
          handlerVersion: entry.step.handlerVersion as string,
          cwd: entry.cwd,
          dependsOn: entry.dependsOn,
          attemptId: newId("attempt"),
          startedAt: now,
        });
      }
      this.store.insertPlanMeta(runId, {
        revision: 0,
        digest: planDigest,
        meta: planMeta,
        at: now,
      });
      this.store.emit({
        runId,
        type: "run.created",
        origin: { daemon: this.generation },
        data: {
          strategy: strategy.id,
          profile: runProfile?.id ?? null,
          adapter: runProfile?.adapter ?? HANDLER_ONLY_ADAPTER,
          sealed: plan.sealed,
          waves: plan.waves.length,
          agents: resolved.length,
          scripts: plan.scripts.length,
          gates: plan.gates.length,
          // Provenance values only: no script source, path or credentials.
          ...provenance,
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
    const plan = validateRunPlan({
      waves: request.waves,
      ...(request.scripts === undefined ? {} : { scripts: request.scripts }),
      ...(request.gates === undefined ? {} : { gates: request.gates }),
    });
    const runStrategy = this.strategies.get(run.strategy);
    if (runStrategy === undefined) {
      throw new AgentFlowError(
        "conflict",
        `run strategy ${run.strategy} is no longer registered`,
      );
    }
    const appendsAgents = plan.waves.some((wave) => wave.agents.length > 0);
    let runProfile: Profile | undefined;
    if (run.profile_json !== null) {
      runProfile = fromJson<Profile>(run.profile_json, this.profileFor());
    } else if (appendsAgents) {
      throw new AgentFlowError(
        "validation",
        `run ${id} has no profile; an agent step cannot be appended`,
      );
    }

    const waveRows = this.store.getWaveRows(id);
    const existingWaves = new Map(waveRows.map((wave) => [wave.id, wave]));
    const existingAgentRows = this.store.getAgentRows(id);
    const existingAgentIds = new Set(
      existingAgentRows.map((agent) => agent.id),
    );
    const existingStepRows = this.store.getPlanStepRows(id);
    const persistedStepKeys = new Set(
      existingStepRows.map((row) => stepKey(row.wave_id, row.step_id)),
    );
    let nextIndex = waveRows.length;
    const now = Date.now();

    interface PendingWave {
      wave: WaveSpec;
      existing: (typeof waveRows)[number] | undefined;
      index: number;
      resolved: ResolvedAgent[];
      resolveHole: boolean;
    }
    const pending: PendingWave[] = [];
    for (const wave of plan.waves) {
      const existing = existingWaves.get(wave.id);
      if (existing !== undefined) {
        if (existing.hole === 1) {
          if (wave.hole === true) {
            throw new AgentFlowError(
              "conflict",
              `wave ${wave.id} is already a reserved hole`,
            );
          }
        } else {
          if (wave.hole === true) {
            throw new AgentFlowError(
              "conflict",
              `wave ${wave.id} already exists and cannot become a reserved hole`,
            );
          }
          if (TERMINAL_WAVE.has(existing.status)) {
            throw new AgentFlowError(
              "conflict",
              `wave ${wave.id} is ${existing.status} and is immutable`,
            );
          }
        }
      }
      for (const spec of wave.agents) {
        if (existingAgentIds.has(spec.id)) {
          throw new AgentFlowError(
            "validation",
            `agent id ${spec.id} already exists in run ${id}`,
          );
        }
        if (persistedStepKeys.has(stepKey(wave.id, spec.id))) {
          throw new AgentFlowError(
            "validation",
            `agent id ${spec.id} collides with a plan step in wave ${wave.id}`,
          );
        }
        existingAgentIds.add(spec.id);
      }
      const resolved =
        runProfile === undefined
          ? []
          : wave.agents.map((spec) =>
              this.resolveAgent(spec, runProfile as Profile, runStrategy),
            );
      pending.push({
        wave,
        existing,
        index: existing === undefined ? nextIndex : existing.idx,
        resolved,
        resolveHole: existing?.hole === 1 && wave.hole !== true,
      });
      if (existing === undefined) nextIndex += 1;
    }

    // A new handler step may only target a wave that has not started yet. A
    // running wave already executed its step phase, and a terminal wave is
    // immutable, so either target would strand the step without running it.
    for (const step of [...plan.scripts, ...plan.gates]) {
      const target = existingWaves.get(step.waveId);
      if (
        target !== undefined &&
        (target.status === "running" || TERMINAL_WAVE.has(target.status))
      ) {
        throw new AgentFlowError(
          "conflict",
          `wave ${step.waveId} is ${target.status}; a handler step cannot be appended to it`,
        );
      }
    }

    const waveOrder = new Map(waveRows.map((wave) => [wave.id, wave.idx]));
    const agentIdsByWave = new Map<string, Set<string>>();
    for (const wave of waveRows) {
      agentIdsByWave.set(wave.id, new Set<string>());
    }
    for (const agent of existingAgentRows) {
      agentIdsByWave.get(agent.wave_id)?.add(agent.id);
    }
    for (const entry of pending) {
      if (entry.existing === undefined) {
        waveOrder.set(entry.wave.id, entry.index);
      }
      const ids = agentIdsByWave.get(entry.wave.id) ?? new Set<string>();
      for (const spec of entry.wave.agents) ids.add(spec.id);
      agentIdsByWave.set(entry.wave.id, ids);
    }

    const binding = bindPlanSteps(plan, undefined, this.handlers, {
      waveOrder,
      persistedStepKeys,
      agentIdsByWave,
    });
    if (binding.blockers.length > 0) {
      throw new AgentFlowError("validation", binding.blockers.join(", "));
    }
    for (const entry of binding.steps) {
      if (agentIdsByWave.get(entry.waveId)?.has(entry.step.id)) {
        throw new AgentFlowError(
          "validation",
          `plan step ${stepKey(entry.waveId, entry.step.id)} collides with an agent id`,
        );
      }
    }

    this.store.tx(() => {
      for (const entry of pending) {
        if (entry.existing === undefined) {
          this.store.insertWave(id, {
            id: entry.wave.id,
            index: entry.index,
            status: "pending",
            createdAt: now,
            hole: entry.wave.hole === true,
          });
        } else if (entry.resolveHole) {
          this.store.updateWave(id, entry.wave.id, { hole: 0 });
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
            specJson: toJson(match.spec),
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
            stepKey: spec.id,
            stepKind: "agent",
            semanticsDigest: stepSemantics(match.spec, match.profile),
          });
        }
        this.store.emit({
          runId: id,
          waveId: entry.wave.id,
          type: entry.existing === undefined ? "wave.added" : "wave.appended",
          data: {
            agents: entry.wave.agents.map((agent) => agent.id),
            ...(entry.existing === undefined && entry.wave.hole === true
              ? { hole: true }
              : {}),
            ...(entry.resolveHole ? { resolved: true } : {}),
          },
        });
      }
      for (const entry of binding.steps) {
        this.store.insertPlanStep(id, {
          waveId: entry.waveId,
          stepId: entry.step.id,
          kind: entry.step.kind,
          handler: entry.step.handler,
          handlerVersion: entry.step.handlerVersion as string,
          cwd: entry.cwd,
          dependsOn: entry.dependsOn,
          attemptId: newId("attempt"),
          startedAt: now,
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
          scripts: plan.scripts.length,
          gates: plan.gates.length,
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
    const openHoles = this.store
      .getWaveRows(id)
      .filter((wave) => wave.hole === 1);
    if (openHoles.length > 0) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} has open reserved wave${openHoles.length === 1 ? "" : "s"} ${openHoles.map((wave) => wave.id).join(", ")}; append them before sealing`,
      );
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

  // -------------------------------------------------------- operator actions

  async pauseRun(
    id: string,
    options: PauseRunOptions = {},
  ): Promise<OperationReceipt> {
    await this.readyPromise;
    this.ensureOpen();
    const { actor, reason, actionId } = this.actionOptions(options);
    const run = this.requireRun(id);
    if (run.status === "cancelled" || run.status === "completed") {
      throw new AgentFlowError(
        "conflict",
        `run ${id} is ${run.status} and cannot be stopped`,
      );
    }
    const existing =
      actionId === undefined ? undefined : this.store.getOperationRow(actionId);
    if (existing !== undefined) {
      return operationReceipt(existing, true, run.id);
    }
    const effectiveId: string = actionId ?? newId("op");
    const already = run.stopped === 1;
    if (!already) {
      this.persistOperatorAction(
        run.id,
        effectiveId,
        "pause",
        actor,
        reason,
        { stopped: false },
        { stopped: true },
        () => {
          this.store.updateRun(run.id, {
            stopped: 1,
            updated_at: Date.now(),
          });
          this.store.emit({
            runId: run.id,
            type: "run.stopped",
            data: { reason: reason ?? "operator_pause" },
          });
        },
      );
    }
    const receipt = this.requireOperation(effectiveId, run.id);
    return { ...receipt, duplicate: already };
  }

  async continueRun(
    id: string,
    options: ContinueRunOptions = {},
  ): Promise<OperationReceipt> {
    await this.readyPromise;
    this.ensureOpen();
    const { actor, reason, actionId } = this.actionOptions(options);
    const run = this.requireRun(id);
    if (run.status === "cancelled" || run.status === "completed") {
      throw new AgentFlowError(
        "conflict",
        `run ${id} is ${run.status} and cannot continue`,
      );
    }
    const existing =
      actionId === undefined ? undefined : this.store.getOperationRow(actionId);
    if (existing !== undefined) {
      return operationReceipt(existing, true, run.id);
    }
    const effectiveId: string = actionId ?? newId("op");
    const wasStopped = run.stopped === 1;
    const now = Date.now();
    this.persistOperatorAction(
      run.id,
      effectiveId,
      "continue",
      actor,
      reason,
      { stopped: wasStopped },
      { stopped: false },
      () => {
        const waves = this.store.getWaveRows(run.id);
        const interrupted = this.store
          .getAgentRows(run.id)
          .filter(
            (agent) =>
              agent.status === "interrupted" || agent.status === "paused",
          );
        this.store.updateRun(run.id, {
          stopped: 0,
          status: "running",
          error: null,
          updated_at: now,
        });
        this.store.emit({
          runId: run.id,
          type: "run.continued",
          data: {
            ...(wasStopped ? { resumedAfterStop: true } : {}),
            readySteps: interrupted.map((agent) => agent.id),
          },
        });
      },
    );
    void this.drainQueuedMessages(run.id);
    this.scheduleRun(run.id);
    void this.clearQuotaIfExhausted(run.id);
    const receipt = this.requireOperation(effectiveId, run.id);
    return receipt;
  }

  async limitRun(
    id: string,
    maxConcurrent: number,
    options: LimitRunOptions = {},
  ): Promise<OperationReceipt> {
    await this.readyPromise;
    this.ensureOpen();
    if (
      typeof maxConcurrent !== "number" ||
      !Number.isSafeInteger(maxConcurrent) ||
      maxConcurrent < 1
    ) {
      throw new AgentFlowError(
        "validation",
        "maxConcurrent must be a positive safe integer",
      );
    }
    const { actor, reason, actionId } = this.actionOptions(options);
    const run = this.requireRun(id);
    if (TERMINAL_RUN.has(run.status)) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} is ${run.status} and cannot be limited`,
      );
    }
    const existing =
      actionId === undefined ? undefined : this.store.getOperationRow(actionId);
    if (existing !== undefined) {
      return operationReceipt(existing, true, run.id);
    }
    const effectiveId: string = actionId ?? newId("op");
    const already = run.max_concurrent === maxConcurrent;
    if (!already) {
      this.persistOperatorAction(
        run.id,
        effectiveId,
        "limit",
        actor,
        reason,
        { maxConcurrent: run.max_concurrent },
        { maxConcurrent },
        () => {
          this.store.updateRun(run.id, {
            max_concurrent: maxConcurrent,
            updated_at: Date.now(),
          });
          this.store.emit({
            runId: run.id,
            type: "run.limited",
            data: { maxConcurrent, previous: run.max_concurrent },
          });
        },
      );
    }
    const receipt = this.requireOperation(effectiveId, run.id);
    return { ...receipt, duplicate: already };
  }

  async retryRun(
    id: string,
    options: RetryRunOptions = {},
  ): Promise<OperationReceipt> {
    await this.readyPromise;
    this.ensureOpen();
    const { actor, reason, actionId } = this.actionOptions(options);
    const run = this.requireRun(id);
    if (run.status === "cancelled") {
      throw new AgentFlowError("conflict", `run ${id} is cancelled`);
    }
    const selected =
      options.steps === undefined
        ? undefined
        : new Set(
            options.steps.filter(
              (step): step is string => typeof step === "string",
            ),
          );
    const existing =
      actionId === undefined ? undefined : this.store.getOperationRow(actionId);
    if (existing !== undefined) {
      return operationReceipt(existing, true, run.id);
    }
    const effectiveId: string = actionId ?? newId("op");
    const candidates = this.retryCandidates(run.id).filter(
      (candidate) => selected === undefined || selected.has(candidate.agentId),
    );
    const blocked = candidates.filter((candidate) => !candidate.eligible);
    if (blocked.length > 0) {
      throw new AgentFlowError(
        "interrupted",
        `unknown outcome for ${blocked.map((entry) => entry.agentId).join(", ")}; the affected step must be resolved before retry`,
        { blockers: blocked },
      );
    }
    const eligible = candidates.filter((candidate) => candidate.eligible);
    if (eligible.length === 0) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} has no failed step eligible for retry`,
        { candidates },
      );
    }
    const now = Date.now();
    this.persistOperatorAction(
      run.id,
      effectiveId,
      "retry",
      actor,
      reason,
      { failed: eligible.map((entry) => entry.agentId) },
      { failed: eligible.map((entry) => entry.agentId) },
      () => {
        for (const candidate of eligible) {
          this.store.updateAgent(run.id, candidate.agentId, {
            status: "pending",
            error: null,
            blocker: null,
            started_at: null,
            finished_at: null,
          });
          // The wave holding the failure reopens so the scheduler can run it.
          this.reopenWave(run.id, candidate.waveId);
          this.store.emit({
            runId: run.id,
            waveId: candidate.waveId,
            agentId: candidate.agentId,
            type: "agent.retry_scheduled",
            data: { base: candidate.kind },
          });
        }
        this.store.updateRun(run.id, {
          stopped: 0,
          status: "running",
          error: null,
          updated_at: now,
        });
        this.store.emit({
          runId: run.id,
          type: "run.retried",
          data: { steps: eligible.map((entry) => entry.agentId) },
        });
      },
    );
    this.scheduleRun(run.id);
    return this.requireOperation(effectiveId, run.id);
  }

  async amendRun(id: string, request: AmendRunRequest): Promise<AmendPreview> {
    await this.readyPromise;
    this.ensureOpen();
    if (!isPlainObject(request) || request.input === undefined) {
      throw new AgentFlowError(
        "validation",
        "amend request.input must be a plan",
      );
    }
    const run = this.requireRun(id);
    if (run.status === "cancelled") {
      throw new AgentFlowError("conflict", `run ${id} is cancelled`);
    }
    if (run.successor_id !== null) {
      throw new AgentFlowError(
        "conflict",
        `run ${id} already has successor ${run.successor_id}`,
      );
    }
    const strategyId = optionalString(request, "strategy") ?? run.strategy;
    const strategy = this.strategies.get(strategyId);
    if (strategy === undefined) {
      throw new AgentFlowError(
        "validation",
        `strategy ${strategyId} is not registered`,
      );
    }
    const plan = validateRunPlan(strategy.compile(request.input));
    const meta = derivePlanMetadata(plan, strategy);
    const planDigest = digest("plan", plan);
    const runProfile =
      run.profile_json === null
        ? this.selectRunProfile(undefined, plan)
        : fromJson<Profile>(run.profile_json, this.profileFor());
    const resolved: ResolvedAgent[] = [];
    for (const wave of plan.waves) {
      for (const spec of wave.agents) {
        if (runProfile === undefined) {
          throw new AgentFlowError(
            "validation",
            `agent ${spec.id} needs a configured profile`,
          );
        }
        resolved.push(this.resolveAgent(spec, runProfile, strategy));
      }
    }
    const resolvedById = new Map(
      resolved.map((entry) => [entry.spec.id, entry]),
    );
    // Reuse and diff are decided from the same effective specs that admission
    // persists, so changing a default cannot retain a stale result.
    const diff = this.diffPlan(run.id, plan, meta, resolvedById);
    const reusable = this.retainedResults(run.id, plan, meta, resolvedById);
    const reused = reusable.map((entry) => entry.agentId);
    const invalidated = diff
      .filter(
        (entry) =>
          entry.change !== "added" &&
          entry.change !== "removed" &&
          !entry.keep &&
          entry.scope === "agent",
      )
      .map((entry) => entry.id);
    const revision = this.store.listPlanMetaRows(run.id).length + 1;
    const apply = request.apply === true;
    if (!apply) {
      return {
        runId: run.id,
        revision,
        applied: false,
        diff,
        reused,
        invalidated,
      };
    }

    const { actor, reason, actionId } = this.actionOptions(request);
    const duplicate =
      actionId !== undefined &&
      this.store.getOperationRow(actionId) !== undefined;
    if (duplicate) {
      const receipt = this.store.getOperationRow(actionId as string) as {
        new_json: string | null;
      };
      const newValue = fromJson<{ successorId?: string } | null>(
        receipt.new_json,
        null,
      );
      return {
        runId: run.id,
        revision,
        applied: true,
        ...(newValue?.successorId === undefined
          ? {}
          : { successorId: newValue.successorId }),
        diff,
        reused,
        invalidated,
      };
    }

    const effectiveId: string = actionId ?? newId("op");
    const successorId =
      request.newRunId === undefined
        ? newId("run")
        : validateRunId(request.newRunId);
    if (this.store.hasRun(successorId)) {
      throw new AgentFlowError("conflict", `run ${successorId} already exists`);
    }
    const reusableById = new Map(
      reusable.map((entry) => [entry.agentId, entry]),
    );
    const now = Date.now();
    this.store.tx(() => {
      this.store.insertRun({
        id: successorId,
        strategy: strategy.id,
        requestJson: toJson({ ...request, input: plan, apply: true }),
        ...(runProfile === undefined ? {} : { profileId: runProfile.id }),
        ...(runProfile === undefined
          ? {}
          : { profileJson: toJson(runProfile) }),
        adapter: runProfile?.adapter ?? HANDLER_ONLY_ADAPTER,
        sealed: plan.sealed === true,
        status: "idle",
        createdAt: now,
        ...(run.name === null ? {} : { name: run.name }),
        ...(run.project_id === null ? {} : { projectId: run.project_id }),
        ...(run.project_dir === null ? {} : { projectDir: run.project_dir }),
        ...(run.max_concurrent === null
          ? {}
          : { maxConcurrent: run.max_concurrent }),
        predecessorId: run.id,
        planDigest,
        createdBy: actor,
      });
      let index = 0;
      for (const wave of plan.waves) {
        this.store.insertWave(successorId, {
          id: wave.id,
          index,
          status: "pending",
          createdAt: now,
          phaseId: meta.steps.find((step) => step.waveId === wave.id)?.phaseId,
          hole: wave.hole === true,
        });
        index += 1;
        for (const spec of wave.agents) {
          const match = resolved.find((entry) => entry.spec.id === spec.id);
          if (match === undefined) continue;
          const carried = reusableById.get(spec.id);
          this.store.insertAgent(successorId, {
            id: spec.id,
            waveId: wave.id,
            specJson: toJson(match.spec),
            profileId: match.profileId,
            profileJson: toJson(match.profile),
            adapter: match.adapter,
            strategy: match.strategy.id,
            strategyInputJson:
              spec.strategyInput === undefined
                ? undefined
                : toJson(spec.strategyInput),
            status: carried === undefined ? "pending" : "succeeded",
            createdAt: now,
            stepKey: spec.id,
            stepKind: "agent",
            semanticsDigest: stepSemantics(match.spec, match.profile),
          });
          if (carried !== undefined) {
            this.store.updateAgent(successorId, spec.id, {
              session_id: carried.sessionId,
              turns: carried.turns,
              result_json: carried.resultJson,
              finished_at: now,
              reused_from: carried.sourceRunId,
              reused_revision: carried.sourceRevision,
            });
            this.store.emit({
              runId: successorId,
              waveId: wave.id,
              agentId: spec.id,
              type: "agent.result_reused",
              origin: { daemon: this.generation, actionId: effectiveId },
              data: { fromRun: carried.sourceRunId },
            });
          }
        }
      }
      for (const artifact of plan.artifacts ?? []) {
        this.store.insertArtifact(successorId, artifact, now);
      }
      this.store.insertPlanMeta(successorId, {
        revision,
        digest: planDigest,
        sourceRunId: run.id,
        meta,
        at: now,
      });
      this.store.updateRun(run.id, {
        successor_id: successorId,
        stopped: 1,
        updated_at: now,
      });
      this.store.emit({
        runId: run.id,
        type: "run.superseded",
        origin: { daemon: this.generation, actionId: effectiveId },
        data: { successorId },
      });
      this.store.insertOperation({
        id: effectiveId,
        runId: run.id,
        kind: "amend",
        actor,
        ...(reason === undefined ? {} : { reason }),
        oldValue: { digest: run.plan_digest, revision: revision - 1 },
        newValue: { successorId, digest: planDigest, revision },
        at: now,
      });
      this.store.emit({
        runId: successorId,
        type: "run.created",
        origin: { daemon: this.generation, actionId: effectiveId, revision },
        data: {
          strategy: strategy.id,
          profile: runProfile?.id ?? null,
          adapter: runProfile?.adapter ?? HANDLER_ONLY_ADAPTER,
          sealed: plan.sealed === true,
          waves: plan.waves.length,
          agents: resolved.length,
          predecessorId: run.id,
          revision,
        },
      });
    });
    this.scheduleRun(successorId);
    return {
      runId: run.id,
      revision,
      applied: true,
      successorId,
      diff,
      reused,
      invalidated,
    };
  }

  operations(id: string): OperationReceipt[] {
    this.ensureOpen();
    this.requireRun(id);
    return this.store
      .listOperationRows(id)
      .map((row) => operationReceipt(row, false, id));
  }

  recovery(id: string): RecoveryItem[] {
    this.ensureOpen();
    this.requireRun(id);
    return this.store.listRecoveryItems(id);
  }

  plan(id: string): RunPlanMetadata | undefined {
    this.ensureOpen();
    this.requireRun(id);
    const rows = this.store.listPlanMetaRows(id);
    const last = rows[rows.length - 1];
    if (last === undefined) return undefined;
    return fromJson<RunPlanMetadata | undefined>(last.meta_json, undefined);
  }

  steps(id: string): PlanStepResult[] {
    this.ensureOpen();
    this.requireRun(id);
    return this.store.listPlanStepRowsForRun(id);
  }

  async drain(graceMs?: number): Promise<DrainSummary> {
    if (this.drainPromise !== undefined) return this.drainPromise;
    const grace =
      graceMs === undefined
        ? DEFAULT_DRAIN_GRACE_MS
        : Math.max(0, Math.floor(graceMs));
    this.drainPromise = this.runDrain(grace);
    return this.drainPromise;
  }

  /**
   * Idempotent shutdown. Closing is the same bounded drain, so a process exit,
   * a signal and an explicit `drain()` share one code path and one summary.
   */
  async close(): Promise<void> {
    if (this.drainPromise !== undefined) {
      await this.drainPromise;
      return;
    }
    await this.drain();
  }

  private draining(): boolean {
    return this.drainPromise !== undefined;
  }

  private async runDrain(graceMs: number): Promise<DrainSummary> {
    const startedAt = Date.now();
    const runIds = new Set<string>();
    const inflight = this.store.listInflightTurnRows();
    const inflightSteps = this.store.listRunningPlanStepRows();
    for (const turn of inflight) runIds.add(turn.run_id);
    for (const step of inflightSteps) runIds.add(step.run_id);
    const deadline = startedAt + graceMs;
    while (!this.closed && Date.now() < deadline) {
      const active = this.store.listInflightTurnRows();
      if (
        active.length === 0 &&
        this.store.listRunningPlanStepRows().length === 0 &&
        this.schedulers.size === 0
      )
        break;
      await sleep(10);
    }
    const remaining = this.store.listInflightTurnRows();
    for (const turn of remaining) runIds.add(turn.run_id);
    const remainingSteps = this.store.listRunningPlanStepRows();
    const unfinished = remaining.length + remainingSteps.length;
    const settled = Math.max(
      0,
      inflight.length + inflightSteps.length - unfinished,
    );
    const summary: DrainSummary = {
      id: newId("drain"),
      outcome: unfinished > 0 ? "timeout" : "complete",
      graceMs,
      startedAt,
      finishedAt: Date.now(),
      scope: "daemon",
      runIds: [...runIds],
      settled,
      interrupted: unfinished,
      closed: true,
    };
    await this.finalizeShutdown(summary);
    this.drainSummary = summary;
    return summary;
  }

  output(id: string, artifactId: string): ArtifactOutput {
    this.ensureOpen();
    this.requireRun(id);
    return readArtifactOutput(this.store, id, artifactId);
  }

  /**
   * Terminal shutdown. Only called by `runDrain` after the grace window; any
   * turn that is still in flight could not be confirmed, so it is interrupted
   * with a durable blocker and never resubmitted.
   */
  private async finalizeShutdown(summary: DrainSummary): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const timedOut = summary.interrupted > 0;
    const error = timedOut
      ? DRAIN_OUTCOME_UNKNOWN
      : "daemon stopped while the turn was in flight";
    for (const controller of this.runAborts.values()) controller.abort();
    for (const handle of this.turnHandles.values()) {
      handle.controller.abort();
    }

    for (const step of this.store.listRunningPlanStepRows()) {
      this.markPlanStepInterrupted(
        step.run_id,
        step.wave_id,
        step.step_id,
        error,
      );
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
            error,
            finished_at: now,
          });
          this.store.emit({
            runId: turn.run_id,
            waveId: turn.wave_id,
            agentId: turn.agent_id,
            type: "turn.interrupted",
            data: {
              turnId: turn.id,
              attemptId: turn.attempt_id,
              reason: timedOut ? "drain_timeout" : "daemon_stopped",
            },
          });
          this.store.appendRecovery(turn.run_id, {
            daemon: this.generation,
            action: "interrupted",
            reason: error,
            waveId: turn.wave_id,
            agentId: turn.agent_id,
            ...(turn.attempt_id === null ? {} : { attemptId: turn.attempt_id }),
            at: now,
          });
          // A timed-out attempt may have produced an unknown effect: hold the
          // step behind an explicit blocker so no automatic retry can replay it.
          if (timedOut) {
            this.store.updateAgent(turn.run_id, turn.agent_id, {
              blocker:
                "unknown effect: drain timed out before a conclusive result",
            });
          }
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
            error: timedOut
              ? DRAIN_PAUSED_RUN
              : "daemon stopped with in-flight work",
            updated_at: now,
          });
          this.store.emit({
            runId,
            type: "run.paused",
            data: { reason: timedOut ? "drain_timeout" : "daemon_stopped" },
          });
          for (const agent of this.store.getAgentRows(runId)) {
            if (agent.status === "running") {
              this.store.updateAgent(runId, agent.id, {
                status: "interrupted",
                error: timedOut
                  ? DRAIN_OUTCOME_UNKNOWN
                  : "daemon stopped while the turn was in flight",
                finished_at: now,
              });
              this.store.emit({
                runId,
                waveId: agent.wave_id,
                agentId: agent.id,
                type: "agent.interrupted",
                data: { reason: timedOut ? "drain_timeout" : "daemon_stopped" },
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
      // A persisted operator stop outlives the daemon: never admit new work.
      if (run.stopped === 1) return;
      // During a drain no new admission may start; queued work waits.
      if (this.draining()) return;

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

      // A reserved hole holds itself and every later wave until `append`
      // resolves it with the same wave id. Waiting here is deliberate: nothing
      // is admitted and no loop reschedules, so an open hole cannot busy-spin.
      if (actionable.hole === 1) {
        const current = this.store.getRunRow(runId);
        if (current !== undefined && current.status === "running") {
          this.store.tx(() => {
            this.store.updateRun(runId, {
              status: "idle",
              error: null,
              updated_at: Date.now(),
            });
            this.store.emit({
              runId,
              type: "run.idle",
              data: { reason: "hole_waiting", waveId: actionable.id },
            });
          });
        }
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
        const awaited = await this.awaitPlanSteps(runId, actionable.id);
        if (awaited === "paused") return;
        if (awaited === "not-ready") return;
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

  /**
   * Run the declared non-agent steps of a wave that are ready and settle them
   * durably. Returns `ready` when no step is pending, `paused` when a step needs
   * operator attention (unknown effect, unknown verdict, cancellation) and
   * `not-ready` when at least one dependency has not settled yet.
   */
  private async awaitPlanSteps(
    runId: string,
    waveId: string,
  ): Promise<"ready" | "paused" | "not-ready"> {
    if (this.store.getPlanStepRows(runId).length === 0) return "ready";
    let progressed = true;
    while (progressed && !this.closed) {
      progressed = false;
      const rows = this.store.getPlanStepRows(runId);
      if (rows.length === 0) return "ready";
      const byKey = new Map<string, PlanStepRow>();
      for (const row of rows) byKey.set(stepKey(row.wave_id, row.step_id), row);
      const settle = (ref: PlanStepRef): "succeeded" | "failed" | "pending" => {
        const row = byKey.get(stepKey(ref.waveId, ref.id));
        if (row === undefined) {
          const agent = this.store.getAgentRow(runId, ref.id);
          if (agent === undefined) return "pending";
          return agent.wave_id === ref.waveId && agent.status === "succeeded"
            ? "succeeded"
            : agent.status === "failed"
              ? "failed"
              : "pending";
        }
        if (row.status === "succeeded") return "succeeded";
        if (row.status === "failed" || row.status === "blocked")
          return "failed";
        return "pending";
      };
      const dependsOf = (row: PlanStepRow): PlanStepRef[] =>
        fromJson<PlanStepRef[]>(row.depends_json, []);
      const paused = rows.find(
        (row) =>
          row.wave_id === waveId &&
          (row.status === "interrupted" || row.status === "cancelled"),
      );
      if (paused !== undefined) {
        this.pauseForPlanStep(runId, waveId, paused);
        return "paused";
      }
      const failedDep = rows.find(
        (row) =>
          row.wave_id === waveId &&
          row.status === "pending" &&
          dependsOf(row).some((ref) => settle(ref) === "failed"),
      );
      if (failedDep !== undefined) {
        this.blockPlanStep(runId, waveId, failedDep, "an upstream step failed");
        progressed = true;
        continue;
      }
      const ready = rows.filter(
        (row) =>
          row.wave_id === waveId &&
          row.status === "pending" &&
          dependsOf(row).every((ref) => settle(ref) === "succeeded"),
      );
      if (ready.length > 0) {
        if (this.isPlanStepAdmissionBlocked(runId)) return "not-ready";
        await Promise.all(
          ready.map((row) => this.executePlanStep(runId, waveId, row.step_id)),
        );
        progressed = true;
        continue;
      }
      const outstanding = rows.some(
        (row) => row.wave_id === waveId && row.status === "pending",
      );
      if (outstanding) return "not-ready";
      const failed = rows.find(
        (row) =>
          row.wave_id === waveId &&
          (row.status === "failed" || row.status === "blocked"),
      );
      if (failed !== undefined) {
        this.pauseForPlanStep(runId, waveId, failed);
        return "paused";
      }
      return "ready";
    }
    return "not-ready";
  }

  /** Execute exactly one declared step unless another caller already has it. */
  private async executePlanStep(
    runId: string,
    waveId: string,
    stepId: string,
  ): Promise<void> {
    const key = `${runId}/${stepKey(waveId, stepId)}`;
    if (this.executingSteps.has(key)) return;
    this.executingSteps.add(key);
    try {
      await this.executePlanStepInner(runId, waveId, stepId);
    } catch (error) {
      if (this.closed) return;
      const failure = asAgentFlowError(error);
      const row = this.store.getPlanStepRow(runId, waveId, stepId);
      if (row !== undefined && row.status === "running") {
        this.store.tx(() => {
          this.store.updatePlanStep(runId, waveId, stepId, {
            status: "failed",
            passed: 0,
            error: failure.message,
            finished_at: Date.now(),
          });
          this.store.emit({
            runId,
            waveId,
            type: `step.failed`,
            data: {
              waveId,
              stepId,
              kind: row.kind,
              attemptId: row.attempt_id,
              error: failure.message,
            },
          });
        });
      }
    } finally {
      this.executingSteps.delete(key);
    }
  }

  private async executePlanStepInner(
    runId: string,
    waveId: string,
    stepId: string,
  ): Promise<void> {
    const row = this.store.getPlanStepRow(runId, waveId, stepId);
    if (row === undefined || row.status !== "pending") return;
    if (this.isPlanStepAdmissionBlocked(runId)) return;
    const candidates = this.handlers.get(row.handler) ?? [];
    const handler = candidates.find(
      (entry) => entry.version === row.handler_version,
    );
    if (handler === undefined) {
      const blocker = `no trusted handler ${row.handler}@${row.handler_version} is registered`;
      this.markPlanStepInterrupted(runId, waveId, stepId, blocker);
      return;
    }
    // Rotation retries the same declaration but records a new attempt identity,
    // so a reused result never inherits `running` from a superseded attempt.
    const attemptId = this.store.previousPlanStepResult(
      runId,
      waveId,
      stepId,
      row.attempt_id,
    )
      ? newId("attempt")
      : row.attempt_id;
    this.store.tx(() => {
      this.store.updatePlanStep(runId, waveId, stepId, { status: "running" });
      this.store.emit({
        runId,
        waveId,
        type: "step.started",
        data: {
          waveId,
          stepId,
          kind: row.kind,
          handler: row.handler,
          handlerVersion: row.handler_version,
          attemptId,
        },
      });
    });

    const dependsOn = fromJson<PlanStepRef[]>(row.depends_json, []);
    const upstream = new Map<string, unknown>();
    for (const ref of dependsOn) {
      const upstreamRow = this.store.getPlanStepRow(runId, ref.waveId, ref.id);
      if (upstreamRow !== undefined) {
        const result = planStepRowToResult(upstreamRow);
        upstream.set(stepKey(ref.waveId, ref.id), {
          status: result.status,
          passed: result.passed,
          data: result.data,
        });
        continue;
      }
      const agent = this.store.getAgentRow(runId, ref.id);
      upstream.set(stepKey(ref.waveId, ref.id), {
        status: agent?.status ?? "unknown",
        result:
          agent?.result_json === null || agent?.result_json === undefined
            ? undefined
            : fromJson<unknown>(agent.result_json, undefined),
      });
    }

    const context: PlanHandlerContext = {
      runId,
      waveId,
      stepId,
      kind: row.kind,
      handler: row.handler,
      handlerVersion: row.handler_version,
      cwd: row.cwd ?? process.cwd(),
      dependsOn,
      upstream,
      signal: this.getRunAbort(runId).signal,
    };

    let output: PlanHandlerOutput;
    try {
      output = await handler.run(context);
    } catch (error) {
      if (this.closed) return;
      const run = this.store.getRunRow(runId);
      if (
        run === undefined ||
        run.status === "cancelled" ||
        run.stopped === 1
      ) {
        this.store.tx(() => {
          this.store.updatePlanStep(runId, waveId, stepId, {
            status: "cancelled",
            error: "the handler was aborted",
            finished_at: Date.now(),
          });
          this.store.emit({
            runId,
            waveId,
            type: "step.cancelled",
            data: {
              waveId,
              stepId,
              kind: row.kind,
              attemptId: row.attempt_id,
            },
          });
        });
        return;
      }
      this.store.tx(() => {
        this.store.updatePlanStep(runId, waveId, stepId, {
          status: "failed",
          passed: row.kind === "gate" ? 0 : null,
          error: (error as Error).message,
          finished_at: Date.now(),
        });
        this.store.emit({
          runId,
          waveId,
          type: "step.failed",
          data: {
            waveId,
            stepId,
            kind: row.kind,
            attemptId: row.attempt_id,
            error: (error as Error).message,
          },
        });
      });
      return;
    }

    if (this.closed) return;
    if (!isPlainObject(output)) {
      throw new AgentFlowError(
        "validation",
        `handler ${row.handler}@${row.handler_version} returned a non-object result`,
      );
    }
    const normalized = normalizeHandlerOutput(output, row.kind);
    let dataJson: string | null = null;
    if (normalized.data !== undefined) {
      dataJson = toJson(normalized.data);
      if (dataJson.length > PLAN_STEP_DATA_MAX_BYTES) {
        throw new AgentFlowError(
          "validation",
          `handler ${row.handler}@${row.handler_version} returned data larger than ${PLAN_STEP_DATA_MAX_BYTES} bytes`,
        );
      }
    }
    const now = Date.now();
    this.store.tx(() => {
      this.store.updatePlanStep(runId, waveId, stepId, {
        status: normalized.status,
        passed:
          normalized.passed === undefined ? null : normalized.passed ? 1 : 0,
        data_json: dataJson,
        reason: normalized.reason ?? null,
        error: null,
        finished_at: now,
      });
      this.store.emit({
        runId,
        waveId,
        type: `step.${normalized.status}`,
        data: {
          waveId,
          stepId,
          kind: row.kind,
          handler: row.handler,
          handlerVersion: row.handler_version,
          attemptId,
          ...(normalized.passed === undefined
            ? {}
            : { passed: normalized.passed }),
          ...(normalized.reason === undefined
            ? {}
            : { reason: normalized.reason }),
        },
      });
    });
  }

  /** Mark a ready step that will never run because a dependency failed. */
  private blockPlanStep(
    runId: string,
    waveId: string,
    row: PlanStepRow,
    reason: string,
  ): void {
    this.store.tx(() => {
      this.store.updatePlanStep(runId, waveId, row.step_id, {
        status: "blocked",
        reason,
        finished_at: Date.now(),
      });
      this.store.emit({
        runId,
        waveId,
        type: "step.blocked",
        data: {
          waveId,
          stepId: row.step_id,
          kind: row.kind,
          attemptId: row.attempt_id,
          reason,
        },
      });
    });
  }

  /** A step whose effect is unknown always pauses the run, never replays. */
  private markPlanStepInterrupted(
    runId: string,
    waveId: string,
    stepId: string,
    reason: string,
  ): void {
    const row = this.store.getPlanStepRow(runId, waveId, stepId);
    if (row === undefined) return;
    const now = Date.now();
    const blocker =
      "unknown effect: the step outcome could not be confirmed; review the result before rotating or resuming";
    this.store.tx(() => {
      this.store.updatePlanStep(runId, waveId, stepId, {
        status: "interrupted",
        error: reason,
        finished_at: now,
      });
      this.store.emit({
        runId,
        waveId,
        type: "step.interrupted",
        data: {
          waveId,
          stepId,
          kind: row.kind,
          attemptId: row.attempt_id,
          reason,
        },
      });
      this.store.appendRecovery(runId, {
        daemon: this.generation,
        action: "interrupted",
        reason,
        waveId,
        stepId,
        attemptId: row.attempt_id,
        blocker,
        at: now,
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
      this.store.emit({ runId, waveId, type: "wave.paused" });
      this.store.emit({
        runId,
        type: "run.paused",
        data: { reason: "step_interrupted", waveId, stepId },
      });
    });
  }

  private pauseForPlanStep(
    runId: string,
    waveId: string,
    row: PlanStepRow,
  ): void {
    const now = Date.now();
    const reason = row.error ?? `step ${row.step_id} needs operator attention`;
    this.store.tx(() => {
      this.store.updateWave(runId, waveId, {
        status: "paused",
        finished_at: now,
      });
      this.store.updateRun(runId, {
        status: "paused",
        error: reason,
        updated_at: now,
      });
      this.store.emit({ runId, waveId, type: "wave.paused" });
      this.store.emit({
        runId,
        type: "run.paused",
        data: { reason: "step_paused", waveId, stepId: row.step_id },
      });
    });
  }

  private isPlanStepAdmissionBlocked(runId: string): boolean {
    if (this.closed || this.draining()) return true;
    const run = this.store.getRunRow(runId);
    if (run === undefined) return true;
    if (run.stopped === 1) return true;
    if (run.status === "cancelled" || run.status === "failed") return true;
    if (run.status === "completed" || run.status === "paused") return true;
    return false;
  }

  private async executeWave(runId: string, waveId: string): Promise<void> {
    if (this.store.getWaveRow(runId, waveId)?.hole === 1) return;
    while (!this.closed && !this.draining()) {
      const run = this.store.getRunRow(runId);
      if (
        run === undefined ||
        TERMINAL_RUN.has(run.status) ||
        run.status === "paused" ||
        run.stopped === 1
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
    if (
      agents.some(
        (agent) => agent.status === "pending" || agent.status === "running",
      )
    ) {
      return;
    }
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
    let sessionConfig: TurnRequest["sessionConfiguration"];
    if (sessionId === null || agent.turns === 0) {
      try {
        sessionConfig = await configureSession(
          spec,
          profile,
          this.modules.sessionConfiguration(),
        );
      } catch (error) {
        this.markAgent(agent, "interrupted", {
          reason: `agent configuration failed: ${asAgentFlowError(error).message}`,
        });
        return;
      }
    }
    if (sessionId === null) {
      try {
        if (this.closed || this.isAgentSettlingBlocked(runId, agentId)) return;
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

    // `next_prompt` is the durable strategy follow-up checkpoint. Read it as a
    // provisional prompt only; it is consumed inside the admission transaction
    // so a stop or crash before admission never loses the follow-up.
    let prompt = agent.next_prompt ?? spec.prompt;
    let rateLimitAttempts = 0;

    while (!this.closed) {
      if (this.draining()) return;
      if (this.isAdmissionBlocked(runId, agentId)) {
        this.requeueStrandedFollowUp(runId, agentId);
        return;
      }
      const currentAgent = this.store.getAgentRow(runId, agentId);
      if (currentAgent === undefined) return;
      const currentRun = this.store.getRunRow(runId);
      if (currentRun === undefined) return;

      const group = this.quota.ensure(profile);
      const runAbort = this.getRunAbort(runId);
      // The run ceiling gates admission before the shared group, so a lowered
      // cap never interrupts turns that were already admitted.
      const ceiling = await this.waitForTurnSlot(
        runId,
        group,
        () => this.draining() || this.isAdmissionBlocked(runId, agentId),
        runAbort.signal,
      );
      if (!ceiling.ok) {
        if (ceiling.reason === "exhausted") {
          this.markAgent(currentAgent, "paused", {
            reason: "shared quota is exhausted",
            error: "quota exhausted",
          });
        } else if (ceiling.reason === "missing") {
          this.markAgent(currentAgent, "interrupted", {
            reason: "quota group is missing",
          });
        } else if (ceiling.reason === "stopped") {
          this.requeueStrandedFollowUp(runId, agentId);
          return;
        }
        return;
      }

      const turnId = newId("turn");
      const turnNumber = currentAgent.turns + 1;
      const admissionAgent = this.store.getAgentRow(runId, agentId);
      const session = admissionAgent?.session_id ?? sessionId;
      if (session === null) {
        this.store.releaseQuota(group);
        this.markAgent(currentAgent, "interrupted", {
          reason: "agent has no provider session",
        });
        return;
      }
      // The durable follow-up wins over the in-memory prompt and is cleared in
      // this same transaction as the next admission.
      const turnPrompt = admissionAgent?.next_prompt ?? prompt;

      try {
        this.store.tx(() => {
          this.store.insertTurn({
            id: turnId,
            runId,
            waveId: currentAgent.wave_id,
            agentId,
            number: turnNumber,
            prompt: turnPrompt,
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
      prompt = turnPrompt;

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
        ...(sessionConfig === undefined
          ? {}
          : { sessionConfiguration: sessionConfig }),
        onReceipt: (receipt, nativeSessionId) => {
          if (this.closed) return;
          try {
            const turn = this.store.getTurnRow(turnId);
            if (turn === undefined) return;
            if (turn.state !== "admitted" && turn.state !== "running") return;
            if (
              turn.receipt === receipt &&
              (nativeSessionId === undefined ||
                turn.session_id === nativeSessionId)
            )
              return;
            this.store.tx(() => {
              this.store.updateTurn(turnId, {
                receipt,
                ...(nativeSessionId === undefined
                  ? {}
                  : { session_id: nativeSessionId }),
              });
              if (nativeSessionId !== undefined)
                this.store.updateAgent(runId, agentId, {
                  session_id: nativeSessionId,
                });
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

      if (result.status === "succeeded" && !this.draining()) {
        await this.captureProviderHistory(adapter, profile, session);
        if (this.closed || this.isAgentSettlingBlocked(runId, agentId)) return;
      }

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
          if (this.closed || this.isAgentSettlingBlocked(runId, agentId))
            return;
          if (moduleOutcome !== undefined) {
            if (moduleOutcome === "paused") return;
            prompt = moduleOutcome;
            rateLimitAttempts = 0;
            continue;
          }
        }

        this.stageArtifacts(runId, currentAgent, result.artifacts);
        if (this.isAgentSettlingBlocked(runId, agentId)) return;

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
            if (this.isAgentSettlingBlocked(runId, agentId)) return;
            const failure = asAgentFlowError(error);
            this.markAgent(currentAgent, "failed", {
              reason: `strategy decision failed: ${failure.message}`,
              error: failure.message,
              result: { status: "failed", error: failure.message },
            });
            return;
          }
        }
        if (this.isAgentSettlingBlocked(runId, agentId)) return;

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
      if (
        this.closed ||
        this.isAgentSettlingBlocked(input.runId, input.agentId)
      ) {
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
      this.isAgentSettlingBlocked(input.runId, input.agentId) ||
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
      this.isAgentSettlingBlocked(input.runId, input.agentId) ||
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

  private async captureProviderHistory(
    adapter: ProviderAdapter,
    profile: Profile,
    sessionId: string,
  ): Promise<void> {
    const history = adapter.createHistory?.(profile);
    if (history === undefined || history === "disabled") return;
    await readProviderHistory(
      { id: adapter.id, history },
      new HistoryStore(this.store),
      {
        sessionId,
        maxPages: 4,
        signal: AbortSignal.timeout(2000),
      },
    );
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
    const attemptId = this.store
      .getTurnRows(runId, agent.id)
      .at(-1)?.attempt_id;
    const metadata = this.store.listPlanMetaRows(runId).at(-1);
    const phases =
      metadata === undefined
        ? []
        : (fromJson<RunPlanMetadata | undefined>(metadata.meta_json, undefined)
            ?.phases ?? []);
    const phaseId =
      phases.find((phase) => phase.waveIds.includes(agent.wave_id))?.id ??
      agent.wave_id;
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
      if (declaration.type === "file")
        mkdirSync(this.artifactRoot, { recursive: true, mode: 0o700 });
      this.store.tx(() => {
        const version = this.store.recordArtifactVersion({
          runId,
          declaration,
          raw,
          cwd: spec.cwd,
          origin: {
            agentId: agent.id,
            phaseId,
            ...(attemptId ? { attemptId } : {}),
          },
          options: { root: this.artifactRoot },
        });
        if (version.state === "invalid") {
          prepared.state = "invalid";
          prepared.error = version.version.error;
          delete prepared.path;
        } else if (version.version.storedPath) {
          prepared.path = realpathSync(
            join(this.artifactRoot, version.version.storedPath),
          );
        }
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
            version: version.version.version,
            ...(version.version.digest
              ? { digest: version.version.digest }
              : {}),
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

  // ------------------------------------------------------- operator helpers

  private actionOptions(options: {
    actionId: string;
    actor?: string;
    reason?: string;
  }): OperatorOptions & { actionId: string };
  private actionOptions(options: {
    actionId?: string;
    actor?: string;
    reason?: string;
  }): OperatorOptions;
  private actionOptions(options: {
    actionId?: string;
    actor?: string;
    reason?: string;
  }): OperatorOptions {
    if (!isPlainObject(options)) {
      throw new AgentFlowError(
        "validation",
        "operator options must be an object",
      );
    }
    if (options.actionId !== undefined) {
      if (typeof options.actionId !== "string" || options.actionId === "") {
        throw new AgentFlowError(
          "validation",
          "options.actionId must be a non-empty string",
        );
      }
    }
    if (options.actor !== undefined && typeof options.actor !== "string") {
      throw new AgentFlowError("validation", "options.actor must be a string");
    }
    if (options.reason !== undefined && typeof options.reason !== "string") {
      throw new AgentFlowError("validation", "options.reason must be a string");
    }
    return {
      actor: options.actor ?? OPERATOR_ACTOR,
      ...(options.reason === undefined ? {} : { reason: options.reason }),
      ...(options.actionId === undefined ? {} : { actionId: options.actionId }),
    };
  }

  /**
   * Apply one operator action atomically with its receipt and event. The event
   * carries the receipt id so logs can be correlated to the audited change.
   */
  private persistOperatorAction(
    runId: string,
    actionId: string,
    kind: OperatorActionKind,
    actor: string,
    reason: string | undefined,
    oldValue: unknown,
    newValue: unknown,
    apply: () => void,
  ): void {
    const now = Date.now();
    this.store.withReceipt(actionId, () => {
      this.store.tx(() => {
        apply();
        this.store.insertOperation({
          id: actionId,
          runId,
          kind,
          actor,
          ...(reason === undefined ? {} : { reason }),
          oldValue,
          newValue,
          at: now,
        });
        this.store.emit({
          runId,
          type: `operator.${kind}`,
          origin: { daemon: this.generation, actionId },
          data: { actor, ...(reason === undefined ? {} : { reason }) },
        });
      });
    });
  }

  private requireOperation(id: string, runId: string): OperationReceipt {
    const row = this.store.getOperationRow(id);
    if (row === undefined || row.run_id !== runId) {
      throw new AgentFlowError(
        "internal",
        `operation ${id} was not persisted for run ${runId}`,
      );
    }
    return operationReceipt(row, false, runId);
  }

  /** Failed, and never-admitted blocked, steps eligible for `retryRun`. */
  private retryCandidates(runId: string): RetryCandidate[] {
    const candidates: RetryCandidate[] = [];
    for (const agent of this.store.getAgentRows(runId)) {
      if (agent.status === "failed") {
        const uncertain = agent.blocker !== null;
        candidates.push({
          agentId: agent.id,
          waveId: agent.wave_id,
          status: agent.status,
          kind: "failed",
          eligible: true,
          ...(uncertain ? { blocker: agent.blocker as string } : {}),
        });
        continue;
      }
      if (agent.status === "interrupted") {
        candidates.push({
          agentId: agent.id,
          waveId: agent.wave_id,
          status: agent.status,
          kind: "failed",
          eligible: false,
          blocker:
            agent.blocker ??
            "unknown effect: a native turn may have been admitted before the cut",
        });
        continue;
      }
      if (agent.status === "pending" || agent.status === "paused") {
        const wave = this.store.getWaveRow(runId, agent.wave_id);
        if (wave !== undefined && wave.status === "blocked") {
          candidates.push({
            agentId: agent.id,
            waveId: agent.wave_id,
            status: agent.status,
            kind: "blocked",
            eligible: true,
          });
        }
      }
    }
    return candidates;
  }

  private reopenWave(runId: string, waveId: string): void {
    const wave = this.store.getWaveRow(runId, waveId);
    if (wave === undefined) return;
    if (
      wave.status === "blocked" ||
      wave.status === "failed" ||
      wave.status === "paused"
    ) {
      this.store.updateWave(runId, waveId, {
        status: "pending",
        started_at: null,
        finished_at: null,
      });
    }
  }

  /** Steps completed in the source run whose semantics still match the plan. */
  private retainedResults(
    runId: string,
    plan: RunPlan,
    meta: RunPlanMetadata,
    resolvedById: ReadonlyMap<string, ResolvedAgent>,
  ): Array<{
    agentId: string;
    sessionId: string | null;
    turns: number;
    resultJson: string | null;
    sourceRunId: string;
    sourceRevision: number;
  }> {
    const steps = new Map(meta.steps.map((step) => [step.id, step]));
    const retained: ReturnType<EngineImpl["retainedResults"]> = [];
    for (const wave of plan.waves) {
      for (const spec of wave.agents) {
        const step = steps.get(spec.id);
        if (step === undefined) continue;
        const source = this.store.getAgentRow(runId, spec.id);
        if (source === undefined || source.status !== "succeeded") continue;
        const resolved = resolvedById.get(spec.id);
        const effective = resolved?.spec ?? spec;
        const profile =
          resolved?.profile ??
          fromJson<Profile>(source.profile_json, {
            id: source.profile_id,
            adapter: source.adapter,
            settings: {},
          });
        if (
          source.semantics_digest !== null &&
          source.semantics_digest !== stepSemantics(effective, profile)
        ) {
          continue;
        }
        retained.push({
          agentId: spec.id,
          sessionId: source.session_id,
          turns: source.turns,
          resultJson: source.result_json,
          sourceRunId: runId,
          sourceRevision: this.store.listPlanMetaRows(runId).length,
        });
      }
    }
    return retained;
  }

  /** Structural diff between the source run's persisted work and a new plan. */
  private diffPlan(
    runId: string,
    plan: RunPlan,
    meta: RunPlanMetadata,
    resolvedById: ReadonlyMap<string, ResolvedAgent>,
  ): PlanDiffEntry[] {
    const diff: PlanDiffEntry[] = [];
    const existingWaves = new Map(
      this.store.getWaveRows(runId).map((wave) => [wave.id, wave]),
    );
    const existingAgents = new Map(
      this.store.getAgentRows(runId).map((agent) => [agent.id, agent]),
    );
    const steps = new Map(meta.steps.map((step) => [step.id, step]));
    const seenWaves = new Set<string>();
    const seenAgents = new Set<string>();
    for (const wave of plan.waves) {
      seenWaves.add(wave.id);
      if (!existingWaves.has(wave.id)) {
        diff.push({ change: "added", scope: "wave", id: wave.id, keep: false });
      }
      for (const spec of wave.agents) {
        seenAgents.add(spec.id);
        const step = steps.get(spec.id);
        const agent = existingAgents.get(spec.id);
        if (step === undefined) continue;
        if (agent === undefined) {
          diff.push({
            change: "added",
            scope: "agent",
            id: spec.id,
            keep: false,
          });
          continue;
        }
        const resolved = resolvedById.get(spec.id);
        const effective = resolved?.spec ?? spec;
        const profile =
          resolved?.profile ??
          fromJson<Profile>(agent.profile_json, {
            id: agent.profile_id,
            adapter: agent.adapter,
            settings: {},
          });
        const semantic = stepSemantics(effective, profile);
        const keep =
          agent.status === "succeeded" &&
          (agent.semantics_digest === null ||
            agent.semantics_digest === semantic);
        diff.push({
          change: keep ? "changed" : "changed",
          scope: "agent",
          id: spec.id,
          keep,
        });
      }
    }
    for (const [waveId] of existingWaves) {
      if (!seenWaves.has(waveId)) {
        diff.push({
          change: "removed",
          scope: "wave",
          id: waveId,
          keep: false,
        });
      }
    }
    for (const [agentId] of existingAgents) {
      if (!seenAgents.has(agentId)) {
        diff.push({
          change: "removed",
          scope: "agent",
          id: agentId,
          keep: false,
        });
      }
    }
    return diff;
  }

  private async clearQuotaIfExhausted(runId: string): Promise<void> {
    for (const agent of this.store.getAgentRows(runId)) {
      if (agent.status !== "pending" && agent.status !== "paused") continue;
      const profile = fromJson<Profile>(agent.profile_json, {
        id: agent.profile_id,
        adapter: agent.adapter,
        settings: {},
      });
      try {
        this.store.clearQuotaExhausted(quotaGroupName(profile));
      } catch {
        // Quota clearing is best effort during continuation.
      }
    }
  }

  /**
   * Wait for one free turn slot in this run and the shared quota group. The run
   * ceiling is checked first; a lowered cap simply delays queued admission.
   */
  private async waitForTurnSlot(
    runId: string,
    group: string,
    isStopped: () => boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; reason?: WaitOutcome["reason"] }> {
    while (true) {
      if (isStopped()) return { ok: false, reason: "stopped" };
      if (signal?.aborted) return { ok: false, reason: "cancelled" };
      const run = this.store.getRunRow(runId);
      if (run === undefined) return { ok: false, reason: "stopped" };
      if (
        run.max_concurrent !== null &&
        this.store.countActiveTurns(runId) >= run.max_concurrent
      ) {
        try {
          await sleep(10, signal);
        } catch {
          return { ok: false, reason: "stopped" };
        }
        continue;
      }
      const acquired = await this.quota.acquire(group, isStopped, signal);
      if (!acquired.ok) {
        return {
          ok: false,
          reason: acquired.reason === "cancelled" ? "stopped" : acquired.reason,
        };
      }
      if (isStopped()) {
        this.store.releaseQuota(group);
        return { ok: false, reason: "stopped" };
      }
      const latest = this.store.getRunRow(runId);
      if (
        latest !== undefined &&
        latest.max_concurrent !== null &&
        this.store.countActiveTurns(runId) > latest.max_concurrent
      ) {
        // A concurrent admission used this slot; release it and wait again.
        this.store.releaseQuota(group);
        continue;
      }
      return { ok: true };
    }
  }

  private resolveAgent(
    spec: AgentSpec,
    runProfile: Profile,
    runStrategy: Strategy,
  ): ResolvedAgent {
    // Apply configured defaults once, before persistence. The stored spec is
    // the effective one, so startup recovery never reapplies them.
    const effective = applyAgentDefaults(spec, {
      ...(this.agentDefaults === undefined
        ? {}
        : { agentDefaults: this.agentDefaults }),
      subagents: this.subagents,
      profiles: this.profiles,
      runProfile,
    });
    const profile =
      effective.profile === undefined
        ? runProfile
        : this.profiles.get(effective.profile);
    if (profile === undefined) {
      throw new AgentFlowError(
        "validation",
        `profile ${effective.profile} is not configured`,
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
    const strategyId = effective.strategy ?? runStrategy.id;
    const strategy = this.strategies.get(strategyId);
    if (strategy === undefined) {
      throw new AgentFlowError(
        "validation",
        `strategy ${strategyId} for agent ${spec.id} is not registered`,
      );
    }
    this.quota.ensure(profile);
    return {
      spec: effective,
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

  /**
   * Profile for a plan's run. A plan with no agent step can run without any
   * configured profile: no adapter is resolved, so a handler-only workflow is
   * executable on a daemon that carries no provider configuration. Any named
   * profile, or any agent step, still requires a configured profile.
   */
  private selectRunProfile(
    explicit: string | undefined,
    plan: ValidatedPlan,
  ): Profile | undefined {
    const named = explicit ?? plan.profile;
    if (named !== undefined) return this.profileFor(named);
    if (this.profiles.size > 0) return this.profileFor();
    if (plan.waves.every((wave) => wave.agents.length === 0)) return undefined;
    return this.profileFor();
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

  /**
   * Admission gate. An operator stop, a terminal run, cancellation or a closed
   * engine freezes *future* native work. This is checked only before a new turn
   * is submitted, never after a turn has already resolved, so a stop cannot
   * discard a result the provider already produced.
   */
  private isAdmissionBlocked(runId: string, agentId: string): boolean {
    if (this.closed) return true;
    const run = this.store.getRunRow(runId);
    if (run === undefined) return true;
    if (run.stopped === 1) return true;
    if (run.status === "cancelled" || run.status === "failed") return true;
    if (run.status === "completed" || run.status === "paused") return true;
    const agent = this.store.getAgentRow(runId, agentId);
    if (agent === undefined) return true;
    return agent.status === "cancelled";
  }

  /**
   * Settlement gate. Once a native turn has a known outcome, only a hard stop —
   * process close, run cancellation or supersede — may drop persisting that
   * result. An operator stop is deliberately excluded: it delays admission but
   * lets the already-admitted turn settle so completed work is never lost.
   */
  private isAgentSettlingBlocked(runId: string, agentId: string): boolean {
    if (this.closed) return true;
    const run = this.store.getRunRow(runId);
    if (run === undefined) return true;
    if (run.status === "cancelled" || run.status === "failed") return true;
    const agent = this.store.getAgentRow(runId, agentId);
    if (agent === undefined) return true;
    return agent.status === "cancelled";
  }

  /**
   * Requeue an agent whose last durable turn succeeded while its strategy
   * follow-up is already persisted. The provider effect is known (the turn and
   * its receipt settled), so this is a durable checkpoint, not a replay. The
   * prompt and provider session stay persisted and `next_prompt` is consumed
   * only by the next admission transaction. A persisted operator stop is never
   * cleared here, so it still gates admission through the scheduler.
   */
  private requeueDurableFollowUp(
    runId: string,
    agent: {
      id: string;
      wave_id: string;
      session_id: string | null;
      next_prompt: string | null;
    },
    reason: string,
    eventType: "agent.recovered" | "agent.requeued",
  ): boolean {
    if (agent.session_id === null) return false;
    const nextPrompt = agent.next_prompt;
    if (nextPrompt === null || nextPrompt.trim() === "") return false;
    const last = this.store.getTurnRows(runId, agent.id).at(-1);
    if (last === undefined || last.state !== "succeeded") return false;
    // An admitted or running turn has an unknown effect: never requeue over it.
    if (
      this.store
        .listInflightTurnRows(runId)
        .some((turn) => turn.agent_id === agent.id)
    )
      return false;
    this.store.tx(() => {
      this.store.updateAgent(runId, agent.id, {
        status: "pending",
        error: null,
        started_at: null,
        finished_at: null,
      });
      this.store.emit({
        runId,
        waveId: agent.wave_id,
        agentId: agent.id,
        type: eventType,
        data: { action: "requeued_follow_up", reason },
      });
    });
    return true;
  }

  /**
   * The executeAgent owner found a persisted follow-up while a durable
   * operator stop blocked the next admission. Requeue that known checkpoint so
   * the `running` row is not stranded, without touching the stop itself.
   */
  private requeueStrandedFollowUp(runId: string, agentId: string): void {
    if (this.closed) return;
    if (this.store.getRunRow(runId)?.stopped !== 1) return;
    const agent = this.store.getAgentRow(runId, agentId);
    if (agent === undefined || agent.status !== "running") return;
    this.requeueDurableFollowUp(
      runId,
      agent,
      "operator stopped the run between turns",
      "agent.requeued",
    );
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

    for (const step of this.store.listRunningPlanStepRows()) {
      this.markPlanStepInterrupted(
        step.run_id,
        step.wave_id,
        step.step_id,
        "daemon restarted while the registered handler was in flight",
      );
    }
    const drainInterrupted = this.store.listDrainInterruptedTurnRows(
      DRAIN_OUTCOME_UNKNOWN,
    );
    const inflight = [
      ...this.store.listInflightTurnRows(),
      ...drainInterrupted,
    ];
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
        // The strategy decision was made durable as a nonempty `next_prompt`
        // only after the native turn succeeded, so this is a known checkpoint
        // and the follow-up may be admitted. Without that checkpoint the
        // decision is unknown: keep the hold and never resubmit the turn.
        if (
          this.requeueDurableFollowUp(
            agent.run_id,
            agent,
            "turn succeeded with a persisted strategy follow-up",
            "agent.recovered",
          )
        ) {
          continue;
        }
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

    for (const runId of new Set(drainInterrupted.map((turn) => turn.run_id))) {
      const run = this.store.getRunRow(runId);
      if (
        run?.status !== "paused" ||
        run.stopped === 1 ||
        run.error !== DRAIN_PAUSED_RUN
      )
        continue;
      const unresolved = this.store
        .getAgentRows(runId)
        .some(
          (agent) =>
            agent.status === "interrupted" ||
            agent.status === "paused" ||
            agent.blocker !== null,
        );
      if (!unresolved)
        this.store.updateRun(runId, {
          status: "running",
          error: null,
          updated_at: Date.now(),
        });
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
    const blocker =
      "unknown effect: the provider outcome could not be confirmed after restart; review before retry";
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
        blocker,
        finished_at: now,
      });
      this.recordRecovery(turn, {
        action: "interrupted",
        reason,
        blocker,
        at: now,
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

  /**
   * Persist one recovery observation and mirror it for `recovery(id)`. Recovery
   * evidence survives restarts so an operator can see why a step is held.
   */
  private recordRecovery(
    turn: NonNullable<ReturnType<Store["getTurnRow"]>>,
    entry: {
      action: RecoveryItem["action"];
      reason: string;
      blocker?: string;
      at: number;
    },
  ): void {
    this.store.appendRecovery(turn.run_id, {
      daemon: this.generation,
      action: entry.action,
      reason: entry.reason,
      waveId: turn.wave_id,
      agentId: turn.agent_id,
      ...(turn.attempt_id === null ? {} : { attemptId: turn.attempt_id }),
      ...(entry.blocker === undefined ? {} : { blocker: entry.blocker }),
      at: entry.at,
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
          blocker: null,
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
          blocker: requiresDecision
            ? "decision pending: the native turn completed but its decision was never made; do not replay the turn"
            : null,
          finished_at: now,
        });
        this.recordRecovery(turn, {
          action: "interrupted",
          reason,
          ...(requiresDecision
            ? {
                blocker:
                  "decision pending: the native turn completed but its decision was never made; do not replay the turn",
              }
            : {}),
          at: now,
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

/** Public receipt shape for one persisted operator action row. */
function operationReceipt(
  row: {
    id: string;
    run_id: string;
    kind: string;
    actor: string;
    reason: string | null;
    old_json: string | null;
    new_json: string | null;
    at: number;
  },
  duplicate: boolean,
  runId: string,
): OperationReceipt {
  return {
    id: row.id,
    runId,
    kind: row.kind as OperatorActionKind,
    actor: row.actor,
    ...(row.reason === null ? {} : { reason: row.reason }),
    at: row.at,
    ...(row.old_json === null
      ? {}
      : { oldValue: fromJson<unknown>(row.old_json, undefined) }),
    ...(row.new_json === null
      ? {}
      : { newValue: fromJson<unknown>(row.new_json, undefined) }),
    duplicate,
  };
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
