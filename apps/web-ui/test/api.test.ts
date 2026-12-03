import { Database } from "bun:sqlite";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Store } from "@nones/agentflow-core";
import { createWebUi, type PreparedWebUi } from "../src/server";
import { isAllowedHost, isAllowedOrigin } from "../src/security";

const PORT = 4321;
const BASE = `http://127.0.0.1:${PORT}`;
const PROJECT = "project";
const OTHER_PROJECT = "other-project";
const webRoot = fileURLToPath(new URL("./fixtures/web/", import.meta.url));

let root: string;
let prepared: PreparedWebUi;
let demo: PreparedWebUi;
let boardDown: PreparedWebUi;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "agentflow-ui-api-"));
  const project = join(root, "project");
  const state = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(project, ".beads", "agentflow"), { recursive: true });
  writeFileSync(
    join(project, ".beads", "agentflow", "af-1.json"),
    JSON.stringify({ issueId: "af-1", runId: "run-1", agentId: null }),
  );
  mkdirSync(state, { recursive: true });
  const databasePath = join(state, "state.db");
  seed(databasePath, project);

  const config = {
    profiles: {
      default: { adapter: "opencode", model: "test-model" },
    },
    stateDir: state,
    presentationConfiguration: {
      workflow: {
        title: "Configured flow",
        sections: [
          { id: "overview", title: "Configured overview", kind: "overview" },
          {
            id: "fleet",
            title: "Fleet",
            kind: "module",
            module: "fleet",
          },
        ],
      },
    },
    ui: {
      modules: [
        {
          id: "fleet",
          title: "Fleet",
          section: {
            id: "fleet",
            title: "Fleet",
            kind: "module",
            module: "fleet",
          },
          load: () => ({
            runners: [{ id: "runner-a", state: "idle" }],
            apiKey: "sk-module-secret",
            endpoint: "http://user:pass@127.0.0.1:4096",
          }),
        },
        {
          id: "broken",
          title: "Broken module",
          load: () => {
            throw new Error("module exploded with Bearer abcdef");
          },
        },
      ],
    },
  };

  prepared = await createWebUi({
    projectDir: project,
    port: PORT,
    webRoot,
    now: () => 1_000_000,
    loadConfig: async () => ({ config }),
    probeDaemon: async () => true,
    loadBoard: async () => fakeBoard(project),
  });

  demo = await createWebUi({
    projectDir: project,
    demo: true,
    port: PORT,
    webRoot,
    now: () => 1_000_000,
  });

  boardDown = await createWebUi({
    projectDir: project,
    port: PORT,
    webRoot,
    now: () => 1_000_000,
    loadConfig: async () => ({ config }),
    probeDaemon: async () => false,
    loadBoard: async () => {
      throw new Error("board package is not installed");
    },
  });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function get(
  path: string,
  runtime: PreparedWebUi = prepared,
  init: RequestInit = {},
): Promise<{ response: Response; body: any; text: string }> {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", `127.0.0.1:${PORT}`);
  const request = new Request(`${BASE}${path}`, { ...init, headers });
  const response = await runtime.api.handle(request, BASE, PORT);
  const text = await response.text();
  const body = text.startsWith("{") ? JSON.parse(text) : text;
  return { response, body, text };
}

describe("bootstrap and runs", () => {
  test("bootstrap advertises presentation, modules and demo state", async () => {
    const { response, body } = await get("/api/bootstrap");
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.demo).toBe(false);
    expect(body.data.project.endsWith("/project")).toBe(true);
    expect(body.data.presentation.workflow.title).toBe("Configured flow");
    expect(body.data.presentation.workflow.sections[1].module).toBe("fleet");
    expect(body.data.modules).toEqual([
      {
        id: "fleet",
        title: "Fleet",
        section: {
          id: "fleet",
          title: "Fleet",
          kind: "module",
          module: "fleet",
        },
      },
      { id: "broken", title: "Broken module" },
    ]);
  });

  test("runs are bounded to the fixed project and include the adapter", async () => {
    const { body } = await get("/api/runs");
    expect(body.ok).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: "run-1",
      name: "Alpha run",
      status: "running",
      strategy: "workflow",
      adapter: "opencode",
    });
    expect(JSON.stringify(body.data)).not.toContain("run-other");
  });

  test("run detail has agents, waves, artifacts, redacted config and goals", async () => {
    const { body } = await get("/api/runs/run-1");
    expect(body.ok).toBe(true);
    expect(body.data.agents.length).toBe(3);
    expect(body.data.waves.length).toBe(2);
    expect(body.data.artifacts[0]).toMatchObject({
      id: "summary",
      required: true,
    });
    expect(body.data.config.model).toBe("test-model");
    expect(body.data.config.settings.apiKey).toBe("[redacted]");
    expect(body.data.config.settings.token).toBe("[redacted]");
    expect(body.data.config.settings.nested.password).toBe("[redacted]");
    expect(body.data.config.settings.endpoint).toContain("[redacted]@");
    expect(JSON.stringify(body.data)).not.toContain("user:pass");
    expect(body.data.goals).toHaveLength(1);
    expect(body.data.goals[0]).toMatchObject({
      id: "goal-worker",
      agentId: "goal-worker",
      title: "Stabilize the suite",
      maxTurns: 6,
      turns: 3,
      status: "paused",
    });
    const serialized = JSON.stringify(body.data);
    expect(serialized).not.toContain("SECRET GOAL PROMPT");
    expect(serialized).not.toContain("sk-verifier");
    expect(serialized).not.toContain("SECRET PROMPT");
  });

  test("other-project runs are not addressable", async () => {
    const { response, body } = await get("/api/runs/run-other");
    expect(response.status).toBe(404);
    expect(body.ok).toBe(false);
  });

  test("unknown routes use the error envelope", async () => {
    const { response, body } = await get("/api/nope");
    expect(response.status).toBe(400);
    expect(body).toEqual({ ok: false, error: "unknown route" });
  });
});

describe("activity and history", () => {
  test("activity filters errors, redacts payloads and paginates with after", async () => {
    const first = await get("/api/runs/run-1/activity?errors=1&limit=1");
    expect(first.body.ok).toBe(true);
    expect(first.body.data.records).toHaveLength(1);
    expect(first.body.data.records[0].type).toBe("gate.failed");
    expect(JSON.stringify(first.body.data)).not.toContain("topsecret");
    expect(first.body.data.nextCursor).toBeString();

    const second = await get(
      `/api/runs/run-1/activity?errors=1&limit=1&after=${first.body.data.nextCursor}`,
    );
    expect(second.body.ok).toBe(true);
    expect(second.body.data.records).toHaveLength(0);
    expect(second.body.data.atEnd).toBe(true);
  });

  test("visible history keeps text and counters but never raw reasoning or tool text", async () => {
    const { body } = await get("/api/runs/run-1/agents/planner/history");
    expect(body.ok).toBe(true);
    expect(body.data.state).toBe("truncated");
    expect(body.data.messages[0].text).toBe("visible answer");
    expect(body.data.reasoning.parts).toBe(1);
    expect(body.data.reasoning.reportedTokens).toBe(7);
    const serialized = JSON.stringify(body.data);
    expect(serialized).not.toContain("SECRET REASONING TEXT");
    expect(serialized).not.toContain("SECRET TOOL OUTPUT");
    expect(serialized).not.toContain("sk-tool");
  });

  test("empty and unavailable history states are explicit", async () => {
    const empty = await get("/api/runs/run-1/agents/idle-worker/history");
    expect(empty.body.ok).toBe(true);
    expect(empty.body.data.state).toBe("unavailable");
    expect(empty.body.data.messages).toEqual([]);
  });
});

describe("board, tasks and modules", () => {
  test("ready board and issue detail are read-only projections", async () => {
    const ready = await get("/api/board");
    expect(ready.body.ok).toBe(true);
    expect(ready.body.data.state).toBe("available");
    expect(ready.body.data.issues[0].id).toBe("af-1");

    const issue = await get("/api/board/af-1");
    expect(issue.body.data.state).toBe("available");
    expect(issue.body.data.issue.title).toBe("Fixture task");

    const missing = await get("/api/board/missing");
    expect(missing.response.status).toBe(404);
  });

  test("unavailable board is an explicit data state, not a crash", async () => {
    const { response, body } = await get("/api/board", boardDown);
    expect(response.status).toBe(200);
    expect(body.data.state).toBe("unavailable");
    expect(body.data.issues).toEqual([]);
  });

  test("run tasks verify run and agent membership before the linked board call", async () => {
    const scoped = await get("/api/runs/run-1/tasks");
    expect(scoped.body.ok).toBe(true);
    expect(scoped.body.data.state).toBe("available");
    expect(scoped.body.data.tasks[0].id).toBe("af-1");

    const unknownRun = await get("/api/runs/missing/tasks");
    expect(unknownRun.response.status).toBe(404);

    const unknownAgent = await get("/api/runs/run-1/tasks?agent=missing");
    expect(unknownAgent.response.status).toBe(404);
  });

  test("modules are bounded, redacted and explicitly unavailable", async () => {
    const fleet = await get("/api/modules/fleet");
    expect(fleet.body.ok).toBe(true);
    expect(fleet.body.data.state).toBe("available");
    expect(fleet.body.data.data.runners[0].id).toBe("runner-a");
    expect(fleet.body.data.data.apiKey).toBe("[redacted]");
    expect(fleet.body.data.data.endpoint).toContain("[redacted]@");

    const broken = await get("/api/modules/broken");
    expect(broken.body.data.state).toBe("unavailable");
    expect(broken.body.data.reason).not.toContain("abcdef");

    const unknown = await get("/api/modules/missing");
    expect(unknown.response.status).toBe(400);
  });
});

describe("loopback and read-only boundary", () => {
  test("rejects bad Host and cross-origin requests", async () => {
    const badHost = await get("/api/health", prepared, {
      headers: { host: "evil.example:4321" },
    });
    expect(badHost.response.status).toBe(403);

    const badOrigin = await get("/api/health", prepared, {
      headers: {
        host: "127.0.0.1:4321",
        origin: "http://evil.example:4321",
      },
    });
    expect(badOrigin.response.status).toBe(403);

    const mixedLoopback = await get("/api/health", prepared, {
      headers: {
        host: "127.0.0.1:4321",
        origin: "http://localhost:4321",
      },
    });
    expect(mixedLoopback.response.status).toBe(403);
  });

  test("supports bracketed IPv6 host and origin", () => {
    expect(isAllowedHost("[::1]:4321", 4321)).toBe(true);
    expect(isAllowedOrigin("http://[::1]:4321", "[::1]:4321", 4321)).toBe(true);
    expect(isAllowedOrigin("http://localhost:4321", "[::1]:4321", 4321)).toBe(
      false,
    );
  });

  test("mutating methods are rejected", async () => {
    const { response, body } = await get("/api/health", prepared, {
      method: "POST",
    });
    expect(response.status).toBe(405);
    expect(body.ok).toBe(false);
  });
});

describe("health, demo and browser assets", () => {
  test("health reports the active daemon and persisted state", async () => {
    const { body } = await get("/api/health");
    expect(body.ok).toBe(true);
    expect(body.data.readOnly).toBe(true);
    expect(body.data.port).toBe(PORT);
    expect(body.data.daemon).toBe("online");
    expect(body.data.persistence).toBe("present");

    const offline = await get("/api/health", boardDown);
    expect(offline.body.data.daemon).toBe("offline");
    expect(offline.body.data.persistence).toBe("present");
  });

  test("demo is explicit and does not touch persistence", async () => {
    const bootstrap = await get("/api/bootstrap", demo);
    expect(bootstrap.body.data.demo).toBe(true);
    const health = await get("/api/health", demo);
    expect(health.response.status).toBe(200);
    expect(health.body.data.persistence).toBe("absent");
    const runs = await get("/api/runs", demo);
    expect(runs.body.data.length).toBeGreaterThan(2);
    expect(JSON.stringify(runs.body.data)).toContain("run_demo_checkout");
  });

  test("serves a compiled browser bundle rather than a fallback page", async () => {
    const index = await get("/");
    expect(index.response.status).toBe(200);
    expect(index.text).not.toContain("browser assets are not installed");
    const script = index.text.match(/src="([^"]+\.js)"/)?.[1];
    const style = index.text.match(/href="([^"]+\.css)"/)?.[1];
    expect(script).toBeString();
    expect(style).toBeString();
    expect(script as string).toMatch(/^\/assets\/[^/]/);
    expect(script as string).not.toContain("/assets//assets");
    expect(style as string).not.toContain("/assets//assets");

    const js = await get(script as string);
    expect(js.response.headers.get("content-type")).toContain("javascript");
    expect(js.text).toContain("browser-bundle-marker");

    const css = await get(style as string);
    expect(css.response.headers.get("content-type")).toContain("css");
    expect(css.text).toContain("#root");
  });
});

function seed(databasePath: string, project: string): void {
  const store = new Store(databasePath);
  store.close();
  chmodSync(databasePath, 0o600);
  const db = new Database(databasePath);
  try {
    db.run(
      `INSERT INTO runs
        (id, name, project_id, project_dir, strategy, request_json, profile_id,
         profile_json, adapter, sealed, status, error, created_at, updated_at,
         stopped, max_concurrent, plan_digest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "run-1",
      "Alpha run",
      project,
      project,
      "workflow",
      JSON.stringify({ input: "SECRET REQUEST INPUT" }),
      "default",
      JSON.stringify({
        model: "test-model",
        settings: {
          apiKey: "sk-secret",
          token: "secret",
          nested: { password: "hunter2" },
          endpoint: "http://user:pass@127.0.0.1:4096",
        },
      }),
      "opencode",
      0,
      "running",
      null,
      1_000,
      2_000,
      0,
      3,
      "digest-1",
    );
    db.run(
      `INSERT INTO runs
        (id, name, project_id, project_dir, strategy, request_json, adapter,
         sealed, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "run-other",
      "Other run",
      join(project, "..", "other-project"),
      join(project, "..", "other-project"),
      "workflow",
      "{}",
      "codex",
      1,
      "completed",
      900,
      950,
    );
    db.run(
      `INSERT INTO waves (run_id, id, idx, status, created_at, started_at, finished_at, phase_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "run-1",
      "wave-1",
      0,
      "running",
      1_000,
      1_100,
      null,
      "plan",
    );
    db.run(
      `INSERT INTO waves (run_id, id, idx, status, created_at, started_at, finished_at, phase_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "run-1",
      "wave-2",
      1,
      "pending",
      1_000,
      null,
      null,
      "review",
    );
    insertAgent(db, {
      id: "planner",
      wave: "wave-1",
      status: "succeeded",
      strategy: "workflow",
      session: "ses-1",
      turns: 2,
      prompt: "SECRET PROMPT",
    });
    insertAgent(db, {
      id: "goal-worker",
      wave: "wave-2",
      status: "paused",
      strategy: "goal",
      turns: 3,
      prompt: "SECRET GOAL PROMPT",
      strategyInput: {
        goal: "Stabilize the suite",
        maxTurns: 6,
        verifier: { apiKey: "sk-verifier" },
      },
    });
    insertAgent(db, {
      id: "idle-worker",
      wave: "wave-2",
      status: "pending",
      strategy: "workflow",
      turns: 0,
      prompt: "SECRET IDLE PROMPT",
    });
    db.run(
      `INSERT INTO artifacts (run_id, id, declaration_json, state, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      "run-1",
      "summary",
      JSON.stringify({ id: "summary", type: "text", required: true }),
      "missing",
      1_500,
    );
    db.run(
      `INSERT INTO events (run_id, type, agent_id, data_json, at)
       VALUES (?, ?, ?, ?, ?)`,
      "run-1",
      "run.started",
      null,
      JSON.stringify({ message: "started" }),
      1_100,
    );
    db.run(
      `INSERT INTO events (run_id, type, agent_id, data_json, at)
       VALUES (?, ?, ?, ?, ?)`,
      "run-1",
      "gate.failed",
      "planner",
      JSON.stringify({
        message: "checksum mismatch",
        authorization: "Bearer topsecret",
        tokenCount: 3,
      }),
      1_500,
    );
    db.exec(`
      CREATE TABLE provider_history_sessions (
        provider TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        cursor TEXT,
        captured_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        truncated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, provider_session_id)
      );
      CREATE TABLE provider_history_records (
        provider TEXT NOT NULL,
        provider_session_id TEXT NOT NULL,
        provider_message_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        usage_input INTEGER,
        usage_output INTEGER,
        usage_cached_input INTEGER,
        usage_cache_write INTEGER,
        usage_reasoning INTEGER,
        usage_state TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, provider_session_id, provider_message_id)
      );
    `);
    db.run(
      `INSERT INTO provider_history_sessions
        (provider, provider_session_id, captured_at, status, truncated, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      "opencode",
      "ses-1",
      1_600,
      "ok",
      0,
      1_600,
      1_600,
    );
    db.run(
      `INSERT INTO provider_history_records
        (provider, provider_session_id, provider_message_id, seq, record_json,
         usage_input, usage_output, usage_reasoning, usage_state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "opencode",
      "ses-1",
      "msg-1",
      1,
      JSON.stringify({
        providerMessageId: "msg-1",
        role: "assistant",
        providerSessionId: "ses-1",
        text: "visible answer",
        textState: "complete",
        usage: { input: 10, output: 5, reasoning: 7 },
        usageState: "complete",
        unmappedCounters: [],
        parts: [
          {
            id: "p1",
            kind: "reasoning",
            state: "redacted",
            text: "SECRET REASONING TEXT",
            length: 7,
          },
          {
            id: "p2",
            kind: "tool",
            state: "omitted",
            text: "SECRET TOOL OUTPUT",
            name: "grep",
            status: "completed",
            arguments: { token: "sk-tool" },
          },
          {
            id: "p3",
            kind: "text",
            state: "complete",
            text: "visible part",
          },
        ],
        omissions: ["tool arguments are not retained"],
      }),
      10,
      5,
      7,
      "complete",
      1_600,
    );
  } finally {
    db.close();
  }
}

function insertAgent(
  db: Database,
  agent: {
    id: string;
    wave: string;
    status: string;
    strategy: string;
    turns: number;
    prompt: string;
    session?: string;
    strategyInput?: Record<string, unknown>;
  },
): void {
  db.run(
    `INSERT INTO agents
      (run_id, id, wave_id, spec_json, profile_id, profile_json, adapter,
       strategy, strategy_input_json, status, session_id, turns, created_at,
       started_at, finished_at, step_kind, attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    "run-1",
    agent.id,
    agent.wave,
    JSON.stringify({
      id: agent.id,
      prompt: agent.prompt,
      cwd: "/demo",
      ...(agent.strategy === "goal" ? { strategy: "goal" } : {}),
    }),
    "default",
    JSON.stringify({ model: "test-model", settings: {} }),
    "opencode",
    agent.strategy,
    agent.strategyInput === undefined
      ? null
      : JSON.stringify(agent.strategyInput),
    agent.status,
    agent.session ?? null,
    agent.turns,
    1_200,
    1_300,
    agent.status === "pending" ? null : 1_400,
    "agent",
    1,
  );
}

function fakeBoard(project: string) {
  const issue = {
    id: "af-1",
    title: "Fixture task",
    status: "open",
    description: "A safe read-only task",
  };
  return {
    createBoard: () => ({
      cwd: project,
      workspace: async () => ({
        cwd: project,
        beadsDir: join(project, ".beads"),
        location: project,
      }),
      ready: async () => [issue],
      show: async (id: string) => {
        if (id !== issue.id) {
          const error = new Error(`no issue ${id}`) as Error & { code: string };
          error.code = "NOT_FOUND";
          throw error;
        }
        return issue;
      },
      linked: async () => [issue],
      claim: async () => issue,
      status: async () => issue,
      close: async () => issue,
      unblock: async () => issue,
    }),
  };
}
