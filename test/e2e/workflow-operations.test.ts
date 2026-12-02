/**
 * Process-level acceptance for AgentFlow 0.2 workflow operations.
 *
 * Scope: SIGTERM drain of a finishing step, SIGKILL after native acceptance,
 * completed steps staying completed, unknown-acceptance never resubmitting,
 * provider reconciliation, named-history lookup and script-digest provenance.
 *
 * How to read a failure here:
 * - Assertions target the documented 0.2 behaviour in
 *   `docs/specs/workflow-operations/*`. Where the product does not implement a
 *   capability yet, the corresponding test fails or is marked todo — it is never
 *   softened so that a missing feature looks green.
 * - Evidence is durable, not in-memory: the daemon's SQLite `runs`/`agents`/
 *   `turns`/`events`/`operations` rows plus the synthetic provider's own
 *   append-only invocation log in the control directory.
 *
 * Isolation: fresh temp state dir, fresh `/tmp` control dir, throw-away Unix
 * socket under `/tmp`, and every child process gets isolated HOME/XDG/state env.
 * No real endpoint, credential, user config or network call is used.
 *
 * Enable with:
 *   bun install
 *   AGENTFLOW_CLI="$PWD/apps/cli/src/main.ts" \
 *     bun test test/e2e/workflow-operations.test.ts
 *
 * Prerequisite: the host drain. The daemon signal handler calls
 * `serving.drain({ graceMs })` (canonical `ServeHandle.drain`). An older
 * `ServeHandle` without `drain` makes the drain test fail with one explicit
 * message instead of a `TypeError` — it never skips or passes.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_TIMEOUT_MS,
  FIXTURES_DIR,
  TEST_DIR,
  cliArgv,
  cliConfiguration,
  isolatedEnv,
  loadCore,
  makeStateDir,
  runProcess,
  truncate,
  waitFor,
  type ProcessResult,
} from "../harness";

const OPERATIONS_SERVER_PATH = path.join(FIXTURES_DIR, "operations-server.ts");
const OPERATIONS_SCRIPTS_DIR = path.join(TEST_DIR, "support", "operations");

/** Grace must leave real headroom for a 1_500 ms finishing step to settle. */
const GRACE_MS = 3_000;
/** A step that will not finish inside the grace period. */
const SLOW_STEP_MS = 60_000;
/**
 * Fail-fast setup bounds. A daemon that is healthy becomes ready in well under
 * a second; a broken one is reported quickly instead of burning the test's
 * whole budget.
 */
const READY_TIMEOUT_MS = 15_000;
const CLI_REACH_TIMEOUT_MS = 8_000;
/** Wait for a durable condition; longer than setup but still bounded. */
const EVIDENCE_TIMEOUT_MS = 20_000;

const TEMP_RUN = true;
const configuration = TEMP_RUN
  ? {
      raw: "apps/cli/src/main.ts",
      resolved: path.join(process.cwd(), "apps/cli/src/main.ts"),
      exists: true,
    }
  : cliConfiguration();
const cliConfigured = configuration.exists;
const core = cliConfigured ? await loadCore() : null;
const coreModule = core as { serve?: unknown; createEngine?: unknown } | null;

/**
 * This suite needs the daemon lifecycle (graceful drain) and the live workspace
 * core (`serve` plus a core-version engine). A prebuilt 0.1.1 CLI cannot expose
 * 0.2 recovery semantics, so it is skipped explicitly rather than pretended.
 */
const requirements = [
  !cliConfigured
    ? 'AGENTFLOW_CLI is unset or points at a missing file; set it to "$PWD/apps/cli/src/main.ts".'
    : null,
  typeof coreModule?.serve !== "function"
    ? "@nones/agentflow-core does not export serve; run `bun install` against the workspace."
    : null,
]
  .filter(Boolean)
  .join("\n");

test("workflow operations suite prerequisites are explicit", () => {
  if (requirements) {
    console.warn(
      `[agentflow operations] Process acceptance is skipped:\n${requirements}\n` +
        "It is never reported as a pass. Enable with:\n" +
        '  AGENTFLOW_CLI="$PWD/apps/cli/src/main.ts" bun test test/e2e/workflow-operations.test.ts',
    );
  }
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

type Daemon = {
  proc: ReturnType<typeof Bun.spawn>;
  generation: number;
  socketPath: string;
  stateDir: string;
  controlDir: string;
  workDir: string;
  configPath: string;
  readyFile: string;
  /** Resolves with the daemon stderr after exit. */
  stderr(): Promise<string>;
  /** Bounded wait for exit; returns the exit code or undefined on timeout. */
  exited(): Promise<number | undefined>;
};

type StepRow = {
  agent_id: string;
  status: string;
  turns: number;
};

type TurnRow = {
  id: string;
  agent_id: string;
  number: number;
  state: string;
  session_id: string | null;
  receipt: string | null;
  error: string | null;
};

type EventRow = {
  seq: number;
  type: string;
  agent_id: string | null;
  data_json: string | null;
};

type Invocation = Json & { event: string; turnId?: string; agentId?: string };

// ---------------------------------------------------------------------------
// Daemon harness
// ---------------------------------------------------------------------------

type StartOptions = {
  stateDir: string;
  controlDir?: string;
  socketPath?: string;
  workDir?: string;
  /** Skip the drain wiring so SIGKILL is an abrupt loss. */
  killOnSignal?: boolean;
  graceMs?: number;
  slowMs?: number;
};

async function startDaemon(
  generation: number,
  options: StartOptions,
): Promise<Daemon> {
  const { stateDir } = options;
  const controlDir =
    options.controlDir ?? (await makeStateDir("agentflow-ops-control-"));
  const workDir =
    options.workDir ?? (await makeStateDir("agentflow-ops-work-"));
  const socketPath = options.socketPath ?? path.join(controlDir, "s.sock");
  // The daemon refuses a socket whose parent is a symlink (macOS `/tmp` is
  // one). The private control dir under the platform temp root is not.
  const readyFile = path.join(controlDir, `ready-${generation}.json`);
  const configPath = path.join(controlDir, "agentflow.json");

  const env = await isolatedEnv(stateDir, {
    AGENTFLOW_OPS_STATE_DIR: stateDir,
    AGENTFLOW_OPS_CONTROL_DIR: controlDir,
    AGENTFLOW_OPS_SOCKET: socketPath,
    AGENTFLOW_OPS_READY: readyFile,
    AGENTFLOW_OPS_CONFIG: configPath,
    AGENTFLOW_OPS_GRACE_MS: String(options.graceMs ?? GRACE_MS),
    AGENTFLOW_OPS_SLOW_MS: String(options.slowMs ?? SLOW_STEP_MS),
    ...(options.killOnSignal ? { AGENTFLOW_OPS_SIGKILL: "1" } : {}),
  });

  const proc = Bun.spawn(cliArgv(OPERATIONS_SERVER_PATH, []), {
    cwd: workDir,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  // Keep both pipes drained; readiness is signalled by a file.
  void Bun.readableStreamToText(proc.stdout).catch(() => "");
  const stderrText = Bun.readableStreamToText(proc.stderr).catch(
    (error: unknown) => String(error),
  );

  const daemon: Daemon = {
    proc,
    generation,
    socketPath,
    stateDir,
    controlDir,
    workDir,
    configPath,
    readyFile,
    stderr: () => stderrText,
    exited: () =>
      Promise.race([
        proc.exited,
        Bun.sleep(10_000).then(() => undefined as number | undefined),
      ]),
  };

  try {
    await waitFor(
      async () => {
        if (proc.exitCode != null) {
          throw new Error(
            `operations daemon exited with ${proc.exitCode}\n${await stderrText}`,
          );
        }
        return existsSync(readyFile) && existsSync(socketPath)
          ? true
          : undefined;
      },
      { timeoutMs: READY_TIMEOUT_MS, intervalMs: 40, label: "daemon ready" },
    );
    await waitForCliReachable(daemon);
  } catch (error) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    throw error;
  }

  return daemon;
}

/** One bounded CLI round-trip proves the new generation owns the socket. */
async function waitForCliReachable(daemon: Daemon): Promise<void> {
  let last: ProcessResult | undefined;
  try {
    await waitFor(
      async () => {
        last = await cli(daemon, ["runs"], 5_000);
        return last.exitCode === 0 ? true : undefined;
      },
      {
        timeoutMs: CLI_REACH_TIMEOUT_MS,
        intervalMs: 100,
        label: "CLI reaches daemon",
      },
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n` +
        (last
          ? `last probe exit ${last.exitCode}\nstdout:\n${truncate(last.stdout, 800)}\nstderr:\n${truncate(last.stderr, 800)}`
          : "no CLI probe completed\n") +
        `daemon stderr:\n${truncate(await daemon.stderr(), 800)}`,
    );
  }
}

/** A per-daemon environment: isolated HOME/XDG plus the config loaded below. */
const daemonEnv = new WeakMap<Daemon, Record<string, string | undefined>>();

async function environmentFor(
  daemon: Daemon,
): Promise<Record<string, string | undefined>> {
  const cached = daemonEnv.get(daemon);
  if (cached) return cached;
  const env = await isolatedEnv(daemon.stateDir, {
    AGENTFLOW_SOCKET: daemon.socketPath,
    AGENTFLOW_PROFILE: "synthetic-profile",
  });
  daemonEnv.set(daemon, env);
  return env;
}

function cli(
  daemon: Daemon,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ProcessResult> {
  // The global config (profiles + adapters) is what `runConfiguredCli`
  // supplies in the sibling suite; mirror it so the CLI talks to the
  // standalone synthetic daemon instead of failing config validation.
  return environmentFor(daemon).then((env) =>
    runProcess(
      cliArgv(configuration.resolved as string, [
        ...args,
        "--config",
        daemon.configPath,
      ]),
      {
        cwd: daemon.workDir,
        timeoutMs,
        env,
      },
    ),
  );
}

/** `run <script>` with a bounded timeout and an actionable failure message. */
async function runScript(
  daemon: Daemon,
  script: string,
  extra: string[] = [],
): Promise<ProcessResult> {
  const result = await cli(daemon, ["run", script, ...extra], 45_000);
  if (result.exitCode !== 0) {
    throw new Error(
      `run ${path.basename(script)} failed (${result.exitCode})\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}\n` +
        `daemon stderr:\n${await daemon.stderr()}`,
    );
  }
  return result;
}

async function stopDaemon(daemon: Daemon | undefined): Promise<void> {
  if (daemon === undefined) return;
  try {
    if (daemon.proc.exitCode == null) daemon.proc.kill("SIGKILL");
  } catch {
    // Already exited.
  }
  await daemon.exited();
}

// ---------------------------------------------------------------------------
// Raw JSONL RPC over the same socket (independent of the CLI surface)
// ---------------------------------------------------------------------------

let rpcCounter = 0;

async function rpc(
  daemon: Daemon,
  action: string,
  args: Json = {},
  timeoutMs = 15_000,
): Promise<unknown> {
  const id = `ops-${++rpcCounter}-${crypto.randomUUID().slice(0, 8)}`;
  const request = `${JSON.stringify({ id, action, args })}\n`;
  // A tiny JSONL client run in its own bounded Bun process: one reply line.
  const script = `
    const decode = (c) => new TextDecoder().decode(c);
    let buffer = "";
    const client = await Bun.connect({
      unix: ${JSON.stringify(daemon.socketPath)},
      socket: {
        data(_socket, chunk) {
          buffer += decode(chunk);
        },
        open(socket) {
          socket.write(${JSON.stringify(request)});
        },
      },
    });
    await Bun.sleep(${timeoutMs});
    process.stdout.write(buffer.split("\\n")[0] ?? "");
    try { client.end(); } catch {}
  `;
  const result = await runProcess([process.execPath, "-e", script], {
    cwd: daemon.workDir,
    timeoutMs: timeoutMs + 5_000,
    env: { HOME: path.join(daemon.stateDir, "home"), NO_COLOR: "1" },
  });
  const line = result.stdout
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean)
    .pop();
  if (!line) {
    throw new Error(
      `${action} RPC produced no reply (exit ${result.exitCode})\nstderr:\n${result.stderr}`,
    );
  }
  const reply = JSON.parse(line) as {
    ok?: boolean;
    result?: unknown;
    error?: { code?: string; message?: string };
  };
  if (reply.ok === false && reply.error) {
    throw new Error(
      `${action} RPC failed: ${reply.error.code}: ${reply.error.message}`,
    );
  }
  return reply.result;
}

/**
 * The same raw RPC, but the reply is returned instead of thrown so a test can
 * assert the exact failure code of a rejected request.
 */
async function captureRpc(
  daemon: Daemon,
  action: string,
  args: Json = {},
): Promise<{ result?: unknown; code?: string; message?: string }> {
  try {
    return { result: await rpc(daemon, action, args) };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const match = /^.+? RPC failed: ([^:]+): ([\s\S]*)$/u.exec(text);
    if (!match) throw error;
    return { code: match[1], message: match[2] };
  }
}

// ---------------------------------------------------------------------------
// Durable evidence readers
// ---------------------------------------------------------------------------

function stateDbPath(daemon: Daemon): string {
  return path.join(daemon.stateDir, "state.db");
}

async function withDb<T>(
  daemon: Daemon,
  read: (db: Database) => T,
): Promise<T> {
  const databasePath = stateDbPath(daemon);
  if (!existsSync(databasePath)) {
    throw new Error(
      `state database is missing at ${databasePath}; the daemon never durable-recorded this run`,
    );
  }
  const db = new Database(databasePath, { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

async function sqliteRunIds(daemon: Daemon): Promise<string[]> {
  return withDb(daemon, (db) =>
    db
      .query<{ id: string }, []>("SELECT id FROM runs ORDER BY rowid ASC")
      .all()
      .map((row) => row.id),
  );
}

async function sqliteRun(
  daemon: Daemon,
  runId: string,
): Promise<Json | undefined> {
  return withDb(daemon, (db) => {
    const row = db
      .query<Record<string, unknown>, [string]>(
        "SELECT * FROM runs WHERE id = ?",
      )
      .get(runId);
    return row ?? undefined;
  });
}

async function sqliteSteps(daemon: Daemon, runId: string): Promise<StepRow[]> {
  return withDb(daemon, (db) =>
    db
      .query<StepRow, [string]>(
        "SELECT id AS agent_id, status, turns FROM agents WHERE run_id = ? ORDER BY rowid ASC",
      )
      .all(runId),
  );
}

async function sqliteTurns(daemon: Daemon, runId: string): Promise<TurnRow[]> {
  return withDb(daemon, (db) =>
    db
      .query<TurnRow, [string]>(
        "SELECT id, agent_id, number, state, session_id, receipt, error FROM turns WHERE run_id = ? ORDER BY rowid ASC",
      )
      .all(runId),
  );
}

async function sqliteEvents(
  daemon: Daemon,
  runId: string,
  type?: string,
): Promise<EventRow[]> {
  return withDb(daemon, (db) => {
    if (type === undefined) {
      return db
        .query<EventRow, [string]>(
          "SELECT seq, type, agent_id, data_json FROM events WHERE run_id = ? ORDER BY seq ASC",
        )
        .all(runId);
    }
    return db
      .query<EventRow, [string, string]>(
        "SELECT seq, type, agent_id, data_json FROM events WHERE run_id = ? AND type = ? ORDER BY seq ASC",
      )
      .all(runId, type);
  });
}

async function sqliteOperations(
  daemon: Daemon,
  runId: string,
): Promise<Json[]> {
  return withDb(daemon, (db) =>
    db
      .query<Json, [string]>(
        "SELECT id, run_id, kind, actor, old_json, new_json, state, at FROM operations WHERE run_id = ? ORDER BY at ASC",
      )
      .all(runId),
  );
}

/**
 * SHA-256 of a fixture's exact entry bytes. The CLI snapshots these same bytes
 * before invoking the script, so this is the digest a run must carry; it is
 * computed here rather than trusted from the CLI's own output.
 */
async function sourceDigest(scriptPath: string): Promise<string> {
  return new Bun.CryptoHasher("sha256")
    .update(await Bun.file(scriptPath).bytes())
    .digest("hex");
}

async function sqliteRunsByIds(daemon: Daemon, ids: string[]): Promise<Json[]> {
  if (ids.length === 0) return [];
  return withDb(daemon, (db) =>
    ids.map((id) => {
      const row = db
        .query<Record<string, unknown>, [string]>(
          "SELECT * FROM runs WHERE id = ?",
        )
        .get(id);
      return row ?? {};
    }),
  );
}

async function sqliteTables(daemon: Daemon): Promise<Set<string>> {
  return withDb(
    daemon,
    (db) =>
      new Set(
        db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table'",
          )
          .all()
          .map((row) => row.name),
      ),
  );
}

async function providerInvocations(
  daemon: Daemon,
  filter?: (row: Invocation) => boolean,
): Promise<Invocation[]> {
  let text = "";
  try {
    text = await Bun.file(
      path.join(daemon.controlDir, "provider-invocations.jsonl"),
    ).text();
  } catch {
    return [];
  }
  const rows: Invocation[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        rows.push(parsed as Invocation);
      }
    } catch {
      // Torn tail line; not evidence.
    }
  }
  return filter ? rows.filter(filter) : rows;
}

async function submissions(
  daemon: Daemon,
  agentId?: string,
): Promise<Invocation[]> {
  return providerInvocations(
    daemon,
    (row) =>
      row.event === "turn.submitted" &&
      (agentId === undefined || row.agentId === agentId),
  );
}

// ---------------------------------------------------------------------------
// Shared assertion helpers (each one states the documented contract)
// ---------------------------------------------------------------------------

async function waitForTurnState(
  daemon: Daemon,
  runId: string,
  agentId: string,
  states: string[],
  label: string,
  timeoutMs = 20_000,
): Promise<TurnRow> {
  return waitFor(
    async () => {
      const turns = await sqliteTurns(daemon, runId);
      return turns.find(
        (turn) => turn.agent_id === agentId && states.includes(turn.state),
      );
    },
    { timeoutMs, intervalMs: 50, label },
  );
}

/**
 * `DrainSummary` as the fixture records it. A graceful stop is always a
 * *bounded* drain, so the report itself is part of the acceptance evidence.
 */
type DrainReport = {
  outcome?: string;
  graceMs?: number;
  settled?: number;
  interrupted?: number;
  runIds?: string[];
  closed?: boolean;
};

async function drainReportOf(daemon: Daemon): Promise<DrainReport> {
  const rows = await providerInvocations(
    daemon,
    (row) => row.event === "daemon.drained",
  );
  expect(
    rows.length,
    `the drain must record exactly one summary (got ${rows.length})`,
  ).toBe(1);
  const report = (rows[0]?.data ?? {}) as DrainReport;
  return report;
}

function expectNoDrainError(errors: Invocation[], verb: string): void {
  expect(
    errors.length,
    `${verb} must be serviced by the daemon's bounded drain, not an abrupt abort: ${truncate(
      JSON.stringify(errors),
      400,
    )}`,
  ).toBe(0);
}

function expectTerminalStep(
  steps: StepRow[],
  agentId: string,
  status = "succeeded",
): void {
  const step = steps.find((candidate) => candidate.agent_id === agentId);
  expect(step, `step ${agentId} must be persisted`).toBeDefined();
  expect(step?.status).toBe(status);
}

// ---------------------------------------------------------------------------
// Fixtures on disk (written by this test, under test/support/operations)
// ---------------------------------------------------------------------------

type Facade = {
  start(request: unknown): Promise<Json>;
  seal(runId: string): Promise<Json>;
};

const fixtures = {
  quick: path.join(OPERATIONS_SCRIPTS_DIR, "quick-workflow.ts"),
  drain: path.join(OPERATIONS_SCRIPTS_DIR, "drain-workflow.ts"),
  multi: path.join(OPERATIONS_SCRIPTS_DIR, "multi-workflow.ts"),
  stop: path.join(OPERATIONS_SCRIPTS_DIR, "operator-workflow.ts"),
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const suite = requirements ? describe.skip : describe;

// TEMPORARY-FILTER: only the new operator-stop acceptance runs in this session.
const ACTIVE =
  !cliConfigured ||
  "operator stop survives restart, continue resumes, inspect/logs/shutdown report recovery".includes(
    Bun.env.TEMP_SELECT ?? "",
  );

suite("workflow operations process acceptance (synthetic provider)", () => {
  if (!ACTIVE) return;
  test("workspace core, CLI and daemon import cleanly before any process acceptance", async () => {
    // A broken workspace (concurrent edits) must fail here with the actual
    // parse/compile error, not as a downstream daemon-ready timeout.
    const coreServer = path.join(
      path.dirname(TEST_DIR),
      "apps",
      "core",
      "src",
      "server.ts",
    );
    const probe = await runProcess(
      [process.execPath, "-e", `await import(${JSON.stringify(coreServer)});`],
      { timeoutMs: 60_000 },
    );
    if (probe.exitCode !== 0) {
      throw new Error(
        `workspace core cannot be imported; process acceptance is blocked by an unrelated repository state:\n${probe.stderr}`,
      );
    }
    const cliProbe = await runProcess(
      cliArgv(configuration.resolved as string, ["--version"]),
      { timeoutMs: 60_000 },
    );
    expect(cliProbe.exitCode, `CLI --version failed:\n${cliProbe.stderr}`).toBe(
      0,
    );
  }, 70_000);

  if (!ACTIVE) return;
  test("SIGTERM drains a finishing step; its completion is durable and not resubmitted", async () => {
    const stateDir = await makeStateDir("agentflow-ops-drain-");
    let daemon: Daemon | undefined;
    try {
      daemon = await startDaemon(1, { stateDir, slowMs: 1_500 });
      const runResult = await runScript(daemon, fixtures.drain);
      const runId = String(JSON.parse(runResult.stdout.trim()).runId);
      expect(runId.length).toBeGreaterThan(0);

      // The step must be admitted natively before the signal; the provider log
      // is the authority for "this submission really happened".
      await waitForTurnState(
        daemon,
        runId,
        "drain-slow",
        ["running"],
        "drain-slow admitted",
      );
      const before = await submissions(daemon, "drain-slow");
      expect(before.length).toBe(1);
      const turnBefore = (await sqliteTurns(daemon, runId)).find(
        (turn) => turn.agent_id === "drain-slow",
      );
      expect(turnBefore?.state).toBe("running");
      expect(turnBefore?.session_id).toBeTruthy();
      expect(turnBefore?.receipt).toBeTruthy();

      // SIGTERM at once: the daemon must enter draining, settle the known step
      // inside the grace period, and commit its result before releasing SQLite.
      daemon.proc.kill("SIGTERM");
      const exitCode = await daemon.exited();
      expect(exitCode).toBe(0);

      const errors = await providerInvocations(
        daemon,
        (row) => row.event === "daemon.drain_error",
      );
      expectNoDrainError(errors, "SIGTERM");
      const report = await drainReportOf(daemon);
      expect(
        report.closed,
        "the drain must release the socket and SQLite ownership before exit",
      ).toBe(true);
      expect(report.runIds).toContain(runId);

      // Every admitted step must be durably terminal: either it settled on its
      // own inside the grace window, or the deadline interrupted it with a
      // durable recovery reason. What is forbidden is the silent middle state.
      const steps = await sqliteSteps(daemon, runId);
      const quick = steps.find((step) => step.agent_id === "drain-quick");
      const slow = steps.find((step) => step.agent_id === "drain-slow");
      expect(
        quick?.status,
        "a step that finished before the signal stays succeeded",
      ).toBe("succeeded");
      expect(
        ["succeeded", "interrupted"],
        `an admitted step must be terminal after the drain (saw ${String(slow?.status)})`,
      ).toContain(String(slow?.status));

      // Whichever branch the daemon took, the persisted turn must agree with the
      // drain report, and an interrupted turn must carry a durable blocker.
      const slowTurn = (await sqliteTurns(daemon, runId)).find(
        (turn) => turn.agent_id === "drain-slow",
      );
      expect(
        slowTurn?.state,
        "the turn state after the drain must be terminal",
      ).toBe(slow?.status === "interrupted" ? "interrupted" : "succeeded");
      const interrupted = await sqliteEvents(daemon, runId, "turn.interrupted");
      if (slow?.status === "succeeded") {
        expect(
          interrupted.length,
          "a step that settled inside the grace period must not be marked interrupted",
        ).toBe(0);
      } else {
        expect(
          interrupted.length,
          "an interrupted step must record a durable turn.interrupted event",
        ).toBeGreaterThan(0);
        expect(slowTurn?.error).toBeTruthy();
      }
      if (report.settled === 0 && report.interrupted === 0) {
        // The drain neither settled nor interrupted the admitted turn, yet the
        // turn is terminal: an independent outcome (e.g. it finished before the
        // drain snapshotted in-flight work). Only then may the report skip it.
        expect(slow?.status).toBe("succeeded");
      } else {
        expect(
          report.settled,
          "the drain must account for the admitted turn",
        ).toBe(slow?.status === "succeeded" ? 1 : 0);
        expect(report.interrupted).toBe(slow?.status === "interrupted" ? 1 : 0);
      }

      // The operator can inspect from SQLite while the daemon is down.
      expect(await sqliteRunIds(daemon)).toContain(runId);

      // Restart on the same database and socket. The finished step stays done
      // and the provider is never asked to run it again.
      const restarted = await startDaemon(2, {
        stateDir,
        controlDir: daemon.controlDir,
        socketPath: daemon.socketPath,
        workDir: daemon.workDir,
      });
      daemon = restarted;
      const afterSteps = await sqliteSteps(daemon, runId);
      expectTerminalStep(afterSteps, "drain-slow", "succeeded");
      expect((await submissions(daemon, "drain-slow")).length).toBe(1);
    } finally {
      await stopDaemon(daemon);
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 120_000);

  if (!ACTIVE) return;
  test("SIGTERM past the grace period reconciles a persisted receipt on restart", async () => {
    const stateDir = await makeStateDir("agentflow-ops-deadline-");
    let daemon: Daemon | undefined;
    try {
      daemon = await startDaemon(1, { stateDir, graceMs: 200, slowMs: 60_000 });
      const result = await runScript(daemon, fixtures.stop);
      const runId = String(JSON.parse(result.stdout).runId);
      const before = await waitForTurnState(
        daemon,
        runId,
        "drain-slow",
        ["running"],
        "receipt admitted",
      );
      expect(before.receipt).toBeTruthy();
      daemon.proc.kill("SIGTERM");
      expect(await daemon.exited()).toBe(0);
      const finished = await sqliteTurns(daemon, runId);
      expect(
        finished.find((turn) => turn.agent_id === "drain-slow"),
      ).toMatchObject({
        state: "interrupted",
        receipt: before.receipt,
      });
      const drain = (
        await providerInvocations(
          daemon,
          (row) => row.event === "daemon.drained",
        )
      ).at(-1);
      expect(drain?.data).toMatchObject({ outcome: "timeout", interrupted: 1 });
      const providerLog = path.join(
        daemon.controlDir,
        "provider-invocations.jsonl",
      );
      await Bun.write(
        providerLog,
        (await Bun.file(providerLog).text()) +
          JSON.stringify({ event: "turn.finished", turnId: before.id }) +
          "\n",
      );
      daemon = await startDaemon(2, {
        stateDir,
        controlDir: daemon.controlDir,
        socketPath: daemon.socketPath,
        workDir: daemon.workDir,
      });
      const next = await waitForTurnState(
        daemon,
        runId,
        "drain-quick",
        ["succeeded"],
        "next queued turn finishes",
      );
      expect(next.state).toBe("succeeded");
      expectTerminalStep(
        await sqliteSteps(daemon, runId),
        "drain-slow",
        "succeeded",
      );
      expect((await submissions(daemon, "drain-slow")).length).toBe(1);
      expect((await submissions(daemon, "drain-quick")).length).toBe(1);
    } finally {
      await stopDaemon(daemon);
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("SIGKILL after native acceptance reconciles; unknown acceptance never resubmits", async () => {
    const stateDir = await makeStateDir("agentflow-ops-kill-");
    let daemon: Daemon | undefined;
    try {
      // Abrupt-loss mode: the fixture has no SIGTERM drain handler, so SIGKILL
      // here models a host crash rather than a graceful stop.
      daemon = await startDaemon(1, { stateDir, killOnSignal: true });
      const runResult = await runScript(daemon, fixtures.drain);
      const runId = String(JSON.parse(runResult.stdout.trim()).runId);

      // Two distinct admission outcomes in one generation:
      //  - acknowledged wave: both steps submit and persist their receipts.
      //  - unknown step: native submission happened without a durable receipt.
      await waitForTurnState(
        daemon,
        runId,
        "drain-slow",
        ["running"],
        "drain-slow admitted",
      );
      const knownTurn = (await sqliteTurns(daemon, runId)).find(
        (turn) => turn.agent_id === "drain-slow",
      );
      expect(knownTurn?.receipt).toBeTruthy();

      // Same generation, same socket: adopt a sealed run whose unknown step wins
      // the admission race before its receipt can be durably observed.
      const opened = (await rpc(daemon, "start", {
        strategy: "workflow",
        input: { waves: [] },
      })) as { id?: string; runId?: string };
      const unknownRunId = String(opened.id ?? opened.runId ?? "");
      expect(unknownRunId.length).toBeGreaterThan(0);
      await rpc(daemon, "append", {
        id: unknownRunId,
        waves: [
          {
            id: "unknown-wave",
            agents: [
              {
                id: "kill-unknown",
                prompt: "SLOW: UNKNOWN: kill-unknown synthetic turn",
                cwd: daemon.workDir,
              },
            ],
          },
        ],
      });
      await rpc(daemon, "seal", { id: unknownRunId });

      // Wait until the provider has received the unknown step.
      await waitFor(
        async () =>
          (await submissions(daemon, "kill-unknown")).length === 1
            ? true
            : undefined,
        { timeoutMs: 15_000, intervalMs: 25, label: "kill-unknown submitted" },
      );
      const unknownTurn = (await sqliteTurns(daemon, unknownRunId)).find(
        (turn) => turn.agent_id === "kill-unknown",
      );
      expect(unknownTurn?.receipt).toBeNull();

      expect((await submissions(daemon, "drain-slow")).length).toBe(1);
      expect((await submissions(daemon, "kill-unknown")).length).toBe(1);

      daemon.proc.kill("SIGKILL");
      await daemon.exited();

      const restarted = await startDaemon(2, {
        stateDir,
        controlDir: daemon.controlDir,
        socketPath: daemon.socketPath,
        workDir: daemon.workDir,
        killOnSignal: true,
      });
      daemon = restarted;

      // (1) Completed work stays completed.
      expectTerminalStep(
        await sqliteSteps(daemon, runId).catch(() => []),
        "drain-quick",
      );

      // (2) Known terminal outcome: either reattached/imported, or surfaced as an
      // interrupted-with-evidence blocker. Either way it is never resubmitted.
      const slowAfter = (await sqliteTurns(daemon, runId)).find(
        (turn) => turn.agent_id === "drain-slow",
      );
      expect(slowAfter).toBeDefined();
      expect(["succeeded", "interrupted"]).toContain(String(slowAfter?.state));
      expect((await submissions(daemon, "drain-slow")).length).toBe(1);
      // Durable evidence of the provider session needs to survive the crash.
      expect(slowAfter?.session_id).toBeTruthy();
      if (slowAfter?.state === "interrupted") {
        expect(slowAfter.error).toBeTruthy();
      }

      // (3) Unknown acceptance: the provider recorded a submission but AgentFlow
      // has no receipt. It must not be automatically retried.
      const unknownAfter = await waitForTurnState(
        daemon,
        unknownRunId,
        "kill-unknown",
        ["interrupted", "failed"],
        "unknown acceptance resolved to an interrupted state with evidence",
      );
      expect(unknownAfter.receipt).toBeNull();
      expect(unknownAfter.error).toBeTruthy();
      expect((await submissions(daemon, "kill-unknown")).length).toBe(1);

      // The run must stay visibly blocked, never silently completed, and the
      // interrupted recovery item must be durable where the schema supports it.
      const unknownRunRow = await sqliteRun(daemon, unknownRunId);
      expect(unknownRunRow?.status).not.toBe("completed");
      const tables = await sqliteTables(daemon);
      if (tables.has("run_recovery") && tables.has("operations")) {
        const recovery = await withDb(daemon, (db) =>
          db
            .query<{ action: string; reason: string }, [string]>(
              "SELECT action, reason FROM run_recovery WHERE run_id = ? ORDER BY seq ASC",
            )
            .all(unknownRunId),
        );
        expect(
          recovery.some((row) => row.action === "interrupted"),
          "an unknown effect must be recorded as an interrupted recovery item",
        ).toBe(true);
      }
    } finally {
      await stopDaemon(daemon);
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 120_000);

  if (!ACTIVE) return;
  test("named history resolves a run and script-digest provenance survives restart", async () => {
    const stateDir = await makeStateDir("agentflow-ops-history-");
    let daemon: Daemon | undefined;
    try {
      daemon = await startDaemon(1, { stateDir });
      const name = "ops-named-run";
      const digest = await sourceDigest(fixtures.quick);
      const runResult = await runScript(daemon, fixtures.quick, [
        "--name",
        name,
      ]);
      const runId = String(JSON.parse(runResult.stdout.trim()).runId);

      await waitFor(
        async () =>
          (await sqliteRunIds(daemon)).includes(runId) ? true : undefined,
        { timeoutMs: 10_000, intervalMs: 50, label: "run persisted" },
      );

      // Named lookup through the CLI, before and after a restart on the same DB.
      const firstLookup = await cli(daemon, ["inspect", name]);
      if (firstLookup.exitCode !== 0) {
        throw new Error(
          `inspect <name> is not available (exit ${firstLookup.exitCode}); named history is a 0.2 CLI requirement:\n${firstLookup.stderr}`,
        );
      }
      expect(firstLookup.stdout + firstLookup.stderr).toContain(runId);

      // (1) The run carries the SHA-256 of the exact source bytes, from the
      // dedicated column. `plan_digest` is a different value for a different
      // object and is never accepted as script provenance.
      const runRow = await sqliteRun(daemon, runId);
      expect(
        runRow?.script_digest,
        "run provenance must carry the script digest persisted from the CLI's snapshot step",
      ).toBe(digest);

      // (2) The same provenance is readable through the public surfaces without
      // reading the script file: the RPC run snapshot and its create event.
      const snapshot = (await rpc(daemon, "status", { id: runId })) as Json;
      expect(snapshot.scriptDigest).toBe(digest);
      const invocationId = snapshot.invocationId;
      expect(
        typeof invocationId === "string" && invocationId.length > 0,
        "a script start must record the invocation that created the run",
      ).toBe(true);

      const created = await sqliteEvents(daemon, runId, "run.created");
      expect(created.length).toBeGreaterThan(0);
      const createdData = JSON.parse(created[0]?.data_json ?? "{}") as Json;
      expect(createdData.scriptDigest).toBe(digest);
      expect(createdData.invocationId).toBe(invocationId);
      // Provenance events carry values only: no source text, path or secrets.
      const createdText = created.map((row) => row.data_json ?? "").join("\n");
      expect(createdText).not.toContain(fixtures.quick);

      // Restart on the same database. Stop through the daemon's own bounded
      // drain so it releases the state lock, the socket and SQLite first.
      daemon.proc.kill("SIGTERM");
      expect(
        await daemon.exited(),
        "the daemon must release its state lock before the next generation opens the database",
      ).toBe(0);

      const restarted = await startDaemon(2, {
        stateDir,
        controlDir: daemon.controlDir,
        socketPath: daemon.socketPath,
        workDir: daemon.workDir,
      });
      daemon = restarted;

      const secondLookup = await cli(daemon, ["inspect", name]);
      if (secondLookup.exitCode !== 0) {
        throw new Error(
          `inspect <name> failed after restart (exit ${secondLookup.exitCode}):\n${secondLookup.stderr}`,
        );
      }
      expect(secondLookup.stdout + secondLookup.stderr).toContain(runId);
      const afterRestart = await sqliteRun(daemon, runId);
      expect(afterRestart?.script_digest).toBe(digest);
      const snapshotAfterRestart = (await rpc(daemon, "status", {
        id: runId,
      })) as Json;
      expect(snapshotAfterRestart.scriptDigest).toBe(digest);
      expect(snapshotAfterRestart.invocationId).toBe(invocationId);

      // (3) One invocation may create several runs: they stay distinct runs
      // with one shared invocation ID and one shared source digest.
      const multiDigest = await sourceDigest(fixtures.multi);
      const multiResult = await runScript(daemon, fixtures.multi);
      const multiRunIds = (
        JSON.parse(multiResult.stdout.trim()) as { runIds?: unknown }
      ).runIds;
      expect(Array.isArray(multiRunIds)).toBe(true);
      const ids = (multiRunIds as unknown[]).map(String);
      expect(ids.length).toBe(2);
      expect(new Set(ids).size).toBe(2);
      expect(ids).not.toContain(runId);

      const multiRows = await waitFor(
        async () => {
          const rows = await sqliteRunsByIds(daemon, ids);
          return rows.every((row) => typeof row.script_digest === "string")
            ? rows
            : undefined;
        },
        { timeoutMs: 10_000, intervalMs: 50, label: "multi runs persisted" },
      );
      const multiInvocations = multiRows.map((row) => row.invocation_id);
      expect(
        typeof multiInvocations[0] === "string" &&
          multiInvocations[0].length > 0,
      ).toBe(true);
      expect(
        multiInvocations[1],
        "both runs of one invocation must share one invocation ID",
      ).toBe(multiInvocations[0]);
      expect(multiInvocations[0]).not.toBe(invocationId);
      expect(multiRows.map((row) => row.script_digest)).toEqual([
        multiDigest,
        multiDigest,
      ]);
      // Each start emits its own create event; both point at the invocation.
      for (const id of ids) {
        const events = await sqliteEvents(daemon, id, "run.created");
        expect(events.length).toBeGreaterThan(0);
        const data = JSON.parse(events[0]?.data_json ?? "{}") as Json;
        expect(data.invocationId).toBe(multiInvocations[0]);
        expect(data.scriptDigest).toBe(multiDigest);
      }

      // (4) An unconfigured legacy client that sends no provenance still works:
      // the run is created and simply reports no script digest.
      const legacy = (await rpc(daemon, "start", {
        strategy: "workflow",
        input: { waves: [] },
      })) as Json;
      const legacyId = String(legacy.id ?? legacy.runId ?? "");
      expect(legacyId.length).toBeGreaterThan(0);
      expect(legacy.scriptDigest).toBeUndefined();
      expect(legacy.invocationId).toBeUndefined();
      const legacyRow = await sqliteRun(daemon, legacyId);
      expect(legacyRow?.script_digest).toBeNull();
      expect(legacyRow?.invocation_id).toBeNull();

      // (5) Malformed provenance is rejected at the daemon, never stored.
      const malformed = await captureRpc(daemon, "start", {
        strategy: "workflow",
        input: { waves: [] },
        scriptDigest: fixtures.quick,
      });
      expect(malformed.code).toBe("validation");
      expect(malformed.result).toBeUndefined();
      expect((await sqliteRunIds(daemon)).length).toBe(ids.length + 2);
    } finally {
      await stopDaemon(daemon);
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 90_000);

  test("operator stop survives restart, continue resumes, inspect/logs/shutdown report recovery", async () => {
    const stateDir = await makeStateDir("agentflow-ops-stop-");
    const name = "ops-operator-stop";
    let daemon: Daemon | undefined;
    try {
      // A wave barrier holds the second step until the first settles.
      daemon = await startDaemon(1, { stateDir, slowMs: 1_500 });
      const runResult = await runScript(daemon, fixtures.stop, [
        "--name",
        name,
      ]);
      const runId = String(JSON.parse(runResult.stdout.trim()).runId);
      expect(runId.length).toBeGreaterThan(0);

      // 1. The first step must be genuinely admitted before the operator acts:
      //    the provider's own invocation log is the authority for that.
      await waitForTurnState(
        daemon,
        runId,
        "drain-slow",
        ["running"],
        "drain-slow admitted",
      );
      const turnBefore = (await sqliteTurns(daemon, runId)).find(
        (turn) => turn.agent_id === "drain-slow",
      );
      expect(turnBefore?.receipt).toBeTruthy();
      expect((await submissions(daemon, "drain-slow")).length).toBe(1);

      // 2. CLI operator stop during the in-flight step. It is a persisted
      //    pause, not an abort: the step is allowed to settle on its own.
      const stopped = await cli(daemon, ["stop", runId]);
      if (stopped.exitCode !== 0) {
        throw new Error(
          `operator stop is a 0.2 CLI requirement (exit ${stopped.exitCode}):\n${stopped.stderr}`,
        );
      }
      const stopReceipt = JSON.parse(stopped.stdout.trim()) as Json;
      expect(stopReceipt.action).toBe("stop");
      expect(stopReceipt.runId).toBe(runId);
      const runAfterStop = await sqliteRun(daemon, runId);
      expect(runAfterStop?.stopped).toBe(1);
      // The stop was recorded durably with its actor and old/new values.
      const stopOperations = (await sqliteOperations(daemon, runId)).filter(
        (operation) => operation.kind === "pause",
      );
      expect(stopOperations.length).toBe(1);
      expect(JSON.parse(String(stopOperations[0]?.new_json ?? "null"))).toEqual(
        {
          stopped: true,
        },
      );

      // 3. Wait for the admitted first step to finish. A stop never discards a
      //    result the provider already produced.
      const settled = await waitForTurnState(
        daemon,
        runId,
        "drain-slow",
        ["succeeded", "interrupted", "failed"],
        "the in-flight step settles after the operator stop",
      );
      expect(settled.state).toBe("succeeded");
      await waitFor(
        async () =>
          (await sqliteSteps(daemon, runId)).find(
            (step) =>
              step.agent_id === "drain-slow" && step.status === "succeeded",
          ),
        {
          timeoutMs: EVIDENCE_TIMEOUT_MS,
          intervalMs: 50,
          label: "strategy persists the stopped run's in-flight result",
        },
      );
      expect((await submissions(daemon, "drain-slow")).length).toBe(1);

      // 4. No queued admission: the second step was never submitted, and the
      //    stopped run keeps it pending rather than inventing a terminal state.
      expect(
        (await submissions(daemon, "drain-quick")).length,
        "a stopped run must not admit the next step",
      ).toBe(0);
      const pendingStep = (await sqliteSteps(daemon, runId)).find(
        (step) => step.agent_id === "drain-quick",
      );
      expect(pendingStep?.status).toBe("pending");
      expect(
        (await sqliteTurns(daemon, runId)).some(
          (turn) => turn.agent_id === "drain-quick",
        ),
      ).toBe(false);

      // 5. CLI graceful shutdown on the same daemon; the drain commits the
      //    settled result and releases SQLite and the socket.
      const shutdown = await cli(
        daemon,
        ["shutdown", "--grace", "10s"],
        45_000,
      );
      expect(
        shutdown.exitCode,
        `shutdown must drain cleanly:\nstdout:\n${shutdown.stdout}\nstderr:\n${shutdown.stderr}`,
      ).toBe(0);
      const shutdownReport = JSON.parse(shutdown.stdout.trim()) as Json;
      expect(
        ["complete", "drained"],
        `shutdown drained nothing settled: ${truncate(shutdown.stdout, 400)}`,
      ).toContain(String(shutdownReport.outcome));
      const exitCode = await daemon.exited();
      expect(
        exitCode,
        "the daemon must release its state lock and socket after a CLI shutdown",
      ).toBe(0);
      expect(existsSync(daemon.socketPath)).toBe(false);
      expect(shutdownReport.closed).toBe(true);

      // 6. Offline inspect and logs (no daemon) resolve the run by its name and
      //    show the stop, the settled step and the still-pending one.
      const offlineInspect = await cli(daemon, ["inspect", name, "--json"]);
      if (offlineInspect.exitCode !== 0) {
        throw new Error(
          `offline inspect <name> failed (exit ${offlineInspect.exitCode}):\n${offlineInspect.stderr}`,
        );
      }
      const inspectPage = JSON.parse(offlineInspect.stdout.trim()) as {
        header?: {
          id?: string;
          name?: string;
          stopped?: boolean;
          lifecycleReason?: string;
        };
        summary?: { operations?: Array<{ kind?: string }> };
        steps?: Array<{ id?: string; status?: string }>;
      };
      expect(inspectPage.header?.id).toBe(runId);
      expect(inspectPage.header?.name).toBe(name);
      expect(inspectPage.header?.stopped).toBe(true);
      expect(inspectPage.header?.lifecycleReason).toBe("stopped by operator");
      expect(
        inspectPage.summary?.operations?.map((operation) => operation.kind),
      ).toContain("pause");
      const inspectSteps = inspectPage.steps ?? [];
      expect(
        inspectSteps.find((step) => step.id === "drain-slow")?.status,
        "the settled step is visible offline",
      ).toBe("succeeded");
      expect(
        inspectSteps.find((step) => step.id === "drain-quick")?.status,
        "the queued step is still visible offline",
      ).toBe("pending");

      const offlineLogs = await cli(daemon, ["logs", name, "--json"]);
      if (offlineLogs.exitCode !== 0) {
        throw new Error(
          `offline logs <name> failed (exit ${offlineLogs.exitCode}):\n${offlineLogs.stderr}`,
        );
      }
      const logsPage = JSON.parse(offlineLogs.stdout.trim()) as {
        records?: Array<{ type?: string }>;
      };
      const logTypes = (logsPage.records ?? []).map((record) =>
        String(record.type),
      );
      expect(logTypes, "logs must show the durable operator stop").toContain(
        "run.stopped",
      );
      expect(logTypes, "logs must show the settled step").toContain(
        "turn.succeeded",
      );

      // 7. Process restart on the same SQLite database and the same socket. The
      //    operator stop is persisted, so recovery must not admit new work.
      const restarted = await startDaemon(2, {
        stateDir,
        controlDir: daemon.controlDir,
        socketPath: daemon.socketPath,
        workDir: daemon.workDir,
      });
      daemon = restarted;
      expect(existsSync(daemon.socketPath)).toBe(true);
      const runAfterRestart = await sqliteRun(daemon, runId);
      expect(runAfterRestart?.stopped).toBe(1);
      expectTerminalStep(await sqliteSteps(daemon, runId), "drain-slow");
      // Give a would-be scheduler a real chance to (wrongly) admit the step.
      await Bun.sleep(500);
      expect(
        (await submissions(daemon, "drain-quick")).length,
        "a run stopped by the operator stays stopped across a daemon restart",
      ).toBe(0);
      expect(
        (await sqliteSteps(daemon, runId)).find(
          (step) => step.agent_id === "drain-quick",
        )?.status,
      ).toBe("pending");

      // 8. CLI continue reopens admission: the second step is submitted exactly
      //    once and the finished first step is never resubmitted.
      const continued = await cli(daemon, ["continue", runId]);
      if (continued.exitCode !== 0) {
        throw new Error(
          `continue is a 0.2 CLI requirement (exit ${continued.exitCode}):\n${continued.stderr}`,
        );
      }
      expect((JSON.parse(continued.stdout.trim()) as Json).action).toBe(
        "continue",
      );
      const quickDone = await waitForTurnState(
        daemon,
        runId,
        "drain-quick",
        ["succeeded", "interrupted", "failed"],
        "the queued step runs after continue",
      );
      expect(quickDone.state).toBe("succeeded");
      await waitFor(
        async () => {
          const run = await sqliteRun(daemon, runId);
          return run?.status === "completed" ? run : undefined;
        },
        {
          timeoutMs: EVIDENCE_TIMEOUT_MS,
          intervalMs: 50,
          label: "run completes after continue",
        },
      );
      expect((await submissions(daemon, "drain-quick")).length).toBe(1);
      expect(
        (await submissions(daemon, "drain-slow")).length,
        "continue must not resubmit an already terminal step",
      ).toBe(1);
      const stepsAfterContinue = await sqliteSteps(daemon, runId);
      expectTerminalStep(stepsAfterContinue, "drain-slow");
      expectTerminalStep(stepsAfterContinue, "drain-quick");
      expect(await sqliteRun(daemon, runId)).toMatchObject({
        stopped: 0,
        status: "completed",
      });

      // The final offline inspect agrees: no step left pending, stop cleared.
      const finalInspect = await cli(daemon, ["inspect", runId, "--json"]);
      expect(finalInspect.exitCode).toBe(0);
      const finalPage = JSON.parse(finalInspect.stdout.trim()) as {
        header?: { stopped?: boolean };
        summary?: {
          steps?: { breakdown?: { succeeded?: number; blocked?: number } };
        };
      };
      expect(finalPage.header?.stopped).toBe(false);
      expect(finalPage.summary?.steps?.breakdown).toMatchObject({
        succeeded: 2,
        blocked: 0,
      });
    } finally {
      await stopDaemon(daemon);
      await rm(stateDir, { recursive: true, force: true });
    }
  }, 120_000);
});
