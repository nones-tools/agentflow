import { describe, expect, test } from "bun:test";
import { createOpenCodeAdapter } from "../src/index";
import {
  createTranscriptAccumulator,
  loadTranscriptPage,
  normalizeTranscript,
  normalizeTranscriptMessage,
  normalizeUsage,
  parseTranscriptPage,
} from "../src/transcript";
import type { TranscriptPage } from "../src/transcript";
import { jsonResponse, makeProfile, MockFetch } from "./helpers";

const SESSION = "ses_1";
const SECRET_ARGUMENT = "fake-synthetic-argument-value";
// Synthetic fake credentials embedded in provider tool output/errors. They must
// never appear in the default diagnostic summary.
const SECRET_OUTPUT = "sk-fake-output-credential-0001";
const SECRET_ERROR = "fake-tool-error-detail-0002";

function usage(
  input: number,
  output: number,
  read = 0,
  write = 0,
  reasoning?: number,
) {
  return {
    tokens: {
      input,
      output,
      ...(reasoning === undefined ? {} : { reasoning }),
      cache: { read, write },
    },
    cost: 0.01,
  };
}

function assistantMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "msg_a1",
    type: "assistant",
    sessionID: SESSION,
    parentID: "msg_u1",
    model: { providerID: "openai", id: "gpt-4.1" },
    tokens: usage(100, 20, 30, 10),
    time: { created: 1_000, completed: 2_000 },
    parts: [
      { id: "prt_t1", type: "text", text: "Hello" },
      {
        id: "prt_tool1",
        type: "tool",
        tool: "bash",
        callID: "call_1",
        state: {
          status: "completed",
          input: { command: SECRET_ARGUMENT },
          output: `ok token=${SECRET_OUTPUT}`,
          error: `failed: ${SECRET_ERROR}`,
          time: { start: 1_100, end: 1_200 },
        },
      },
      { id: "prt_r1", type: "reasoning", text: "private chain of thought" },
    ],
    ...overrides,
  };
}

describe("normalizeUsage", () => {
  test("keeps each native counter independently without assuming a cache relationship", () => {
    const result = normalizeUsage(usage(100, 20, 30, 10, 7));
    expect(result.usage).toEqual({
      input: 100,
      output: 20,
      cachedInput: 30,
      cacheWrite: 10,
      reasoning: 7,
    });
    // Every known counter was reported; nothing is missing.
    expect(result.missingCounters).toEqual([]);
    // `cost` is provider-reported but not a token counter we count.
    expect(result.unmappedKeys).toContain("cost");
  });

  test("keeps missing counters unknown instead of manufacturing zeros", () => {
    const empty = normalizeUsage(undefined);
    expect(empty.usage).toBeUndefined();
    expect(empty.missingCounters).toEqual([
      "input",
      "output",
      "cachedInput",
      "cacheWrite",
    ]);
    expect(normalizeUsage({}).usage).toBeUndefined();

    const partial = normalizeUsage({ tokens: { input: 12 } });
    // Only the reported counter is present; the rest stay absent, not 0.
    expect(partial.usage).toEqual({ input: 12 });
    expect(partial.missingCounters).toEqual([
      "output",
      "cachedInput",
      "cacheWrite",
    ]);
  });

  test("does not derive cached counters from input or invent a split", () => {
    // `input` alone must not be reinterpreted as inclusive cached input.
    const result = normalizeUsage({ tokens: { input: 500 } });
    expect(result.usage).toEqual({ input: 500 });
    expect(result.usage?.cachedInput).toBeUndefined();
    expect(result.usage?.cacheWrite).toBeUndefined();

    const fromTotal = normalizeUsage({ total: 500 });
    expect(fromTotal.usage).toBeUndefined();
    expect(fromTotal.unmappedKeys).toContain("total");
  });
});

describe("normalizeTranscriptMessage", () => {
  test("redacts reasoning, tool arguments, output, errors and headers", () => {
    const result = normalizeTranscriptMessage(
      assistantMessage({ headers: { authorization: "secret" } }),
    );
    expect(result.message).toBeDefined();
    const message = result.message!;
    expect(message.model).toEqual({ providerID: "openai", id: "gpt-4.1" });

    const reasoning = message.parts.find((part) => part.kind === "reasoning");
    expect(reasoning).toEqual({
      kind: "reasoning",
      id: "prt_r1",
      redacted: true,
    });
    expect(JSON.stringify(message)).not.toContain("private chain of thought");

    const tool = message.parts.find((part) => part.kind === "tool");
    if (tool?.kind !== "tool") throw new Error("expected tool part");
    // Safe metadata is kept: name, state, time.
    expect(tool.name).toBe("bash");
    expect(tool.status).toBe("completed");
    expect(tool.time).toEqual({ start: 1_100, end: 1_200 });
    // Input is always omitted; literal output is never emitted in default mode.
    expect(tool.input).toBe("omitted");
    expect(tool.output).toEqual({ state: "omitted", text: "" });

    // Neither the fake credential in output nor the raw tool error leaks.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(SECRET_ARGUMENT);
    expect(serialized).not.toContain(SECRET_OUTPUT);
    expect(serialized).not.toContain(SECRET_ERROR);
    expect(serialized).not.toContain("private chain of thought");

    expect(result.reasoningParts).toBe(1);
    expect(result.headers).toBe(1);
    expect(result.omitted.some((entry) => entry.kind === "arguments")).toBe(
      true,
    );
    expect(result.omitted.some((entry) => entry.kind === "output")).toBe(true);
    expect(result.omitted.some((entry) => entry.kind === "header")).toBe(true);
  });

  test("bounds long text and marks truncation explicitly", () => {
    const result = normalizeTranscriptMessage(
      {
        id: "msg_long",
        type: "assistant",
        parts: [{ id: "prt_long", type: "text", text: "x".repeat(50) }],
      },
      { maxTextLength: 10 },
    );
    const part = result.message!.parts[0];
    expect(part).toMatchObject({
      kind: "text",
      state: "truncated",
      length: 50,
    });
    expect((part as { text: string }).text).toHaveLength(10);
  });

  test("rejects a message without a stable id", () => {
    const result = normalizeTranscriptMessage({ type: "assistant", parts: [] });
    expect(result.invalid).toBe(true);
    expect(result.message).toBeUndefined();
  });

  test("marks parts without ids unsupported instead of synthesizing one", () => {
    const result = normalizeTranscriptMessage({
      id: "msg_x",
      type: "assistant",
      parts: [{ type: "text", text: "no id" }],
    });
    expect(result.unsupportedParts).toBe(1);
    expect(result.message!.parts).toHaveLength(0);
  });
});

describe("normalizeTranscript deduplication", () => {
  test("counts duplicate message ids once", () => {
    const message = assistantMessage();
    const result = normalizeTranscript([message, structuredClone(message)]);
    expect(result.summary.messages).toHaveLength(1);
    expect(result.summary.totals.attempts).toBe(1);
    expect(result.summary.totals.usage).toEqual({
      input: 100,
      output: 20,
      cachedInput: 30,
      cacheWrite: 10,
    });
    expect(result.summary.totals.missingCounters).toEqual([]);
    expect(result.duplicateMessageIds).toEqual(["msg_a1"]);
  });

  test("counts duplicate part ids once inside a message", () => {
    const message = assistantMessage();
    const parts = message.parts as Array<Record<string, unknown>>;
    const result = normalizeTranscript([
      { ...message, parts: [...parts, { ...parts[0] }] },
    ]);
    expect(result.duplicatePartIds).toEqual(["msg_a1/prt_t1"]);
    expect(
      result.summary.messages[0].parts.filter((part) => part.id === "prt_t1"),
    ).toHaveLength(1);
  });

  test("marks usage incomplete when a message reports none", () => {
    const result = normalizeTranscript([
      assistantMessage(),
      {
        id: "msg_u1",
        type: "user",
        sessionID: SESSION,
        parts: [{ id: "prt_u1", type: "text", text: "Do it" }],
      },
      {
        id: "msg_a2",
        type: "assistant",
        sessionID: SESSION,
        parts: [{ id: "prt_t2", type: "text", text: "partial" }],
        time: { created: 3_000 },
      },
    ]);
    expect(result.summary.totals.attempts).toBe(1);
    expect(result.summary.totals.usage.input).toBe(100);
    expect(result.summary.usageComplete).toBe(false);
  });

  test("aggregates partial messages per counter without manufacturing zeros", () => {
    const result = normalizeTranscript([
      // Only input reported.
      assistantMessage({
        id: "msg_p1",
        tokens: { tokens: { input: 100 } },
        parts: [{ id: "p1", type: "text", text: "a" }],
      }),
      // Only output reported; no cache fields at all.
      assistantMessage({
        id: "msg_p2",
        tokens: { tokens: { output: 20 } },
        parts: [{ id: "p2", type: "text", text: "b" }],
      }),
    ]);
    expect(result.summary.totals.attempts).toBe(2);
    // Reported counters are summed; unreported ones remain absent, never 0.
    expect(result.summary.totals.usage).toEqual({ input: 100, output: 20 });
    expect(result.summary.totals.usage.cachedInput).toBeUndefined();
    expect(result.summary.totals.usage.cacheWrite).toBeUndefined();
    // Counters unreported by at least one message are marked missing, never 0.
    expect(result.summary.totals.missingCounters).toEqual([
      "output",
      "cachedInput",
      "cacheWrite",
      "input",
    ]);
    // Each message keeps only the counters it actually reported.
    const [first, second] = result.summary.messages;
    expect(first.usage).toEqual({ input: 100 });
    expect(second.usage).toEqual({ output: 20 });
  });

  test("bounds retained messages and reports the omission", () => {
    const messages = ["m1", "m2", "m3"].map((id) =>
      assistantMessage({
        id,
        parts: [{ id: `${id}_p`, type: "text", text: id }],
      }),
    );
    const result = normalizeTranscript(messages, { maxMessages: 2 });
    expect(result.summary.messages.map((message) => message.id)).toEqual([
      "m1",
      "m2",
    ]);
    expect(
      result.summary.omitted.some((entry) => entry.reason.includes("exceeded")),
    ).toBe(true);
  });
});

describe("parseTranscriptPage", () => {
  test("reads pagination only from a page envelope", () => {
    const page = parseTranscriptPage(
      {
        items: [{ id: "msg_a1", type: "assistant", parts: [] }],
        nextCursor: "c2",
        total: 12,
      },
      { limit: 500 },
      42,
    );
    expect(page.status).toBe("complete");
    expect(page.cursor).toBeUndefined();
    expect(page.nextCursor).toBe("c2");
    expect(page.total).toBe(12);
    // The requested limit is clamped so one page stays bounded.
    expect(page.limit).toBe(50);
    expect(page.capturedAt).toBe(42);
  });

  test("does not fabricate paging for a bare list", () => {
    const page = parseTranscriptPage([], {}, 1);
    expect(page.status).toBe("unsupported");
    expect(page.nextCursor).toBeUndefined();
  });
});

describe("createTranscriptAccumulator", () => {
  test("cursor replay does not double-count usage", () => {
    const accumulator = createTranscriptAccumulator();
    const page: TranscriptPage = {
      status: "complete",
      entries: [assistantMessage()],
      capturedAt: 1,
    };
    accumulator.absorb(page);
    const replay = accumulator.absorb({ ...page, capturedAt: 2 });
    expect(replay.totals.attempts).toBe(1);
    expect(replay.totals.usage.input).toBe(100);

    accumulator.absorb({
      status: "complete",
      entries: [
        assistantMessage({ tokens: usage(100, 25, 30, 10) }),
        assistantMessage({
          id: "msg_a2",
          parts: [{ id: "prt_new", type: "text", text: "second" }],
          tokens: usage(50, 5),
        }),
      ],
      capturedAt: 3,
    });
    const snapshot = accumulator.snapshot();
    expect(snapshot.seenMessageIds).toEqual(["msg_a1", "msg_a2"]);
    expect(snapshot.totals.attempts).toBe(2);
    expect(snapshot.totals.usage.output).toBe(30);
    expect(snapshot.sessionID).toBe(SESSION);
  });
});

describe("adapter.inspectTranscript", () => {
  test("loads one read-only page from the existing message endpoint", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({
        items: [assistantMessage()],
        nextCursor: "c2",
      }),
    );
    let now = 5_000;
    const adapter = createOpenCodeAdapter({
      fetch: mock.handler,
      now: () => now++,
    });

    const page = await adapter.inspectTranscript(makeProfile(), SESSION, {
      limit: 20,
    });
    expect(page.status).toBe("complete");
    expect(page.nextCursor).toBe("c2");
    expect(page.entries).toHaveLength(1);

    const call = mock.calls[0];
    expect(call.method).toBe("GET");
    expect(call.path).toBe(`/api/session/${SESSION}/message`);
    expect(call.searchParams).toEqual({ limit: "20" });
    // Read-only: no prompt, wait, interrupt or session creation requests.
    expect(mock.calls.some((entry) => entry.method !== "GET")).toBe(false);

    const loaded = await loadTranscriptPage(adapter, makeProfile(), SESSION);
    expect(loaded.status).toBe("complete");
    expect(normalizeTranscript(loaded.entries).summary.messages).toHaveLength(
      1,
    );
  });

  test("surfaces provider failure instead of an empty transcript", async () => {
    const mock = new MockFetch();
    mock.on("GET", `/api/session/${SESSION}/message`, () =>
      jsonResponse({ error: { message: "down" } }, 503),
    );
    const adapter = createOpenCodeAdapter({ fetch: mock.handler });
    await expect(
      adapter.inspectTranscript(makeProfile(), SESSION),
    ).rejects.toThrow(/503/);
  });
});
