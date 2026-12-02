import { mkdir, rename } from "node:fs/promises";
import path from "node:path";

export type JsonRecord = Record<string, unknown>;

export class FakeRuntimeError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FakeRuntimeError";
    this.code = code;
  }
}

type StoredArtifact = {
  declaration: JsonRecord;
  value: unknown;
};

type StoredRun = {
  id: string;
  strategy: string;
  status: string;
  sealed: boolean;
  createdAt: number;
  waves: JsonRecord[];
  agents: Record<string, JsonRecord>;
  artifacts: Record<string, StoredArtifact>;
  events: JsonRecord[];
  goal?: JsonRecord;
};

type StoredState = {
  sequence: number;
  nextRun: number;
  runs: Record<string, StoredRun>;
};

const EPOCH = 1_700_000_000_000;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyState(): StoredState {
  return { sequence: 0, nextRun: 1, runs: {} };
}

function normalizePlan(request: JsonRecord): {
  waves: JsonRecord[];
  artifacts: JsonRecord[];
} {
  const input = isRecord(request.input) ? request.input : request;
  return {
    waves: Array.isArray(input.waves) ? input.waves.filter(isRecord) : [],
    artifacts: Array.isArray(input.artifacts)
      ? input.artifacts.filter(isRecord)
      : [],
  };
}

function artifactValue(declaration: JsonRecord, run: StoredRun): unknown {
  const id = typeof declaration.id === "string" ? declaration.id : "artifact";
  if (declaration.type === "text") {
    return `fixture text artifact: ${id} for ${run.id}`;
  }
  if (declaration.type === "file") {
    return {
      path: `${id}.txt`,
      content: `fixture file artifact: ${id} for ${run.id}`,
    };
  }
  return {
    kind: "fixture-artifact",
    id,
    runId: run.id,
    waveIds: run.waves.map((wave) => wave.id),
  };
}

function goalSnapshot(request: JsonRecord): JsonRecord {
  const input = isRecord(request.input) ? request.input : {};
  const goal = typeof input.goal === "string" ? input.goal : "synthetic goal";
  return {
    decision: "reached",
    turns: 2,
    verifier: {
      name:
        typeof input.verifier === "string"
          ? input.verifier
          : "synthetic-verifier",
      passed: true,
    },
    text: `goal reached: ${goal}`,
    sessionId: "session-goal-1",
  };
}

export function publicRun(run: StoredRun): JsonRecord {
  return {
    id: run.id,
    strategy: run.strategy,
    status: run.status,
    sealed: run.sealed,
    createdAt: run.createdAt,
    waves: run.waves,
    agents: run.agents,
    artifacts: Object.fromEntries(
      Object.entries(run.artifacts).map(([id, artifact]) => [
        id,
        artifact.value,
      ]),
    ),
    goal: run.goal,
    eventCursor: run.events.length ? run.events[run.events.length - 1].seq : 0,
  };
}

/**
 * Deterministic in-process stand-in for the AgentFlow engine/CLI state layer.
 * It is deliberately small: it models just enough of the contract to exercise
 * workflow loading, same-run append, status/attach, goal decisions and output.
 */
export class FakeRuntime {
  stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  private stateFile(): string {
    return path.join(this.stateDir, "state.json");
  }

  private async load(): Promise<StoredState> {
    try {
      const parsed = await Bun.file(this.stateFile()).json();
      return isRecord(parsed) ? (parsed as StoredState) : emptyState();
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return emptyState();
      }
      throw error;
    }
  }

  private async save(state: StoredState): Promise<void> {
    await mkdir(path.join(this.stateDir, "runs"), { recursive: true });
    const file = this.stateFile();
    const temporary = `${file}.${process.pid}.tmp`;
    await Bun.write(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      createPath: false,
    });
    await rename(temporary, file);
  }

  private bump(state: StoredState): number {
    state.sequence += 1;
    return state.sequence;
  }

  private event(
    state: StoredState,
    run: StoredRun,
    type: string,
    data: JsonRecord = {},
  ): void {
    const seq = this.bump(state);
    run.events.push({
      ...data,
      seq,
      type,
      runId: run.id,
      at: EPOCH + seq,
    });
  }

  private requireRun(state: StoredState, runId: string): StoredRun {
    const run = state.runs[runId];
    if (!run) {
      throw new FakeRuntimeError(
        "RUN_NOT_FOUND",
        `run ${runId} does not exist`,
      );
    }
    return run;
  }

  private materializeWave(
    state: StoredState,
    run: StoredRun,
    planWave: JsonRecord,
  ): JsonRecord {
    const waveId =
      typeof planWave.id === "string"
        ? planWave.id
        : `wave-${run.waves.length + 1}`;

    this.event(state, run, "wave.started", { waveId });

    const planAgents = Array.isArray(planWave.agents)
      ? planWave.agents.filter(isRecord)
      : [];
    const agents = planAgents.map((agent, index) => {
      const agentId =
        typeof agent.id === "string"
          ? agent.id
          : `${waveId}-agent-${index + 1}`;
      const sessionId = `session-${run.id}-${agentId}`;
      run.agents[agentId] = {
        id: agentId,
        waveId,
        sessionId,
        status: "succeeded",
      };
      this.event(state, run, "agent.started", { waveId, agentId, sessionId });
      this.event(state, run, "turn.started", {
        waveId,
        agentId,
        sessionId,
        turnId: `${run.id}-${agentId}-turn-1`,
      });
      this.event(state, run, "turn.completed", {
        waveId,
        agentId,
        sessionId,
        status: "succeeded",
        receipt: `receipt-${agentId}`,
      });
      this.event(state, run, "agent.completed", {
        waveId,
        agentId,
        status: "succeeded",
      });
      return { ...agent, id: agentId, status: "succeeded" };
    });

    const wave = { ...planWave, id: waveId, status: "completed", agents };
    run.waves.push(wave);
    this.event(state, run, "wave.completed", { waveId, status: "completed" });
    return wave;
  }

  async start(request: JsonRecord = {}): Promise<JsonRecord> {
    const state = await this.load();
    const id = `run-${state.nextRun}`;
    state.nextRun += 1;

    const strategy =
      typeof request.strategy === "string" ? request.strategy : "workflow";
    const plan = normalizePlan(request);
    const seq = this.bump(state);
    const run: StoredRun = {
      id,
      strategy,
      status: "idle",
      sealed: false,
      createdAt: EPOCH + seq,
      waves: [],
      agents: {},
      artifacts: {},
      events: [],
    };

    this.event(state, run, "run.started", { strategy });

    for (const wave of plan.waves) {
      this.materializeWave(state, run, wave);
    }

    if (strategy === "goal") {
      const input = isRecord(request.input) ? request.input : {};
      const agent = isRecord(input.agent) ? input.agent : { id: "goal-agent" };
      if (run.waves.length === 0) {
        this.materializeWave(state, run, { id: "goal-wave", agents: [agent] });
      }
      run.goal = goalSnapshot(request);
      this.event(state, run, "goal.turn", { turn: 1, decision: "continue" });
      this.event(state, run, "goal.turn", { turn: 2, decision: "reached" });
      this.event(state, run, "goal.reached", {
        decision: run.goal.decision,
        turns: run.goal.turns,
        verifier: run.goal.verifier,
      });
    }

    for (const declaration of plan.artifacts) {
      const artifactId =
        typeof declaration.id === "string"
          ? declaration.id
          : `artifact-${Object.keys(run.artifacts).length + 1}`;
      run.artifacts[artifactId] = {
        declaration,
        value: artifactValue({ ...declaration, id: artifactId }, run),
      };
    }

    run.status = run.waves.length > 0 ? "completed" : "idle";
    this.event(state, run, "run.completed", { status: run.status });

    state.runs[id] = run;
    await this.save(state);
    return publicRun(run);
  }

  async append(runId: string, input: JsonRecord = {}): Promise<JsonRecord> {
    const state = await this.load();
    const run = this.requireRun(state, runId);
    if (run.sealed) {
      throw new FakeRuntimeError("RUN_SEALED", `run ${runId} is sealed`);
    }

    const waves = Array.isArray(input.waves)
      ? input.waves.filter(isRecord)
      : [];
    if (waves.length === 0) {
      throw new FakeRuntimeError(
        "INVALID_APPEND",
        "append requires at least one wave",
      );
    }
    for (const wave of waves) {
      if (
        typeof wave.id === "string" &&
        run.waves.some((existing) => existing.id === wave.id)
      ) {
        throw new FakeRuntimeError(
          "WAVE_IMMUTABLE",
          `wave ${wave.id} already exists`,
        );
      }
    }

    this.event(state, run, "run.appended", {
      waveIds: waves.map((wave) =>
        typeof wave.id === "string" ? wave.id : null,
      ),
    });
    for (const wave of waves) {
      this.materializeWave(state, run, wave);
    }
    run.status = "completed";
    this.event(state, run, "run.completed", { status: run.status });

    await this.save(state);
    return publicRun(run);
  }

  async status(runId: string): Promise<JsonRecord> {
    const state = await this.load();
    return publicRun(this.requireRun(state, runId));
  }

  async listRuns(): Promise<JsonRecord[]> {
    const state = await this.load();
    return Object.values(state.runs).map(publicRun);
  }

  async attach(
    runId: string,
    options: { after?: number } = {},
  ): Promise<JsonRecord> {
    const state = await this.load();
    const run = this.requireRun(state, runId);
    const after = Number(options.after ?? 0);
    const events = run.events.filter((event) => Number(event.seq) > after);
    return {
      run: publicRun(run),
      events,
      cursor: events.length ? Number(events[events.length - 1].seq) : after,
    };
  }

  async events(
    runId: string,
    options: { after?: number } = {},
  ): Promise<JsonRecord[]> {
    const attached = await this.attach(runId, options);
    return attached.events as JsonRecord[];
  }

  async seal(runId: string): Promise<JsonRecord> {
    const state = await this.load();
    const run = this.requireRun(state, runId);
    run.sealed = true;
    this.event(state, run, "run.sealed", {});
    await this.save(state);
    return publicRun(run);
  }

  async send(
    runId: string,
    agentId: string,
    message: JsonRecord = {},
  ): Promise<JsonRecord> {
    const state = await this.load();
    const run = this.requireRun(state, runId);
    const receipt = `receipt-${run.id}-${agentId}-${this.bump(state)}`;
    this.event(state, run, "message.queued", {
      agentId,
      receipt,
      delivery:
        typeof message.delivery === "string" ? message.delivery : "queue",
    });
    await this.save(state);
    return { receipt, runId, agentId, queued: true };
  }

  async waitWave(runId: string, waveId: string): Promise<JsonRecord> {
    const state = await this.load();
    const run = this.requireRun(state, runId);
    const wave = run.waves.find((candidate) => candidate.id === waveId);
    if (!wave) {
      throw new FakeRuntimeError(
        "WAVE_NOT_FOUND",
        `wave ${waveId} does not exist on ${runId}`,
      );
    }
    return wave;
  }

  async output(runId: string, artifactId: string): Promise<unknown> {
    const state = await this.load();
    const run = this.requireRun(state, runId);
    const artifact = run.artifacts[artifactId];
    if (!artifact) {
      throw new FakeRuntimeError(
        "ARTIFACT_NOT_FOUND",
        `artifact ${artifactId} does not exist on ${runId}`,
      );
    }
    return artifact.value;
  }
}

export function createFacade(runtime: FakeRuntime) {
  return {
    start: (request: JsonRecord) => runtime.start(request),
    append: (runId: string, input: JsonRecord) => runtime.append(runId, input),
    status: (runId: string) => runtime.status(runId),
    listRuns: () => runtime.listRuns(),
    attach: (runId: string, options?: { after?: number }) =>
      runtime.attach(runId, options),
    events: (runId: string, options?: { after?: number }) =>
      runtime.events(runId, options),
    seal: (runId: string) => runtime.seal(runId),
    send: (runId: string, agentId: string, message: JsonRecord) =>
      runtime.send(runId, agentId, message),
    waitWave: (runId: string, waveId: string) =>
      runtime.waitWave(runId, waveId),
    output: (runId: string, artifactId: string) =>
      runtime.output(runId, artifactId),
  };
}
