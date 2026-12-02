import { describe, expect, test } from "bun:test";
import { createOpenCodeAdapter } from "../src/index";
import {
  OpenCodeAmbiguousAdmissionError,
  OpenCodeConfigError,
  OpenCodeHttpError,
  OpenCodeRateLimitError,
} from "../src/errors";
import {
  jsonResponse,
  makeAgent,
  makeProfile,
  MockFetch,
  openSseResponse,
  sseEvent,
  sseResponse,
} from "./helpers";

const SESSION = "ses_1";
const TURN = "turn_1";
const RECEIPT = "msg_user_1";

function fastOptions(mock: MockFetch, overrides: Record<string, unknown> = {}) {
  return {
    fetch: mock.handler,
    pollIntervalMs: 1,
    useWaitEndpoint: false,
    timeouts: { turnMs: 60, sessionReadyMs: 60, waitMs: 60, requestMs: 1_000 },
    ...overrides,
  };
}

function userMessage(id = RECEIPT) {
  return {
    id,
    type: "user",
    sessionID: SESSION,
    text: "Do the thing",
    time: { created: 900 },
  };
}

function assistantMessage(
  id: string,
  parentID: string,
  text: string,
  options: { completed?: number; error?: string; finish?: string } = {},
) {
  return {
    id,
    type: "assistant",
    sessionID: SESSION,
    parentID,
    parts: [{ type: "text", text }],
    ...(options.finish === undefined ? {} : { finish: options.finish }),
    time: {
      created: 1_000,
      ...(options.completed !== undefined
        ? { completed: options.completed }
        : {}),
    },
    ...(options.error ? { error: { message: options.error } } : {}),
  };
}

describe("open", () => {
  test("creates a native session and polls until the concrete model appears", async () => {
    const mock = new MockFetch();
    let sessionReads = 0;
    mock.on("POST", "/api/session", (request) => {
      expect(request.body).toEqual({
        title: "agent-1",
        location: { directory: "/tmp/work" },
        model: { providerID: "openai", id: "gpt-4.1" },
      });
      return jsonResponse({
        id: SESSION,
        model: { providerID: "openai", id: "gpt-4.1" },
      });
    });
    mock.on("GET", `/api/session/${SESSION}`, () => {
      sessionReads += 1;
      return sessionReads === 1
        ? jsonResponse({ id: SESSION })
        : jsonResponse({
            data: {
              id: SESSION,
              model: { providerID: "openai", id: "gpt-4.1" },
            },
          });
    });

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const sessionId = await adapter.open(makeAgent(), makeProfile());

    expect(sessionId).toBe(SESSION);
    expect(sessionReads).toBe(2);
  });

  test("passes session permissions and attaches session-only module instructions", async () => {
    const mock = new MockFetch();
    mock.on("POST", "/api/session", (request) => {
      expect(request.body).toMatchObject({
        title: "agent-1",
        location: { directory: "/tmp/work" },
        permissions: [{ action: "shell", resource: "bd *", effect: "deny" }],
      });
      return jsonResponse({
        id: SESSION,
        model: { providerID: "openai", id: "gpt-4.1" },
      });
    });
    mock.on("GET", `/api/session/${SESSION}`, () =>
      jsonResponse({
        id: SESSION,
        model: { providerID: "openai", id: "gpt-4.1" },
      }),
    );
    mock.on(
      "PUT",
      `/api/experimental/session/${SESSION}/instructions/entries/agentflow_modules`,
      (request) => {
        expect(request.body).toEqual({ value: "Module instructions." });
        return new Response(null, { status: 204 });
      },
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await expect(
      adapter.open(makeAgent(), makeProfile(), {
        instructions: "Module instructions.",
        permissions: [{ action: "shell", resource: "bd *", effect: "deny" }],
      }),
    ).resolves.toBe(SESSION);
    expect(
      mock.count(
        "PUT",
        `/api/experimental/session/${SESSION}/instructions/entries/agentflow_modules`,
      ),
    ).toBe(1);
  });

  test("does not attach instructions or permissions without a session configuration", async () => {
    const mock = new MockFetch();
    mock.on("POST", "/api/session", (request) => {
      expect(request.body).not.toHaveProperty("permissions");
      return jsonResponse({
        id: SESSION,
        model: { providerID: "openai", id: "gpt-4.1" },
      });
    });
    mock.on("GET", `/api/session/${SESSION}`, () =>
      jsonResponse({
        id: SESSION,
        model: { providerID: "openai", id: "gpt-4.1" },
      }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await expect(adapter.open(makeAgent(), makeProfile())).resolves.toBe(
      SESSION,
    );
    expect(mock.count("PUT", /instructions\/entries\/agentflow_modules/)).toBe(
      0,
    );
  });

  test("accepts wrapped session creation and a string model", async () => {
    const mock = new MockFetch();
    mock.on("POST", "/api/session", () =>
      jsonResponse({ data: { session: { id: SESSION } } }),
    );
    mock.on("GET", `/api/session/${SESSION}`, () =>
      jsonResponse({ data: { id: SESSION, model: "openai/gpt-4.1" } }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await expect(adapter.open(makeAgent(), makeProfile())).resolves.toBe(
      SESSION,
    );
  });

  test("rejects a non-loopback endpoint before any network call", async () => {
    const mock = new MockFetch();
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const profile = makeProfile({
      settings: { endpoint: "http://192.0.2.10:4096" },
    });

    await expect(adapter.open(makeAgent(), profile)).rejects.toBeInstanceOf(
      OpenCodeConfigError,
    );
    expect(mock.calls).toHaveLength(0);
  });

  test("rejects endpoints with embedded credentials", async () => {
    const mock = new MockFetch();
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const profile = makeProfile({
      settings: { endpoint: "http://user:pass@127.0.0.1:4096" },
    });

    await expect(adapter.open(makeAgent(), profile)).rejects.toBeInstanceOf(
      OpenCodeConfigError,
    );
  });

  test("refuses a concrete model mismatch", async () => {
    const mock = new MockFetch();
    mock.on("POST", "/api/session", () => jsonResponse({ id: SESSION }));
    mock.on("GET", `/api/session/${SESSION}`, () =>
      jsonResponse({ data: { id: SESSION, model: "other/model" } }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await expect(
      adapter.open(makeAgent(), makeProfile()),
    ).rejects.toBeInstanceOf(OpenCodeConfigError);
  });

  test("requires a concrete default model", async () => {
    const mock = new MockFetch();
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const profile = makeProfile({ model: undefined });

    await expect(adapter.open(makeAgent(), profile)).rejects.toBeInstanceOf(
      OpenCodeConfigError,
    );
    expect(mock.calls).toHaveLength(0);
  });

  test("resolves a named endpoint and an auth reference", async () => {
    const mock = new MockFetch();
    mock.on("POST", "/api/session", (request) => {
      expect(request.headers.authorization).toBe("Bearer test-token");
      return jsonResponse({ id: SESSION });
    });
    mock.on("GET", `/api/session/${SESSION}`, () =>
      jsonResponse({ data: { id: SESSION, model: "openai/gpt-4.1" } }),
    );

    const adapter = createOpenCodeAdapter(
      fastOptions(mock, {
        endpoints: { local: "http://localhost:4096" },
        resolveCredential: (ref: string) =>
          ref === "local-token" ? "test-token" : undefined,
      }),
    );
    const profile = makeProfile({
      settings: {
        endpointName: "local",
        auth: { type: "bearer", ref: "local-token" },
      },
    });

    await expect(adapter.open(makeAgent(), profile)).resolves.toBe(SESSION);
  });

  test("refuses an auth reference when no resolver was supplied", async () => {
    const mock = new MockFetch();
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const profile = makeProfile({
      settings: { auth: { type: "bearer", ref: "local-token" } },
    });

    await expect(adapter.open(makeAgent(), profile)).rejects.toBeInstanceOf(
      OpenCodeConfigError,
    );
    expect(mock.calls).toHaveLength(0);
  });

  test("reports an unknown endpoint name instead of probing ports", async () => {
    const mock = new MockFetch();
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const profile = makeProfile({
      settings: { endpoint: undefined, endpointName: "missing" },
    });

    await expect(adapter.open(makeAgent(), profile)).rejects.toBeInstanceOf(
      OpenCodeConfigError,
    );
    expect(mock.calls).toHaveLength(0);
  });
});

describe("turn", () => {
  test("submits a queued prompt, observes the receipt, and groups assistant text", async () => {
    const mock = new MockFetch();
    let messageReads = 0;
    mock.on("GET", `/api/session/${SESSION}/message`, () => {
      messageReads += 1;
      return messageReads === 1
        ? jsonResponse({ data: [] })
        : jsonResponse({
            data: [
              userMessage(),
              assistantMessage("msg_asst_1", RECEIPT, "Hello world"),
            ],
          });
    });
    mock.on("GET", "/api/event", () => sseResponse([]));
    mock.on("POST", `/api/session/${SESSION}/prompt`, (request) => {
      expect(request.body).toEqual({ text: "Do the thing", delivery: "queue" });
      return jsonResponse({ id: RECEIPT, type: "user", sessionID: SESSION });
    });
    mock.on("POST", `/api/experimental/session/${SESSION}/wait`, () =>
      jsonResponse({ status: "completed" }),
    );

    const adapter = createOpenCodeAdapter(
      fastOptions(mock, { useWaitEndpoint: true }),
    );
    const receipts: string[] = [];
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
      prompt: "Do the thing",
      onReceipt: (id) => receipts.push(id),
    });

    expect(result).toEqual({ status: "succeeded", text: "Hello world" });
    expect(receipts).toEqual([RECEIPT]);
    expect(mock.count("POST", `/api/session/${SESSION}/prompt`)).toBe(1);
    expect(messageReads).toBe(2);
  });

  test("does not finish on a completed intermediate tool-call step", async () => {
    const mock = new MockFetch();
    let messageReads = 0;
    const intermediate = assistantMessage("msg_asst_tool", RECEIPT, "", {
      completed: 1_100,
      finish: "tool-calls",
    });
    const final = assistantMessage(
      "msg_asst_final",
      RECEIPT,
      '{"agentflowTool":{"name":"beads.ready","arguments":{}}}',
      { completed: 1_200 },
    );
    mock.on("GET", `/api/session/${SESSION}/message`, () => {
      messageReads += 1;
      if (messageReads === 1) return jsonResponse({ data: [] });
      if (messageReads === 2) {
        return jsonResponse({ data: [userMessage(), intermediate] });
      }
      return jsonResponse({ data: [userMessage(), intermediate, final] });
    });
    mock.on("POST", `/api/experimental/session/${SESSION}/wait`, () =>
      jsonResponse({}),
    );
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ id: RECEIPT, type: "user", sessionID: SESSION }),
    );

    const adapter = createOpenCodeAdapter(
      fastOptions(mock, { useWaitEndpoint: true }),
    );
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
      prompt: "Do the thing",
    });

    expect(result.status).toBe("succeeded");
    expect(result.text).toContain("agentflowTool");
    expect(messageReads).toBeGreaterThanOrEqual(3);
  });

  test("returns explicit 429 rejection with safeToRetry before admission", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({ data: [] }),
    );
    mock.on("GET", "/api/event", () => sseResponse([]));
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ error: { message: "concurrency limit reached" } }, 429, {
        "retry-after": "3",
      }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
      prompt: "Do the thing",
    });

    expect(result.status).toBe("rate_limited");
    expect(result.rateLimit).toEqual({
      reason: "concurrency",
      retryAfterMs: 3_000,
      safeToRetry: true,
    });
    expect(mock.count("POST", `/api/session/${SESSION}/prompt`)).toBe(1);
  });

  test("maps transport failure after submission to an ambiguous interruption", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({ data: [] }),
    );
    mock.on("GET", "/api/event", () => sseResponse([]));
    mock.on("POST", `/api/session/${SESSION}/prompt`, () => {
      throw new Error("socket hang up");
    });

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
      prompt: "Do the thing",
    });

    expect(result.status).toBe("interrupted");
    expect(result.error).toContain("ambiguous");
    expect(mock.count("POST", `/api/session/${SESSION}/prompt`)).toBe(1);
  });

  test("ignores an older terminal event and completes on the scoped receipt", async () => {
    const mock = new MockFetch();
    const oldAssistant = assistantMessage(
      "msg_old",
      "msg_user_old",
      "old answer",
      {
        completed: 800,
      },
    );
    let messageReads = 0;
    mock.on("GET", `/api/session/${SESSION}/message`, () => {
      messageReads += 1;
      return messageReads === 1
        ? jsonResponse({ data: [userMessage("msg_user_old"), oldAssistant] })
        : jsonResponse({
            data: [
              userMessage("msg_user_old"),
              oldAssistant,
              userMessage(),
              assistantMessage("msg_asst_1", RECEIPT, "new answer", {
                completed: 1_100,
              }),
            ],
          });
    });
    mock.on("GET", "/api/event", () =>
      sseResponse([
        sseEvent("session.execution.completed", {
          properties: {
            sessionID: SESSION,
            messageID: "msg_old",
            time: { completed: 800 },
          },
        }),
        sseEvent("session.execution.completed", {
          properties: { sessionID: SESSION, receiptID: "msg_user_other" },
        }),
        sseEvent("session.execution.completed", {
          properties: {
            sessionID: SESSION,
            receiptID: RECEIPT,
            messageID: "msg_asst_1",
          },
        }),
      ]),
    );
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ id: RECEIPT, type: "user", sessionID: SESSION }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const events: string[] = [];
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
      onEvent: (event) => events.push(event.type),
    });

    expect(result.status).toBe("succeeded");
    expect(result.text).toBe("new answer");
    expect(events).toContain("session.execution.completed");
  });

  test("does not attribute an older terminal event when no scoped event arrives", async () => {
    const mock = new MockFetch();
    const oldAssistant = assistantMessage(
      "msg_old",
      "msg_user_old",
      "old answer",
      {
        completed: 800,
      },
    );
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({ data: [userMessage("msg_user_old"), oldAssistant] }),
    );
    mock.on("GET", "/api/event", () =>
      sseResponse([
        sseEvent("session.execution.completed", {
          properties: { sessionID: SESSION, receiptID: "msg_user_old" },
        }),
      ]),
    );
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ id: RECEIPT, type: "user", sessionID: SESSION }),
    );

    const adapter = createOpenCodeAdapter(
      fastOptions(mock, { timeouts: { turnMs: 30, requestMs: 1_000 } }),
    );
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
    });

    expect(result.status).toBe("interrupted");
    expect(result.error).toContain("timed out");
  });

  test("emits provider.rate_limit for a confirmed retry.scheduled event without resubmitting", async () => {
    const mock = new MockFetch();
    let messageReads = 0;
    mock.on("GET", `/api/session/${SESSION}/message`, () => {
      messageReads += 1;
      return jsonResponse({
        data:
          messageReads === 1
            ? []
            : [
                userMessage(),
                assistantMessage("msg_asst_1", RECEIPT, "done", {
                  completed: 1_100,
                }),
              ],
      });
    });
    mock.on("GET", "/api/event", () =>
      sseResponse([
        sseEvent("session.execution.retry.scheduled", {
          properties: {
            sessionID: SESSION,
            receiptID: RECEIPT,
            status: 429,
            reason: "concurrency",
            retryAfterMs: 750,
          },
        }),
        sseEvent("session.execution.completed", {
          properties: { sessionID: SESSION, receiptID: RECEIPT },
        }),
      ]),
    );
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ id: RECEIPT, type: "user", sessionID: SESSION }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const events: Array<{ type: string; data?: unknown }> = [];
    const result = await adapter.turn({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
      onEvent: (event) => events.push(event),
    });

    expect(result.status).toBe("succeeded");
    expect(events).toContainEqual({
      type: "provider.rate_limit",
      data: { reason: "concurrency", retryAfterMs: 750 },
    });
    expect(mock.count("POST", `/api/session/${SESSION}/prompt`)).toBe(1);
  });

  test("closes an open SSE stream and pending wait without unhandled rejection", async () => {
    const mock = new MockFetch();
    let messageReads = 0;
    mock.on("GET", `/api/session/${SESSION}/message`, () => {
      messageReads += 1;
      return jsonResponse({
        data:
          messageReads === 1
            ? []
            : [
                userMessage(),
                assistantMessage("msg_asst_1", RECEIPT, "done", {
                  completed: 1_100,
                }),
              ],
      });
    });
    const sse = openSseResponse([": heartbeat\n\n"]);
    mock.on("GET", "/api/event", () => sse.response);
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ id: RECEIPT, type: "user", sessionID: SESSION }),
    );
    mock.on("POST", `/api/experimental/session/${SESSION}/wait`, (request) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = request.signal;
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
      });
    });

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const adapter = createOpenCodeAdapter(
        fastOptions(mock, { useWaitEndpoint: true }),
      );
      const result = await adapter.turn({
        sessionId: SESSION,
        turnId: TURN,
        agent: makeAgent(),
        profile: makeProfile(),
        prompt: "Do the thing",
      });

      expect(result.status).toBe("succeeded");
      await Promise.race([
        sse.cancelled,
        new Promise<void>((resolve) => setTimeout(resolve, 100)),
      ]);
      expect(sse.canceled()).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      sse.close();
    }
  });
});

describe("reconcile", () => {
  test("recovers a terminal assistant message scoped by receipt", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({
        data: [
          userMessage("msg_user_old"),
          assistantMessage("msg_old", "msg_user_old", "old answer", {
            completed: 800,
          }),
          userMessage(),
          assistantMessage("msg_asst_1", RECEIPT, "recovered", {
            completed: 1_100,
          }),
        ],
      }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.reconcile({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
      receipt: RECEIPT,
    });

    expect(result).toEqual({ status: "succeeded", text: "recovered" });
  });

  test("returns undefined while the scoped turn has no terminal message", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({
        data: [
          userMessage(),
          assistantMessage("msg_asst_1", RECEIPT, "still going"),
        ],
      }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.reconcile({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
      receipt: RECEIPT,
    });

    expect(result).toBeUndefined();
  });

  test("returns undefined without a receipt", async () => {
    const mock = new MockFetch();
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.reconcile({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
    });
    expect(result).toBeUndefined();
    expect(mock.calls).toHaveLength(0);
  });

  test("does not attribute an unattached assistant message when the receipt is absent", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({
        data: [
          {
            id: "msg_unrelated",
            type: "assistant",
            sessionID: SESSION,
            text: "unrelated",
            time: { created: 1_000, completed: 1_100 },
          },
        ],
      }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.reconcile({
      sessionId: SESSION,
      turnId: TURN,
      agent: makeAgent(),
      profile: makeProfile(),
      prompt: "Do the thing",
      receipt: RECEIPT,
    });

    expect(result).toBeUndefined();
  });
});

describe("send and cancel", () => {
  test("sends a steer message with explicit delivery", async () => {
    const mock = new MockFetch();
    mock.on("POST", `/api/session/${SESSION}/prompt`, (request) => {
      expect(request.body).toEqual({ text: "adjust", delivery: "steer" });
      return jsonResponse({ data: { id: "msg_send_1" } });
    });

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const result = await adapter.send({
      sessionId: SESSION,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
      prompt: "adjust",
      delivery: "steer",
      messageId: "local-message-1",
    });

    expect(result).toEqual({ receipt: "msg_send_1" });
  });

  test("throws a typed explicit rate-limit error for send", async () => {
    const mock = new MockFetch();
    mock.on("POST", `/api/session/${SESSION}/prompt`, () =>
      jsonResponse({ error: { message: "quota exhausted" } }, 429, {
        "retry-after": "1.5",
      }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const promise = adapter.send({
      sessionId: SESSION,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
      prompt: "adjust",
      delivery: "queue",
      messageId: "local-message-2",
    });

    await expect(promise).rejects.toBeInstanceOf(OpenCodeRateLimitError);
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(OpenCodeRateLimitError);
      const rateLimit = (error as OpenCodeRateLimitError).rateLimit;
      expect(rateLimit.reason).toBe("quota");
      expect(rateLimit.retryAfterMs).toBe(1_500);
      expect(rateLimit.safeToRetry).toBe(true);
    }
  });

  test("interrupts the native session", async () => {
    const mock = new MockFetch();
    mock.on(
      "POST",
      `/api/session/${SESSION}/interrupt`,
      () => new Response(null, { status: 204 }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await adapter.cancel({
      sessionId: SESSION,
      agent: makeAgent(),
      profile: makeProfile({ settings: { eventStream: false } }),
    });

    expect(mock.count("POST", `/api/session/${SESSION}/interrupt`)).toBe(1);
  });

  test("treats a transport failure on send as ambiguous admission", async () => {
    const mock = new MockFetch();
    mock.on("POST", `/api/session/${SESSION}/prompt`, () => {
      throw new Error("connection reset");
    });

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await expect(
      adapter.send({
        sessionId: SESSION,
        agent: makeAgent(),
        profile: makeProfile({ settings: { eventStream: false } }),
        prompt: "adjust",
        delivery: "queue",
        messageId: "local-message-3",
      }),
    ).rejects.toBeInstanceOf(OpenCodeAmbiguousAdmissionError);
  });

  test("surfaces a non-idempotent interrupt failure", async () => {
    const mock = new MockFetch();
    mock.on("POST", `/api/session/${SESSION}/interrupt`, () =>
      jsonResponse({ error: { message: "boom" } }, 500),
    );
    const adapter = createOpenCodeAdapter(fastOptions(mock));
    await expect(
      adapter.cancel({
        sessionId: SESSION,
        agent: makeAgent(),
        profile: makeProfile({ settings: { eventStream: false } }),
      }),
    ).rejects.toBeInstanceOf(OpenCodeHttpError);
  });
});

describe("doctor", () => {
  test("reports a reachable profile with a known model catalogue", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () =>
      jsonResponse({ data: [{ providerID: "openai", id: "gpt-4.1" }] }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const report = (await adapter.doctor(makeProfile())) as Record<
      string,
      unknown
    >;

    expect(report.ok).toBe(true);
    expect(report.reachable).toBe(true);
    expect(report.modelListing).toBe("available");
    expect(report.modelAvailable).toBe(true);
    expect(report.configuredModel).toBe("openai/gpt-4.1");
  });

  test("is honest when the model catalogue endpoint is unavailable", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () =>
      jsonResponse({ error: "not found" }, 404),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const report = (await adapter.doctor(makeProfile())) as Record<
      string,
      unknown
    >;

    expect(report.reachable).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.modelListing).toBe("unavailable");
    expect((report.limitations as string[]).join(" ")).toContain("/api/model");
  });

  test("reports an unreachable endpoint without leaking auth", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () => {
      throw new Error("connection refused");
    });

    const adapter = createOpenCodeAdapter(
      fastOptions(mock, {
        resolveCredential: () => "test-token",
      }),
    );
    const report = (await adapter.doctor(
      makeProfile({
        settings: {
          auth: { type: "bearer", ref: "local-token" },
        },
      }),
    )) as Record<string, unknown>;

    expect(report.ok).toBe(false);
    expect(report.reachable).toBe(false);
    expect(JSON.stringify(report)).not.toContain("test-token");
  });

  test("reports a configured model that is missing from the catalogue", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () =>
      jsonResponse({ data: [{ providerID: "openai", id: "other-model" }] }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const report = (await adapter.doctor(makeProfile())) as Record<
      string,
      unknown
    >;

    expect(report.ok).toBe(false);
    expect(report.modelAvailable).toBe(false);
    expect((report.limitations as string[]).join(" ")).toContain("not present");
  });

  test("fails doctor on HTTP 401 and 403 even when a model is configured", async () => {
    for (const status of [401, 403]) {
      const mock = new MockFetch();
      mock.on("GET", "/api/model", () =>
        jsonResponse({ error: { message: "unauthorized" } }, status),
      );

      const adapter = createOpenCodeAdapter(fastOptions(mock));
      const report = (await adapter.doctor(makeProfile())) as Record<
        string,
        unknown
      >;

      expect(report.reachable).toBe(true);
      expect(report.ok).toBe(false);
      expect((report.limitations as string[]).join(" ")).toContain(
        `HTTP ${status}`,
      );
    }
  });

  test("passes the profile directory as a location query to /api/model", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () =>
      jsonResponse({ data: [{ providerID: "openai", id: "gpt-4.1" }] }),
    );

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const report = (await adapter.doctor(
      makeProfile({ settings: { directory: "/tmp/work" } }),
    )) as Record<string, unknown>;

    const call = mock.calls.find(
      (candidate) => candidate.path === "/api/model",
    );
    expect(call?.searchParams["location[directory]"]).toBe("/tmp/work");
    expect(report.directory).toBe("/tmp/work");
    expect(report.ok).toBe(true);
  });

  test("falls back to the configured execution-context cwd for the location query", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () =>
      jsonResponse({ data: [{ providerID: "openai", id: "gpt-4.1" }] }),
    );

    const adapter = createOpenCodeAdapter(
      fastOptions(mock, { defaultCwd: "/tmp/default-context" }),
    );
    await adapter.doctor(makeProfile());

    const call = mock.calls.find(
      (candidate) => candidate.path === "/api/model",
    );
    expect(call?.searchParams["location[directory]"]).toBe(
      "/tmp/default-context",
    );
  });

  test("never claims catalogue verification on an empty result", async () => {
    const mock = new MockFetch();
    mock.on("GET", "/api/model", () => jsonResponse({ data: [] }));

    const adapter = createOpenCodeAdapter(fastOptions(mock));
    const report = (await adapter.doctor(makeProfile())) as Record<
      string,
      unknown
    >;

    expect(report.ok).toBe(false);
    expect(report.modelListing).toBe("unavailable");
    expect(report.modelAvailable).toBeUndefined();
    expect((report.limitations as string[]).join(" ")).toContain("no models");
  });
});
