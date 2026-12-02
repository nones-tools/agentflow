import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../src/client";
import { serve, serveWithEngine } from "../src/server";
import type {
  AmendPreview,
  AmendRunRequest,
  AppendRequest,
  ArtifactOutput,
  Client,
  ContinueRunOptions,
  DrainSummary,
  Engine,
  EngineEvent,
  EventOptions,
  LimitRunOptions,
  LimitsSnapshot,
  MessageSnapshot,
  OperationReceipt,
  PauseRunOptions,
  RecoveryItem,
  ResumeOptions,
  RetryRunOptions,
  RunRequest,
  RunSnapshot,
  SendOptions,
  ServeHandle,
  ServeOptions,
} from "../src/types";

const roots: string[] = [];
const handles: ServeHandle[] = [];
const clients: Client[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) await cleanup();
  }
  for (const client of clients.splice(0)) {
    // A client whose daemon already shut down is closed, not failing.
    await Promise.resolve(client.close()).catch(() => {});
  }
  for (const handle of handles.splice(0)) {
    try {
      await handle.close();
    } catch {
      // Already closed by the test.
    }
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "agentflow-ipc-"));
  roots.push(root);
  return root;
}

function makePrivateDir(path: string): string {
  mkdirSync(path, { mode: 0o700 });
  return path;
}

function snapshot(id: string, status: RunSnapshot["status"]): RunSnapshot {
  return {
    id,
    status,
    strategy: "synthetic",
    adapter: "synthetic",
    sealed: false,
    waves: [],
    agents: [],
    artifacts: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

interface StoredRun {
  id: string;
  status: RunSnapshot["status"];
  cap?: number;
}

/**
 * Synthetic durable state shared by every synthetic engine generation. It is
 * a plain record; no real engine, store or adapter is involved.
 */
class SyntheticState {
  readonly runs = new Map<string, StoredRun>();
  ops: string[] = [];
  receipts: OperationReceipt[] = [];
  drainCalls = 0;

  seed(id: string, status: RunSnapshot["status"], cap?: number): void {
    this.runs.set(id, { id, status, ...(cap === undefined ? {} : { cap }) });
  }

  record(op: string): void {
    this.ops.push(op);
  }
}

/**
 * Synthetic engine covering the durable `Engine` contract, including the
 * lifecycle operator surface. `drain()` is gated so a test can hold it open
 * across the grace window and observe reply ordering.
 */
class SyntheticEngine implements Engine {
  readonly state: SyntheticState;
  hold: CloseGate | undefined;
  drainCalls = 0;
  /** When set, `status()` waits for this holder before answering. */
  /** When set, `drain()` waits for this holder before settling. */
  holdDrain: Promise<void> | undefined;
  onDrainEntered: () => void = () => {};

  constructor(state: SyntheticState) {
    this.state = state;
  }

  async ready(): Promise<void> {}

  async start(request: RunRequest): Promise<RunSnapshot> {
    this.state.record(`start:${request.strategy}`);
    return snapshot(request.id ?? "started", "running");
  }

  runs(): RunSnapshot[] {
    return [...this.state.runs.values()].map((run) =>
      snapshot(run.id, run.status),
    );
  }

  status(id: string): RunSnapshot {
    const run = this.require(id);
    return snapshot(run.id, run.status);
  }

  events(_id: string, _options?: EventOptions): EngineEvent[] {
    return [];
  }

  async append(id: string, _request: AppendRequest): Promise<RunSnapshot> {
    this.state.record(`append:${id}`);
    return this.status(id);
  }

  async send(
    id: string,
    agentId: string,
    _options: SendOptions,
  ): Promise<MessageSnapshot> {
    this.state.record(`send:${id}:${agentId}`);
    return {
      id: `${id}:${agentId}`,
      runId: id,
      agentId,
      delivery: "queue",
      state: "queued",
      createdAt: 0,
      updatedAt: 0,
    };
  }

  async seal(id: string): Promise<RunSnapshot> {
    this.state.record(`seal:${id}`);
    return this.status(id);
  }

  async cancel(id: string): Promise<RunSnapshot> {
    this.state.record(`cancel:${id}`);
    return this.status(id);
  }

  async resume(
    id: string,
    agentId: string,
    _options?: ResumeOptions,
  ): Promise<RunSnapshot> {
    this.state.record(`resume:${id}:${agentId}`);
    return this.status(id);
  }

  async pauseRun(
    id: string,
    options?: PauseRunOptions,
  ): Promise<OperationReceipt> {
    const run = this.require(id);
    this.state.record(`pause:${id}${operatorTail(options)}`);
    run.status = "paused";
    return this.receipt(run.id, "pause", options);
  }

  async continueRun(
    id: string,
    options?: ContinueRunOptions,
  ): Promise<OperationReceipt> {
    const run = this.require(id);
    this.state.record(`continue:${id}${operatorTail(options)}`);
    run.status = "running";
    return this.receipt(run.id, "continue", options);
  }

  async limitRun(
    id: string,
    maxConcurrent: number,
    options?: LimitRunOptions,
  ): Promise<OperationReceipt> {
    const run = this.require(id);
    this.state.record(`limit:${id}:${maxConcurrent}${operatorTail(options)}`);
    const oldValue = run.cap;
    run.cap = maxConcurrent;
    return this.receipt(run.id, "limit", options, oldValue, maxConcurrent);
  }

  async retryRun(
    id: string,
    options?: RetryRunOptions,
  ): Promise<OperationReceipt> {
    const run = this.require(id);
    this.state.record(`retry:${id}:${(options?.steps ?? []).join(",")}`);
    return this.receipt(run.id, "retry", options);
  }

  async amendRun(id: string, request: AmendRunRequest): Promise<AmendPreview> {
    const run = this.require(id);
    this.state.record(`amend:${id}:${request.newRunId ?? "-"}`);
    const applied = request.apply === true;
    if (applied && request.newRunId !== undefined) {
      this.state.seed(request.newRunId, "running");
    }
    return {
      runId: run.id,
      revision: 1,
      applied,
      ...(applied && request.newRunId !== undefined
        ? { successorId: request.newRunId }
        : {}),
      diff: [],
      reused: [],
      invalidated: [],
    };
  }

  async drain(graceMs?: number): Promise<DrainSummary> {
    this.state.drainCalls += 1;
    this.drainCalls += 1;
    this.state.record(`drain:${graceMs ?? "-"}`);
    const startedAt = Date.now();
    const gate = this.holdDrain;
    if (gate !== undefined) {
      this.onDrainEntered();
      await gate;
    }
    const finishedAt = Date.now();
    return {
      id: `drain-${this.drainCalls}`,
      outcome: "complete",
      graceMs: graceMs ?? 0,
      startedAt,
      finishedAt,
      scope: "daemon",
      runIds: [...this.state.runs.keys()],
      settled: 0,
      interrupted: 0,
      closed: true,
    };
  }

  operations(id: string): OperationReceipt[] {
    return this.state.receipts.filter((receipt) => receipt.runId === id);
  }

  recovery(_id: string): RecoveryItem[] {
    return [];
  }

  plan(_id: string) {
    return undefined;
  }

  limits(): LimitsSnapshot {
    return { groups: [], at: 0 };
  }

  output(id: string, artifactId: string): ArtifactOutput {
    this.state.record(`output:${id}:${artifactId}`);
    return { id: artifactId, type: "text", required: false, state: "missing" };
  }

  async close(): Promise<void> {
    // An engine generation that is asked to close without a drain.
    await this.drain();
  }

  private receipt(
    runId: string,
    kind: OperationReceipt["kind"],
    options: PauseRunOptions | undefined,
    oldValue?: unknown,
    newValue?: unknown,
  ): OperationReceipt {
    const receipt: OperationReceipt = {
      id: options?.actionId ?? `${kind}-${runId}-${this.state.receipts.length}`,
      runId,
      kind,
      actor: options?.actor ?? "test",
      ...(options?.reason === undefined ? {} : { reason: options.reason }),
      at: 0,
      ...(oldValue === undefined ? {} : { oldValue }),
      ...(newValue === undefined ? {} : { newValue }),
      duplicate: false,
    };
    this.state.receipts.push(receipt);
    return receipt;
  }

  private require(id: string): StoredRun {
    const run = this.state.runs.get(id);
    if (run === undefined) {
      throw Object.assign(new Error(`run ${id} does not exist`), {
        code: "not_found",
      });
    }
    return run;
  }
}

/** Renders only the operator options that reached the engine. */
function operatorTail(options: PauseRunOptions | undefined): string {
  if (options === undefined) return "";
  const parts = [options.actionId, options.actor, options.reason].filter(
    (part): part is string => part !== undefined,
  );
  return parts.length === 0 ? "" : `|${parts.join("|")}`;
}

async function serveSynthetic(
  options: ServeOptions,
  engine: SyntheticEngine,
): Promise<ServeHandle> {
  const handle = await serveWithEngine(options, () => engine);
  handles.push(handle);
  return handle;
}

function optionsFor(stateDir: string): ServeOptions {
  return { stateDir, profiles: [], adapters: [], strategies: [] };
}

function makeClient(handle: ServeHandle): Client {
  const client = createClient({
    socketPath: handle.socketPath,
    timeoutMs: 5_000,
  });
  clients.push(client);
  return client;
}

/** Holds `drain()` open until released and reports when it was entered. */
function holdDrain(engine: SyntheticEngine): {
  entered: Promise<void>;
  release: () => void;
} {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  engine.holdDrain = release.promise;
  engine.onDrainEntered = () => entered.resolve();
  cleanups.push(() => release.resolve());
  return { entered: entered.promise, release: () => release.resolve() };
}

/** Wraps an engine so it has no lifecycle operator surface at all. */
async function serveWithoutLifecycle(
  options: ServeOptions,
  engine: SyntheticEngine,
): Promise<ServeHandle> {
  // A real older generation has no such methods on any prototype, so the
  // wrapper exposes only the base `Engine` members.
  const base: Engine = {
    ready: () => engine.ready(),
    start: (request) => engine.start(request),
    runs: () => engine.runs(),
    status: (id) => engine.status(id),
    events: (id, eventOptions) => engine.events(id, eventOptions),
    append: (id, request) => engine.append(id, request),
    send: (id, agentId, sendOptions) => engine.send(id, agentId, sendOptions),
    seal: (id) => engine.seal(id),
    cancel: (id) => engine.cancel(id),
    resume: (id, agentId, resumeOptions) =>
      engine.resume(id, agentId, resumeOptions),
    limits: () => engine.limits(),
    output: (id, artifactId) => engine.output(id, artifactId),
    close: () => engine.close(),
  } as unknown as Engine;
  const handle = await serveWithEngine(options, () => base);
  handles.push(handle);
  return handle;
}

describe("lifecycle operator RPC", () => {
  test("wires pause, continue, limit and retry to the engine", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "running");
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      new SyntheticEngine(state),
    );
    const client = makeClient(handle);

    expect((await client.pauseRun("run-1")).kind).toBe("pause");
    expect(state.runs.get("run-1")?.status).toBe("paused");
    expect((await client.continueRun("run-1")).kind).toBe("continue");
    const limited = await client.limitRun("run-1", 3);
    expect(limited).toMatchObject({ kind: "limit", newValue: 3 });
    expect((await client.retryRun("run-1")).kind).toBe("retry");

    expect(state.ops).toEqual([
      "pause:run-1",
      "continue:run-1",
      "limit:run-1:3",
      "retry:run-1:",
    ]);
    expect(state.runs.get("run-1")?.cap).toBe(3);
    expect(await client.operations("run-1")).toHaveLength(4);
    expect(await client.recovery("run-1")).toEqual([]);
  });

  test("forwards shared operator options and retry steps", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "running");
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      new SyntheticEngine(state),
    );
    const client = makeClient(handle);

    const receipt = await client.pauseRun("run-1", {
      actionId: "act-1",
      actor: "operator",
      reason: "maintenance",
    });
    expect(receipt).toMatchObject({
      id: "act-1",
      actor: "operator",
      reason: "maintenance",
    });
    await client.retryRun("run-1", { steps: ["w1", "w2"] });

    expect(state.ops).toEqual([
      "pause:run-1|act-1|operator|maintenance",
      "retry:run-1:w1,w2",
    ]);
  });

  test("forwards amend input, optional newRunId and apply", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "paused");
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      new SyntheticEngine(state),
    );
    const client = makeClient(handle);

    const preview = await client.amendRun("run-1", {
      input: { waves: [] },
      apply: false,
    });
    expect(preview).toMatchObject({ runId: "run-1", applied: false });
    const applied = await client.amendRun("run-1", {
      input: { waves: [{ id: "w" }] },
      newRunId: "run-2",
      apply: true,
    });
    expect(applied).toMatchObject({ applied: true, successorId: "run-2" });
    expect(state.runs.has("run-2")).toBe(true);
    expect(state.ops).toEqual(["amend:run-1:-", "amend:run-1:run-2"]);
  });

  test("rejects invalid operator arguments before any engine call", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "running");
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      new SyntheticEngine(state),
    );
    const client = makeClient(handle);

    await expect(client.limitRun("run-1", 0)).rejects.toMatchObject({
      code: "ipc",
    });
    await expect(client.limitRun("run-1", 1.5)).rejects.toMatchObject({
      code: "ipc",
    });
    await expect(
      client.amendRun("run-1", { input: undefined }),
    ).rejects.toMatchObject({ code: "ipc" });
    await expect(client.pauseRun("")).rejects.toMatchObject({ code: "ipc" });
    await expect(
      client.retryRun("run-1", { steps: [""] }),
    ).rejects.toMatchObject({ code: "ipc" });
    expect(state.ops).toEqual([]);
  });

  test("reports a capability error on an engine without operator actions", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "running");
    const engine = new SyntheticEngine(state);
    const handle = await serveWithoutLifecycle(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      engine,
    );
    const client = makeClient(handle);

    await expect(client.pauseRun("run-1")).rejects.toMatchObject({
      code: "capability",
    });
    // Existing APIs stay callable on the same daemon.
    expect((await client.status("run-1")).id).toBe("run-1");
  });
});

describe("graceful drain", () => {
  test("a drain RPC replies before the socket and lock are released", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const state = new SyntheticState();
    const engine = new SyntheticEngine(state);
    const gate = holdDrain(engine);
    const handle = await serveSynthetic(optionsFor(stateDir), engine);
    const client = makeClient(handle);

    const draining = client.drain({});
    await gate.entered;

    // The engine has not settled: both ownership proofs are still held.
    expect(existsSync(join(stateDir, "daemon.lock"))).toBe(true);
    expect(existsSync(handle.socketPath)).toBe(true);
    await expect(serve(optionsFor(stateDir))).rejects.toMatchObject({
      code: "locked",
    });

    gate.release();
    const report = await draining;
    expect(report).toMatchObject({ outcome: "complete", closed: true });
    expect(state.drainCalls).toBe(1);

    // The reply arrived; the drain then releases both proofs.
    for (const _attempt of Array.from({ length: 100 })) {
      if (!existsSync(join(stateDir, "daemon.lock"))) break;
      await Bun.sleep(5);
    }
    expect(existsSync(join(stateDir, "daemon.lock"))).toBe(false);
    expect(existsSync(handle.socketPath)).toBe(false);
    await handle.close();
  });

  test("read-only progress works during drain and mutations are rejected", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "running");
    const engine = new SyntheticEngine(state);
    const gate = holdDrain(engine);
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      engine,
    );
    const watcher = makeClient(handle);
    const drainer = makeClient(handle);

    const draining = drainer.drain({});
    await gate.entered;

    // A fresh connection can still observe progress, but cannot mutate.
    const observer = createClient({ socketPath: handle.socketPath });
    clients.push(observer);
    expect((await observer.status("run-1")).id).toBe("run-1");
    expect(await observer.runs()).toHaveLength(1);
    expect(await observer.limits()).toEqual({ groups: [], at: 0 });
    await expect(observer.pauseRun("run-1")).rejects.toMatchObject({
      code: "closed",
      data: { draining: true },
    });
    // A mutation on the connection that is polling progress is refused too.
    await expect(
      watcher.send("run-1", "a", { prompt: "hi" }),
    ).rejects.toMatchObject({ code: "closed" });
    expect(state.ops.filter((op) => op.startsWith("send:"))).toEqual([]);
    expect(state.ops.filter((op) => op.startsWith("pause:"))).toEqual([]);

    // A concurrent drain joins the same operation instead of starting another.
    const joiner = makeClient(handle);
    await joiner.runs();
    const joined = joiner.drain({ graceMs: 5_000 });
    await Bun.sleep(20);
    gate.release();
    expect(await joined).toMatchObject({ outcome: "complete" });
    expect(await draining).toMatchObject({ outcome: "complete" });
    expect(state.drainCalls).toBe(1);
    // The daemon has released its socket: no new caller can connect.
    const late = createClient({ socketPath: handle.socketPath });
    clients.push(late);
    await expect(late.runs()).rejects.toMatchObject({ code: "ipc" });
    await handle.close();
  });

  test("the request grace and the configured default reach the engine", async () => {
    const stateDir = makePrivateDir(join(makeRoot(), "state"));
    const explicitState = new SyntheticState();
    const explicitEngine = new SyntheticEngine(explicitState);
    const explicitHandle = await serveSynthetic(
      { ...optionsFor(stateDir), rpc: { drainGraceMs: 250 } },
      explicitEngine,
    );
    const explicit = await makeClient(explicitHandle).drain({ graceMs: 40 });
    expect(explicit.graceMs).toBe(40);
    expect(explicitEngine.state.ops).toEqual(["drain:40"]);
    await explicitHandle.close();
    // A drain that was already requested is joined, never repeated.
    expect(explicitState.drainCalls).toBe(1);

    const defaultState = new SyntheticState();
    const defaultEngine = new SyntheticEngine(defaultState);
    const defaultHandle = await serveSynthetic(
      {
        ...optionsFor(makePrivateDir(join(makeRoot(), "state"))),
        rpc: { drainGraceMs: 250 },
      },
      defaultEngine,
    );
    const withDefault = await defaultHandle.drain();
    expect(withDefault.graceMs).toBe(250);
    expect(defaultState.drainCalls).toBe(1);
    expect(defaultState.ops).toEqual(["drain:250"]);
  });

  test("a read-only reply that was in flight before the drain is not lost", async () => {
    const state = new SyntheticState();
    state.seed("run-1", "running");
    const engine = new SyntheticEngine(state);
    const drainGate = holdDrain(engine);
    let statusEntered: () => void = () => {};
    const statusEnteredPromise = new Promise<void>((resolve) => {
      statusEntered = resolve;
    });
    let releaseStatus: () => void = () => {};
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const readStatus = engine.status.bind(engine);
    const delayedStatus = async (id: string) => {
      statusEntered();
      await statusGate;
      return readStatus(id);
    };
    engine.status = delayedStatus as unknown as SyntheticEngine["status"];
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      engine,
    );
    const client = makeClient(handle);
    const drainer = makeClient(handle);
    const operator = makeClient(handle);

    // Admitted before the drain starts, so it must keep its reply.
    const status = client.status("run-1");
    await statusEnteredPromise;
    const draining = drainer.drain({});
    await drainGate.entered;
    // The drain has started, yet the daemon still serves and mutates nothing.
    await expect(operator.pauseRun("run-1")).rejects.toMatchObject({
      code: "closed",
    });

    drainGate.release();
    releaseStatus();
    expect((await status).id).toBe("run-1");
    expect((await draining).outcome).toBe("complete");
    await handle.close();
  });

  test("a host close drains once and later closes are no-ops", async () => {
    const state = new SyntheticState();
    const engine = new SyntheticEngine(state);
    const handle = await serveSynthetic(
      optionsFor(makePrivateDir(join(makeRoot(), "state"))),
      engine,
    );

    await handle.close();
    expect(state.drainCalls).toBe(1);
    await handle.close();
    expect(state.drainCalls).toBe(1);
  });

  test("rejects an invalid configured drain grace at startup", async () => {
    const stateDir = makePrivateDir(join(makeRoot(), "state"));
    await expect(
      serveWithEngine(
        { ...optionsFor(stateDir), rpc: { drainGraceMs: -1 } },
        () => new SyntheticEngine(new SyntheticState()),
      ),
    ).rejects.toMatchObject({ code: "validation" });
  });
});

describe("across a daemon restart", () => {
  test("a replacement daemon reclaims the same state and serves status", async () => {
    const stateDir = makePrivateDir(join(makeRoot(), "state"));
    const state = new SyntheticState();
    state.seed("run-1", "paused");

    const first = new SyntheticEngine(state);
    const firstHandle = await serveSynthetic(optionsFor(stateDir), first);
    await firstHandle.drain();
    await firstHandle.close();

    // Visible, unchanged state after restart; the pause survives.
    const second = new SyntheticEngine(state);
    const secondHandle = await serveSynthetic(optionsFor(stateDir), second);
    const secondClient = makeClient(secondHandle);
    const runs = await secondClient.runs();
    expect(runs.map((run) => run.id)).toEqual(["run-1"]);
    expect(runs[0]?.status).toBe("paused");
    await secondHandle.close();
  });

  test("a restart is refused while the previous generation still drains", async () => {
    const stateDir = makePrivateDir(join(makeRoot(), "state"));
    const state = new SyntheticState();
    const engine = new SyntheticEngine(state);
    const gate = holdDrain(engine);
    const handle = await serveSynthetic(optionsFor(stateDir), engine);
    const client = makeClient(handle);

    const draining = client.drain({});
    await gate.entered;
    await expect(serve(optionsFor(stateDir))).rejects.toMatchObject({
      code: "locked",
    });

    gate.release();
    await draining;
    await handle.close();

    const replacement = new SyntheticEngine(state);
    const replacementHandle = await serveSynthetic(
      optionsFor(stateDir),
      replacement,
    );
    const replacementClient = makeClient(replacementHandle);
    expect(await replacementClient.runs()).toEqual([]);
    await replacementHandle.close();
  });
});
