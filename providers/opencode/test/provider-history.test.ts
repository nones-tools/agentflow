import { describe, expect, test } from "bun:test";
import { createOpenCodeAdapter } from "../src/index";
import {
  bindHistoryCapability,
  createProviderHistoryCapability,
  historyDisabled,
  historyIntakeEnabled,
  historyProfile,
  toHistoryPage,
} from "../src/provider-history";
import { parseTranscriptPage } from "../src/transcript";
import { jsonResponse, makeProfile, MockFetch } from "./helpers";

const SESSION = "ses_hist";
// Synthetic fake secrets placed where provider payloads could carry them. They
// must never appear in a persisted record or page.
const SECRET_ARGUMENT = "fake-synthetic-arg-0001";
const SECRET_OUTPUT = "sk-fake-history-output-0002";
const SECRET_HEADER = "fake-header-credential-0003";
const SECRET_REASONING = "fake-private-reasoning-0004";

function nativeMessages() {
  return [
    {
      id: "msg_user_1",
      type: "user",
      sessionID: SESSION,
      text: "Summarize the build.",
      time: { created: 900 },
      parts: [{ id: "prt_u1", type: "text", text: "Summarize the build." }],
    },
    {
      id: "msg_a1",
      type: "assistant",
      sessionID: SESSION,
      parentID: "msg_user_1",
      model: { providerID: "openai", id: "gpt-4.1" },
      tokens: { input: 100, output: 20, cache: { read: 30, write: 10 } },
      time: { created: 1_000, completed: 2_000 },
      headers: { authorization: SECRET_HEADER },
      parts: [
        { id: "prt_t1", type: "text", text: "Build is green." },
        {
          id: "prt_tool1",
          type: "tool",
          tool: "bash",
          callID: "call_1",
          state: {
            status: "completed",
            input: { command: SECRET_ARGUMENT },
            output: `ok ${SECRET_OUTPUT}`,
            time: { start: 1_100, end: 1_200 },
          },
        },
        {
          id: "prt_r1",
          type: "reasoning",
          text: SECRET_REASONING,
        },
        // No stable id: the normalizer rejects it, so it must not be persisted.
        { type: "text", text: "unidentified fragment" },
      ],
    },
  ];
}

function options(mock: MockFetch) {
  return { fetch: mock.handler, now: () => 7_777 };
}

function mockMessages(body: unknown, status = 200): MockFetch {
  return new MockFetch().on("GET", `/api/session/${SESSION}/message`, () =>
    jsonResponse(body, status),
  );
}

describe("bindHistoryCapability", () => {
  test("is disabled unless the profile opts in", () => {
    const mock = mockMessages(nativeMessages());
    const adapter = createOpenCodeAdapter(options(mock));
    const off = makeProfile({
      settings: { endpoint: "http://127.0.0.1:4096" },
    });
    expect(historyIntakeEnabled(off)).toBe(false);
    expect(bindHistoryCapability(adapter, off)).toBe(historyDisabled());

    const on = makeProfile({
      settings: { endpoint: "http://127.0.0.1:4096", historyIntake: true },
    });
    expect(historyIntakeEnabled(on)).toBe(true);
    expect(bindHistoryCapability(adapter, on)).toEqual({
      read: expect.any(Function),
    });
    // Nothing was read while merely binding.
    expect(mock.calls).toHaveLength(0);
  });
});

describe("provider history read", () => {
  test("maps normalized history from synthetic HTTP without sending a prompt", async () => {
    const mock = mockMessages(nativeMessages());
    const adapter = createOpenCodeAdapter(options(mock));
    const profile = makeProfile({
      settings: { endpoint: "http://127.0.0.1:4096", historyIntake: true },
    });
    const read = bindHistoryCapability(adapter, profile);
    if (read === "disabled") throw new Error("expected an enabled capability");

    const page = await read.read({ sessionId: SESSION, limit: 25 });

    // Only the read-only message endpoint was touched; no prompt was submitted.
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.method).toBe("GET");
    expect(mock.calls[0]?.path).toBe(`/api/session/${SESSION}/message`);
    expect(mock.count("POST", /\/prompt$/)).toBe(0);

    // Bare-list response carries no paging metadata: forwarding must not invent it.
    expect(page.paging).toBe("unsupported");
    expect(page.nextCursor).toBeUndefined();
    expect(page.capturedAt).toBe(7_777);
    expect(page.error).toBeUndefined();

    expect(page.records.map((record) => record.providerMessageId)).toEqual([
      "msg_user_1",
      "msg_a1",
    ]);
    const assistant = page.records[1]!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.model).toEqual({ providerID: "openai", id: "gpt-4.1" });
    expect(assistant.usage).toEqual({
      input: 100,
      output: 20,
      cachedInput: 30,
      cacheWrite: 10,
    });
    expect(assistant.usageState).toBe("partial"); // reasoning was not reported
    expect(assistant.text).toBe("Build is green.");
    expect(assistant.textState).toBe("complete");

    const tool = assistant.parts.find((part) => part.kind === "tool");
    expect(tool).toMatchObject({
      id: "prt_tool1",
      kind: "tool",
      state: "omitted",
      name: "bash",
      status: "completed",
      timeStart: 1_100,
      timeEnd: 1_200,
    });
    expect(assistant.parts.find((part) => part.kind === "reasoning")).toEqual({
      id: "prt_r1",
      kind: "reasoning",
      state: "redacted",
    });
    // Losses are explicit, never silent.
    expect(assistant.omissions.join(" ")).toContain("arguments");
    expect(assistant.omissions.join(" ")).toContain("header");

    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain(SECRET_ARGUMENT);
    expect(serialized).not.toContain(SECRET_OUTPUT);
    expect(serialized).not.toContain(SECRET_HEADER);
    expect(serialized).not.toContain(SECRET_REASONING);
  });

  test("forwards a provider-reported cursor and does not assume paging", async () => {
    const mock = mockMessages({
      data: nativeMessages(),
      nextCursor: "cursor-2",
    });
    const adapter = createOpenCodeAdapter(options(mock));
    const read = createProviderHistoryCapability(adapter, makeProfile());

    const page = await read.read({ sessionId: SESSION, cursor: "cursor-1" });
    expect(mock.calls[0]?.searchParams.cursor).toBe("cursor-1");
    expect(page.paging).toBe("complete");
    expect(page.nextCursor).toBe("cursor-2");
    // Every record is stamped with the cursor that produced this page.
    expect(page.records.every((record) => record.cursor === "cursor-1")).toBe(
      true,
    );
  });

  test("a replayed page yields identical records so the store upserts once", async () => {
    const mock = mockMessages(nativeMessages());
    const read = createProviderHistoryCapability(
      createOpenCodeAdapter(options(mock)),
      makeProfile(),
    );
    const first = await read.read({ sessionId: SESSION });
    const second = await read.read({ sessionId: SESSION });
    // Captured time differs only because the clock is fixed here; identity and
    // usage are stable, which is what upsert-by-message-id relies on.
    expect(second.records).toEqual(first.records);
  });

  test("a provider failure is an explicit error, never an empty transcript", async () => {
    const mock = mockMessages({ error: "boom" }, 503);
    const read = createProviderHistoryCapability(
      createOpenCodeAdapter(options(mock)),
      makeProfile(),
    );
    const page = await read.read({ sessionId: SESSION });
    expect(page.records).toEqual([]);
    expect(page.paging).toBe("unknown");
    expect(page.error).toContain("503");
    expect(page.error!.length).toBeLessThanOrEqual(301);
  });

  test("an unknown provider (unreachable endpoint) is reported as an error", async () => {
    const read = createProviderHistoryCapability(
      {
        inspectTranscript: () =>
          Promise.reject(new Error("connect ECONNREFUSED")),
      },
      makeProfile(),
    );
    const page = await read.read({ sessionId: SESSION });
    expect(page.records).toEqual([]);
    expect(page.error).toBe("provider history read failed");
  });
});

describe("historyProfile", () => {
  test("layers the adapter default directory without mutating the profile", () => {
    const profile = makeProfile({
      settings: { endpoint: "http://127.0.0.1:4096" },
    });
    const resolved = historyProfile(profile, {
      options: { defaultCwd: "/tmp/x" },
    });
    expect(resolved.settings.directory).toBe("/tmp/x");
    expect(profile.settings.directory).toBeUndefined();
    // An explicit directory always wins over the adapter default.
    const explicit = makeProfile({
      settings: { endpoint: "http://127.0.0.1:4096", directory: "/tmp/y" },
    });
    expect(
      historyProfile(explicit, { options: { defaultCwd: "/tmp/x" } }).settings
        .directory,
    ).toBe("/tmp/y");
  });
});

describe("toHistoryPage", () => {
  test("keeps partial counters honest instead of manufacturing zeros", () => {
    const page = parseTranscriptPage(
      [
        {
          id: "msg_partial",
          type: "assistant",
          sessionID: SESSION,
          tokens: { input: 5, cache: { read: 1 } },
          parts: [{ id: "prt_x", type: "text", text: "hi" }],
        },
        {
          id: "msg_unknown",
          type: "assistant",
          sessionID: SESSION,
          parts: [{ id: "prt_y", type: "text", text: "hello" }],
        },
      ],
      {},
      1,
    );
    const mapped = toHistoryPage(page);
    expect(mapped.records[0]?.usage).toEqual({ input: 5, cachedInput: 1 });
    expect(mapped.records[0]?.usageState).toBe("partial");
    expect(mapped.records[1]?.usage).toBeUndefined();
    expect(mapped.records[1]?.usageState).toBe("unknown");
  });
});
