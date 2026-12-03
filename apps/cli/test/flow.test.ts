import { describe, expect, test } from "bun:test";
import { createFlow, normalizeAppendPlan } from "../src/flow";
import { CliError, TimeoutError, UsageError } from "../src/errors";
import type {
  AgentSnapshot,
  ClientLike,
  RunSnapshot,
  WaveSnapshot,
  Writer,
} from "../src/types";

function collector(): Writer & { text: string } {
  return {
    text: "",
    write(chunk: string | Uint8Array) {
      this.text +=
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    },
  };
}

function fakeClient(
  overrides: Partial<ClientLike> = {},
): ClientLike & { calls: unknown[] } {
  const calls: unknown[] = [];
  const client = {
    calls,
    start: async (request: unknown) => {
      calls.push(["start", request]);
      return { id: "run-1" };
    },
    runs: async () => [],
    status: async () => ({ id: "run-1", status: "running", waves: [] }),
    events: async () => [],
    append: async (id: string, request: unknown) => {
      calls.push(["append", id, request]);
      return { id, status: "running" };
    },
    send: async (id: string, agentId: string, options: unknown) => {
      calls.push(["send", id, agentId, options]);
      return { receipt: "receipt-1" };
    },
    seal: async (id: string) => {
      calls.push(["seal", id]);
      return { id, sealed: true };
    },
    cancel: async () => ({ ok: true }),
    resume: async () => ({ ok: true }),
    limits: async () => ({ groups: [] }),
    output: async () => ({ type: "text", value: "artifact" }),
    close: async () => undefined,
    ...overrides,
  };
  return client as ClientLike & { calls: unknown[] };
}

describe("flow facade", () => {
  test("start injects the CLI default profile only when omitted", async () => {
    const client = fakeClient();
    const flow = createFlow(client, { defaultProfile: "local" });
    await flow.start({ strategy: "agent", input: {} });
    await flow.start({ strategy: "agent", input: {}, profile: "other" });
    expect(client.calls[0]).toEqual([
      "start",
      { strategy: "agent", input: {}, profile: "local" },
    ]);
    expect(client.calls[1]).toEqual([
      "start",
      { strategy: "agent", input: {}, profile: "other" },
    ]);
  });

  test("start accepts an imported strategy and sends only its ID", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    const strategy = {
      id: "workflow",
      singleAdapter: true,
      compile: () => {
        throw new Error("compile must not run in the CLI process");
      },
    };

    await flow.start({ strategy, input: { waves: [] } });

    expect(client.calls[0]).toEqual([
      "start",
      { strategy: "workflow", input: { waves: [] } },
    ]);
  });

  test("start keeps the legacy string strategy ID", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    await flow.start({ strategy: "agent", input: {} });
    expect(client.calls[0]).toEqual([
      "start",
      { strategy: "agent", input: {} },
    ]);
  });

  test("start rejects an object without a usable strategy ID", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    await expect(
      flow.start({ strategy: {} as never, input: {} }),
    ).rejects.toBeInstanceOf(UsageError);
    await expect(
      flow.start({ strategy: "", input: {} }),
    ).rejects.toBeInstanceOf(UsageError);
    expect(client.calls).toEqual([]);
  });

  test("waitWave polls until the named wave is terminal", async () => {
    const statuses = [
      { id: "r", status: "running", waves: [{ id: "w", status: "running" }] },
      { id: "r", status: "running", waves: [{ id: "w", status: "completed" }] },
    ];
    const client = fakeClient({
      status: async () => statuses.shift() as never,
    });
    const flow = createFlow(client, { sleep: async () => undefined });
    const wave = await flow.waitWave("r", "w", { timeoutMs: 1000, pollMs: 1 });
    expect(wave).toEqual({
      id: "w",
      index: 0,
      status: "completed",
      agents: [],
    });
  });

  test("waitWave times out with a TIMEOUT error", async () => {
    let clock = 0;
    const client = fakeClient({
      status: async () => ({
        id: "r",
        status: "running",
        waves: [{ id: "w", status: "running" }],
      }),
    });
    const flow = createFlow(client, {
      sleep: async () => undefined,
      now: () => {
        const value = clock;
        clock += 100;
        return value;
      },
    });
    await expect(
      flow.waitWave("r", "w", { timeoutMs: 100, pollMs: 1 }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  test("send defaults to queue with a generated message ID", async () => {
    const client = fakeClient();
    const flow = createFlow(client, { randomUUID: () => "message-fixed" });
    await flow.send("r", "agent", "hello");
    expect(client.calls[0]).toEqual([
      "send",
      "r",
      "agent",
      {
        prompt: "hello",
        delivery: "queue",
        messageId: "message-fixed",
      },
    ]);
    await expect(flow.send("r", "agent", "")).rejects.toBeInstanceOf(
      UsageError,
    );
  });

  test("append accepts arrays, plans and single waves", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    await flow.append("r", []);
    await flow.append("r", { waves: [] });
    await flow.append("r", { id: "w", agents: [] });
    expect(client.calls).toEqual([
      ["append", "r", { waves: [] }],
      ["append", "r", { waves: [] }],
      ["append", "r", { waves: [{ id: "w", agents: [] }] }],
    ]);
  });

  test("append forwards trusted scripts and gates from a plan", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    const plan = {
      waves: [{ id: "verify", agents: [] }],
      scripts: [
        {
          id: "collect",
          waveId: "verify",
          kind: "script" as const,
          handler: "builtin.collect",
        },
      ],
      gates: [
        {
          id: "ok",
          waveId: "verify",
          kind: "gate" as const,
          handler: "builtin.ok",
        },
      ],
    };

    await flow.append("r", plan);

    expect(client.calls[0]).toEqual(["append", "r", plan]);
    expect(normalizeAppendPlan(plan)).toEqual(plan);
    expect(normalizeAppendPlan({ waves: [], scripts: [], gates: [] })).toEqual({
      waves: [],
      scripts: [],
      gates: [],
    });
  });

  test("append rejects a non-array scripts or gates payload", async () => {
    const flow = createFlow(fakeClient());
    await expect(
      flow.append("r", { waves: [], scripts: {} } as never),
    ).rejects.toBeInstanceOf(UsageError);
    await expect(
      flow.append("r", { waves: [], gates: "nope" } as never),
    ).rejects.toBeInstanceOf(UsageError);
  });

  test("append accepts canonical AgentSpec fields such as preset", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    await flow.append("r", [
      {
        id: "w",
        agents: [
          {
            id: "a",
            prompt: "work",
            cwd: "/tmp",
            preset: "reviewer",
          },
        ],
      },
    ]);
    expect(client.calls[0]).toEqual([
      "append",
      "r",
      {
        waves: [
          {
            id: "w",
            agents: [
              {
                id: "a",
                prompt: "work",
                cwd: "/tmp",
                preset: "reviewer",
              },
            ],
          },
        ],
      },
    ]);
  });

  test("output routes selected artifact bytes to a writer", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    const stdout = collector();
    const normalized = await flow.output("r", "a", { stdout });
    expect(stdout.text).toBe("artifact");
    expect(normalized).toEqual({ type: "text", value: "artifact" });
  });

  test("start normalizes legacy aliases into a canonical snapshot", async () => {
    const client = fakeClient();
    client.start = async () => ({
      runId: "legacy-run",
      state: "succeeded",
      waves: {
        inspect: {
          state: "done",
          agents: [
            {
              agentId: "worker",
              state: "success",
              turns: 2,
              strategy: "agent",
              adapter: "opencode",
              prompt: "work",
              result: { status: "succeeded", text: "ok" },
            },
          ],
        },
      },
    });
    const flow = createFlow(client);

    const snapshot: RunSnapshot = await flow.start({
      strategy: "agent",
      input: {},
    });
    expect(snapshot.id).toBe("legacy-run");
    expect(snapshot.status).toBe("completed");
    expect(snapshot.runId).toBe("legacy-run");
    expect(snapshot.state).toBe("completed");
    expect(snapshot.waves).toEqual([
      {
        id: "inspect",
        index: 0,
        status: "completed",
        agents: [
          {
            id: "worker",
            waveId: "inspect",
            status: "succeeded",
            turns: 2,
            strategy: "agent",
            adapter: "opencode",
            prompt: "work",
            result: { status: "succeeded", text: "ok" },
          },
        ],
      },
    ]);
    const agents: AgentSnapshot[] = snapshot.agents;
    expect(agents).toHaveLength(1);
  });

  test("status exposes exact canonical wave and agent types", async () => {
    const client = fakeClient();
    const flow = createFlow(client);

    const snapshot: RunSnapshot = await flow.status("run-1");
    const waves: WaveSnapshot[] = snapshot.waves;
    const agents: AgentSnapshot[] = snapshot.agents;
    expect(waves).toEqual([]);
    expect(agents).toEqual([]);
    expect(snapshot.strategy).toBe("");
    expect(snapshot.adapter).toBe("");
    expect(snapshot.sealed).toBe(false);
  });

  test("waitWave returns the normalized wave and runs normalizes lists", async () => {
    const client = fakeClient({
      status: async () => ({
        id: "r",
        status: "running",
        waves: [
          {
            id: "w",
            status: "done",
            agents: [
              {
                id: "a",
                status: "success",
                turns: 1,
                strategy: "agent",
                adapter: "opencode",
                prompt: "p",
              },
            ],
          },
        ],
      }),
      runs: async () => ({
        runs: [
          {
            runId: "r",
            state: "running",
            waves: [],
          },
        ],
      }),
    });
    const flow = createFlow(client);

    const wave = await flow.waitWave("r", "w");
    expect(wave).toEqual({
      id: "w",
      index: 0,
      status: "completed",
      agents: [
        {
          id: "a",
          waveId: "w",
          status: "succeeded",
          turns: 1,
          strategy: "agent",
          adapter: "opencode",
          prompt: "p",
        },
      ],
    });

    const runs: RunSnapshot[] = await flow.runs();
    expect(runs.map((run) => run.id)).toEqual(["r"]);
  });

  test("status and waitWave preserve wave hole and step results", async () => {
    const step = {
      runId: "r",
      waveId: "verify",
      stepId: "collect",
      kind: "script" as const,
      handler: "builtin.collect",
      handlerVersion: "1",
      status: "succeeded" as const,
      attemptId: "attempt-1",
      startedAt: 1,
      finishedAt: 2,
    };
    const snapshot = {
      id: "r",
      status: "completed",
      waves: [
        {
          id: "verify",
          index: 0,
          status: "completed",
          hole: false,
          steps: [step],
          agents: [],
        },
        {
          id: "reserved",
          index: 1,
          status: "pending",
          hole: true,
          steps: [],
          agents: [],
        },
      ],
    };
    const client = fakeClient({ status: async () => snapshot });
    const flow = createFlow(client);

    const status = await flow.status("r");
    expect(status.waves[0]!.steps).toEqual([step]);
    expect(status.waves[0]!.hole).toBe(false);
    expect(status.waves[1]!.hole).toBe(true);

    const wave = await flow.waitWave("r", "verify");
    expect((wave as WaveSnapshot).steps).toEqual([step]);
    expect((wave as WaveSnapshot).hole).toBe(false);
  });

  test("rejects a snapshot without an id at the wire boundary", async () => {
    const client = fakeClient({
      status: async () => ({ status: "running", waves: [] }),
    });
    const flow = createFlow(client);
    await expect(flow.status("r")).rejects.toBeInstanceOf(CliError);
  });
});
