import { describe, expect, test } from "bun:test";
import {
  extractActiveCatalogue,
  assistantMessagesForScope,
  classifyRateLimit,
  extractModelListing,
  normalizeEvent,
  parseRetryAfter,
  retryScheduledFromEvent,
  terminalFromEvent,
  terminalFromMessage,
  type MessageScope,
} from "../src/normalize";

function scope(overrides: Partial<MessageScope> = {}): MessageScope {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    receiptId: "msg_user_1",
    baselineIds: new Set(),
    baselineAt: 1_000_000,
    acceptedAt: 1_100,
    ...overrides,
  };
}

describe("event scoping", () => {
  test("accepts a terminal event tied to the receipt", () => {
    const event = normalizeEvent({
      type: "session.execution.completed",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1" },
    });
    expect(event).toBeDefined();
    expect(terminalFromEvent(event!, scope())).toEqual({
      status: "succeeded",
      error: undefined,
      source: "event",
    });
  });

  test("rejects a terminal event for another receipt", () => {
    const event = normalizeEvent({
      type: "session.execution.completed",
      properties: { sessionID: "ses_1", receiptID: "msg_user_other" },
    });
    expect(terminalFromEvent(event!, scope())).toBeUndefined();
  });

  test("rejects an old unscoped event that names a baseline message", () => {
    const event = normalizeEvent({
      type: "session.execution.completed",
      properties: { sessionID: "ses_1", messageID: "msg_old" },
    });
    expect(
      terminalFromEvent(event!, scope({ baselineIds: new Set(["msg_old"]) })),
    ).toBeUndefined();
  });

  test("rejects a terminal event whose timestamp predates the baseline", () => {
    const event = normalizeEvent({
      type: "session.execution.completed",
      properties: { sessionID: "ses_1", time: { completed: 100 } },
    });
    expect(terminalFromEvent(event!, scope())).toBeUndefined();
  });

  test("does not treat inbox or started events as terminal", () => {
    const inbox = normalizeEvent({
      type: "session.inbox.queued",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1" },
    });
    const started = normalizeEvent({
      type: "session.execution.started",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1" },
    });
    expect(terminalFromEvent(inbox!, scope())).toBeUndefined();
    expect(terminalFromEvent(started!, scope())).toBeUndefined();
  });

  test("maps failed and interrupted execution events", () => {
    const failed = normalizeEvent({
      type: "session.execution.failed",
      properties: {
        sessionID: "ses_1",
        receiptID: "msg_user_1",
        error: "boom",
      },
    });
    const interrupted = normalizeEvent({
      type: "session.execution.interrupted",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1" },
    });
    expect(terminalFromEvent(failed!, scope())?.status).toBe("failed");
    expect(terminalFromEvent(interrupted!, scope())?.status).toBe(
      "interrupted",
    );
  });

  test("treats incomplete execution as interrupted, not success", () => {
    const event = normalizeEvent({
      type: "session.execution.finished",
      properties: {
        sessionID: "ses_1",
        receiptID: "msg_user_1",
        status: "incomplete",
      },
    });
    expect(terminalFromEvent(event!, scope())?.status).toBe("interrupted");
  });

  test("does not treat step or tool success events as terminal", () => {
    const step = normalizeEvent({
      type: "session.execution.step.ended",
      properties: {
        sessionID: "ses_1",
        receiptID: "msg_user_1",
        status: "completed",
      },
    });
    const tool = normalizeEvent({
      type: "session.execution.tool.success",
      properties: {
        sessionID: "ses_1",
        receiptID: "msg_user_1",
        status: "success",
      },
    });
    expect(terminalFromEvent(step!, scope())).toBeUndefined();
    expect(terminalFromEvent(tool!, scope())).toBeUndefined();
  });

  test("maps explicit session.idle and session.error events", () => {
    const idle = normalizeEvent({
      type: "session.idle",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1" },
    });
    const failure = normalizeEvent({
      type: "session.error",
      properties: {
        sessionID: "ses_1",
        receiptID: "msg_user_1",
        error: "boom",
      },
    });
    expect(terminalFromEvent(idle!, scope())?.status).toBe("succeeded");
    expect(terminalFromEvent(failure!, scope())).toEqual({
      status: "failed",
      error: "boom",
      source: "event",
    });
  });

  test("classifies only confirmed 429 retry.scheduled events", () => {
    const confirmed = normalizeEvent({
      type: "session.execution.retry.scheduled",
      properties: {
        sessionID: "ses_1",
        receiptID: "msg_user_1",
        status: 429,
        reason: "concurrency",
        retryAfterMs: 500,
      },
    });
    expect(retryScheduledFromEvent(confirmed!)).toEqual({
      reason: "concurrency",
      retryAfterMs: 500,
    });

    const unconfirmed = normalizeEvent({
      type: "session.execution.retry.scheduled",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1", status: 503 },
    });
    expect(retryScheduledFromEvent(unconfirmed!)).toBeUndefined();

    const unrelated = normalizeEvent({
      type: "session.execution.completed",
      properties: { sessionID: "ses_1", receiptID: "msg_user_1" },
    });
    expect(retryScheduledFromEvent(unrelated!)).toBeUndefined();
  });
});

describe("message scoping", () => {
  const receipt = "msg_user_1";

  test("selects assistant messages by receipt parent and ignores older ones", () => {
    const selected = assistantMessagesForScope(
      [
        {
          id: "msg_old",
          type: "assistant",
          sessionID: "ses_1",
          parentID: "msg_user_old",
          text: "old",
          time: { completed: 900 },
        },
        {
          id: "msg_new",
          type: "assistant",
          sessionID: "ses_1",
          parentID: receipt,
          parts: [{ type: "text", text: "new" }],
          time: { completed: 1_200 },
        },
      ],
      scope(),
    );
    expect(selected.map((message) => message.id)).toEqual(["msg_new"]);
  });

  test("uses creation time when a message has no parent link", () => {
    const selected = assistantMessagesForScope(
      [
        {
          id: "msg_new",
          type: "assistant",
          sessionID: "ses_1",
          text: "new",
          time: { created: 1_200, completed: 1_300 },
        },
      ],
      scope(),
    );
    expect(selected.map((message) => message.id)).toEqual(["msg_new"]);
  });

  test("skips completed intermediate tool-step messages", () => {
    for (const finish of ["tool-calls", "tool_calls", "tool-use", "tool_use"]) {
      expect(
        terminalFromMessage({
          id: "msg",
          type: "assistant",
          finish,
          time: { completed: 1_200 },
        }),
      ).toBeUndefined();
    }
    expect(
      terminalFromMessage({
        id: "msg_final",
        type: "assistant",
        text: '{"agentflowTool":{"name":"beads.ready","arguments":{}}}',
        time: { completed: 1_200 },
      })?.status,
    ).toBe("succeeded");
  });

  test("honours message status for terminal interpretation", () => {
    expect(
      terminalFromMessage({
        id: "msg",
        type: "assistant",
        status: "interrupted",
        time: { completed: 1_200 },
      })?.status,
    ).toBe("interrupted");
    expect(
      terminalFromMessage({
        id: "msg",
        type: "assistant",
        error: { message: "bad" },
        time: { completed: 1_200 },
      }),
    ).toEqual({ status: "failed", error: "bad", source: "message" });
  });
});

describe("rate limits and catalogue parsing", () => {
  test("classifies concurrency, quota, rate, and unknown 429 bodies", () => {
    expect(
      classifyRateLimit({ error: "concurrency too high" }, "").reason,
    ).toBe("concurrency");
    expect(classifyRateLimit({ error: "quota exhausted" }, "").reason).toBe(
      "quota",
    );
    expect(classifyRateLimit({ error: "rate limit" }, "").reason).toBe("rate");
    expect(classifyRateLimit({ error: "mystery" }, "").reason).toBe("unknown");
  });

  test("parses Retry-After seconds and HTTP dates", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter(new Headers({ "retry-after": "2" }), now)).toBe(
      2_000,
    );
    expect(
      parseRetryAfter(
        new Headers({ "retry-after": "Thu, 01 Jan 2026 00:00:03 GMT" }),
        now,
      ),
    ).toBe(3_000);
    expect(
      parseRetryAfter(new Headers({ "retry-after": "not-a-date" }), now),
    ).toBeUndefined();
  });

  test("parses common model catalogue shapes", () => {
    expect(
      extractModelListing({ data: [{ providerID: "openai", id: "gpt-4.1" }] }),
    ).toEqual({
      shape: "known",
      models: [{ providerID: "openai", id: "gpt-4.1" }],
    });

    expect(
      extractModelListing({
        providers: [{ id: "openai", models: [{ id: "gpt-4.1" }] }],
      }),
    ).toEqual({
      shape: "known",
      models: [{ providerID: "openai", id: "gpt-4.1" }],
    });

    expect(extractModelListing({ mystery: true })).toEqual({
      shape: "unknown",
      models: [],
    });
  });
});

test("active catalogue keeps exact model IDs and excludes disconnected providers", () => {
  const catalogue = extractActiveCatalogue({
    data: [
      {
        id: "connected",
        connected: true,
        models: { worker: { name: "Worker" } },
      },
      {
        id: "public",
        connected: false,
        models: { example: { name: "Public" } },
      },
    ],
  });
  expect(catalogue.shape).toBe("known");
  expect(
    catalogue.providers.map((provider) =>
      provider.models.map((model) => model.id),
    ),
  ).toEqual([["connected/worker"]]);
  expect(catalogue.unconnected).toEqual(["public"]);
});
