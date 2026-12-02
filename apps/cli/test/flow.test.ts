import { describe, expect, test } from "bun:test";
import { createFlow } from "../src/flow";
import { TimeoutError, UsageError } from "../src/errors";
import type { ClientLike, Writer } from "../src/types";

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
    expect(wave).toEqual({ id: "w", status: "completed" });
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

  test("output routes selected artifact bytes to a writer", async () => {
    const client = fakeClient();
    const flow = createFlow(client);
    const stdout = collector();
    const normalized = await flow.output("r", "a", { stdout });
    expect(stdout.text).toBe("artifact");
    expect(normalized).toEqual({ type: "text", value: "artifact" });
  });
});
