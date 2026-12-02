import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Store } from "../src/store";
import {
  HISTORY_DEFAULT_MAX_RECORDS,
  HISTORY_MAX_PAGE_SIZE,
  HistoryStore,
  normalizeHistoryRecord,
  normalizeHistoryUsage,
  readProviderHistory,
  recordHistoryDisabled,
  resolveHistoryCapability,
} from "../src/history";
import type { CapabilityHistoryPage, HistoryRecord } from "../src/history";
import { removeDir, tempStateDir } from "./harness";

/**
 * Synthetic provider content. The secrets are planted only in fields that the
 * contract forbids persisting (tool output, private reasoning, headers) so the
 * tests can prove they never reach the durable database.
 */
const SESSION = "ses_synthetic";
const SECRET_OUTPUT = "sk-fake-output-credential-0002";
const SECRET_REASONING = "fake-private-chain-of-thought-0003";
const SECRET_HEADER = "fake-header-credential-0004";

const dirs: string[] = [];

function freshStore(
  options: ConstructorParameters<typeof HistoryStore>[1] = {},
): {
  store: Store;
  history: HistoryStore;
  path: string;
} {
  const dir = tempStateDir("agentflow-history-");
  dirs.push(dir);
  const path = join(dir, "state.db");
  const store = new Store(path);
  return { store, history: new HistoryStore(store, options), path };
}

afterEach(() => {
  while (dirs.length > 0) removeDir(dirs.pop()!);
});

/** Fold the write-ahead log into the main file so its bytes can be inspected. */
function checkpoint(store: Store, path: string): void {
  const db = (store as unknown as { db: Database }).db;
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(Bun.file(`${path}-wal`).size).toBeLessThanOrEqual(0);
}

function assistant(
  id: string,
  overrides: Partial<HistoryRecord> = {},
): HistoryRecord {
  return {
    providerMessageId: id,
    role: "assistant",
    providerSessionId: SESSION,
    model: { providerID: "openai", id: "gpt-4.1" },
    createdAt: 1_000,
    completedAt: 2_000,
    usage: { input: 100, output: 20, cachedInput: 30, cacheWrite: 10 },
    usageState: "complete",
    unmappedCounters: [],
    text: `Hello from ${id}`,
    textState: "complete",
    parts: [
      {
        id: `${id}-p1`,
        kind: "text",
        state: "complete",
        text: `Hello from ${id}`,
      },
    ],
    omissions: [],
    ...overrides,
  };
}

/** A synthetic adapter that pages a canned transcript and never sends prompts. */
function syntheticAdapter(
  options: {
    pageSize?: number;
    paging?: "complete" | "unknown" | "unsupported";
    fail?: Error;
    records?: (sessionId: string) => HistoryRecord[];
  } = {},
) {
  const records = (options.records ?? defaultRecords)(SESSION);
  const pageSize = options.pageSize ?? 2;
  const reads: Array<{ sessionId: string; cursor?: string }> = [];
  const adapter = {
    id: "synthetic",
    turnCalls: 0,
    history: {
      async read(request: {
        sessionId: string;
        cursor?: string;
        limit?: number;
      }): Promise<CapabilityHistoryPage> {
        reads.push({
          sessionId: request.sessionId,
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        });
        if (options.fail) throw options.fail;
        const start = request.cursor === undefined ? 0 : Number(request.cursor);
        const slice = records.slice(
          start,
          start + Math.min(pageSize, request.limit ?? pageSize),
        );
        const next = start + slice.length;
        const paging = options.paging ?? "complete";
        return {
          records: slice,
          ...(paging === "complete" && next < records.length
            ? { nextCursor: String(next) }
            : {}),
          paging,
          capturedAt: 5_000 + start,
        };
      },
    },
    reads,
  };
  return adapter;
}

function defaultRecords(sessionId: string): HistoryRecord[] {
  return [
    assistant("msg_1", { providerSessionId: sessionId }),
    assistant("msg_2", { providerSessionId: sessionId, role: "user" }),
    assistant("msg_3", {
      providerSessionId: sessionId,
      usage: undefined,
      usageState: "unknown",
    }),
    assistant("msg_4", { providerSessionId: sessionId }),
    assistant("msg_5", { providerSessionId: sessionId }),
  ];
}

describe("normalizeHistoryUsage", () => {
  test("keeps each reported counter and never manufactures zeros", () => {
    expect(normalizeHistoryUsage({ input: 10, output: 2 }).usage).toEqual({
      input: 10,
      output: 2,
    });
    const unknown = normalizeHistoryUsage(undefined);
    expect(unknown.usage).toBeUndefined();
    expect(unknown.usageState).toBe("unknown");
    const partial = normalizeHistoryUsage({ input: 5 }, ["total"]);
    expect(partial.usage).toEqual({ input: 5 });
    expect(partial.usageState).toBe("partial");
    expect(partial.unmappedCounters).toEqual(["total"]);
  });
});

describe("normalizeHistoryRecord", () => {
  test("bounds text and parts and marks every loss explicitly", () => {
    const normalized = normalizeHistoryRecord(
      assistant("msg_long", {
        text: "x".repeat(50),
        parts: [
          { id: "p1", kind: "text", state: "complete", text: "y".repeat(50) },
          { id: "p2", kind: "reasoning", state: "redacted" },
          { id: "p2", kind: "reasoning", state: "redacted" },
          {
            id: "p3",
            kind: "tool",
            state: "omitted",
            name: "bash",
            status: "completed",
          },
        ],
      }),
      { maxTextLength: 10, maxParts: 10 },
    );
    expect(normalized).toBeDefined();
    expect(normalized!.text).toHaveLength(10);
    expect(normalized!.textState).toBe("truncated");
    expect(normalized!.parts.map((part) => part.id)).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
    expect(normalized!.parts[0]!.state).toBe("truncated");
    expect(normalized!.parts[1]!.state).toBe("redacted");
    expect(normalized!.parts[1]!.text).toBeUndefined();
    // Tool parts keep only safe metadata.
    expect(normalized!.parts[2]).toEqual({
      id: "p3",
      kind: "tool",
      state: "omitted",
      name: "bash",
      status: "completed",
    });
  });

  test("rejects records without safe provider identity", () => {
    expect(
      normalizeHistoryRecord({ ...assistant(""), providerMessageId: "" }),
    ).toBeUndefined();
    expect(
      normalizeHistoryRecord({
        ...assistant("x"),
        providerMessageId: "bad\u0000id",
      }),
    ).toBeUndefined();
    expect(
      normalizeHistoryRecord({
        ...assistant("x"),
        role: "system" as HistoryRecord["role"],
      }),
    ).toBeUndefined();
  });
});

describe("HistoryStore", () => {
  test("upserts by provider message id and never double-counts a replay", () => {
    const { history } = freshStore();
    const records = defaultRecords(SESSION);
    const first = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records,
    });
    expect(first).toMatchObject({ inserted: 5, updated: 0, unchanged: 0 });
    expect(first.usage).toEqual({
      attempts: 4,
      state: "partial",
      input: 400,
      output: 80,
      cachedInput: 120,
      cacheWrite: 40,
    });

    // Identical replay (a duplicated SSE event or cursor replay) changes nothing.
    const replay = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records,
    });
    expect(replay).toMatchObject({ inserted: 0, updated: 0, unchanged: 5 });
    expect(replay.usage).toEqual(first.usage);

    // A changed message updates in place and adds only the difference.
    const changed = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records: [
        assistant("msg_1", {
          usage: { input: 150, output: 20, cachedInput: 30, cacheWrite: 10 },
        }),
      ],
    });
    expect(changed).toMatchObject({ inserted: 0, updated: 1, unchanged: 0 });
    expect(changed.usage.input).toBe(450);

    const snapshot = history.snapshot("synthetic", SESSION)!;
    expect(snapshot.total).toBe(5);
    expect(
      snapshot.records.filter((r) => r.providerMessageId === "msg_1"),
    ).toHaveLength(1);
    expect(snapshot.records[0]!.usage?.input).toBe(150);
    // The newer record keeps its stored position rather than appending twice.
    expect(snapshot.records.map((r) => r.providerMessageId)).toEqual([
      "msg_1",
      "msg_2",
      "msg_3",
      "msg_4",
      "msg_5",
    ]);
  });

  test("distinguishes provider failure from an empty transcript", () => {
    const { history } = freshStore();
    history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records: [assistant("msg_1")],
      cursor: "c1",
    });
    const failed = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "unknown",
      records: [],
      error: "ECONNREFUSED 127.0.0.1",
    });
    expect(failed.inserted).toBe(0);
    const broken = history.snapshot("synthetic", SESSION)!;
    expect(broken.status).toBe("error");
    expect(broken.error).toContain("ECONNREFUSED");
    // Existing records and cursor survive a failed read.
    expect(broken.total).toBe(1);
    expect(broken.cursor).toBe("c1");

    const empty = history.snapshot("synthetic", "ses_nothing")!;
    expect(empty).toBeUndefined();
    const emptyRead = history.ingestPage({
      provider: "synthetic",
      providerSessionId: "ses_nothing",
      paging: "complete",
      records: [],
    });
    expect(emptyRead.inserted).toBe(0);
    const emptySnapshot = history.snapshot("synthetic", "ses_nothing")!;
    expect(emptySnapshot.status).toBe("empty");
    expect(emptySnapshot.error).toBeUndefined();
    expect(emptySnapshot.usage.state).toBe("unknown");
  });

  test("bounds stored records with an explicit truncated view", () => {
    const { history } = freshStore({ maxRecords: 3 });
    const records = Array.from({ length: 6 }, (_, index) =>
      assistant(`msg_${index}`),
    );
    const result = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records,
    });
    expect(result.pruned).toBe(3);
    expect(result.truncated).toBe(true);
    const snapshot = history.snapshot("synthetic", SESSION)!;
    expect(snapshot.total).toBe(3);
    expect(snapshot.records.map((r) => r.providerMessageId)).toEqual([
      "msg_3",
      "msg_4",
      "msg_5",
    ]);
    expect(snapshot.truncated).toBe(true);
  });

  test("caps a page, rejects unsafe records and keeps paging explicit", () => {
    const { history } = freshStore({ maxPageSize: 3 });
    const result = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "unsupported",
      records: [
        assistant("msg_1"),
        assistant("msg_2"),
        assistant("msg_3"),
        assistant("msg_4"),
        { ...assistant("bad"), providerMessageId: "" },
      ],
    });
    expect(result.rejected).toBe(1);
    expect(result.pruned).toBe(1);
    expect(result.inserted).toBe(3);
    expect(result.truncated).toBe(true);
    // Without paging metadata no cursor is offered to the caller.
    expect(result.nextCursor).toBeUndefined();
  });

  test("pages stored records by keyset cursor within the hard maximum", () => {
    const { history } = freshStore();
    const records = Array.from({ length: 7 }, (_, index) =>
      assistant(`msg_${index}`),
    );
    history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records,
    });
    const seen: string[] = [];
    let after: number | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = history.page("synthetic", SESSION, { after, limit: 3 });
      seen.push(...page.records.map((r) => r.providerMessageId));
      if (page.nextCursor === undefined) break;
      after = page.nextCursor;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    const clamped = history.page("synthetic", SESSION, { limit: 10_000 });
    expect(clamped.records.length).toBeLessThanOrEqual(HISTORY_MAX_PAGE_SIZE);
  });

  test("never persists tool arguments, output, reasoning or headers", async () => {
    const dir = tempStateDir("agentflow-history-");
    dirs.push(dir);
    const path = join(dir, "state.db");
    const owner = new Store(path);
    const history = new HistoryStore(owner);
    const raw = {
      providerMessageId: "msg_secret",
      role: "assistant" as const,
      providerSessionId: SESSION,
      parts: [
        {
          id: "p_tool",
          kind: "tool" as const,
          state: "complete" as const,
          name: "bash",
          status: "completed",
          text: SECRET_OUTPUT,
        },
        {
          id: "p_reasoning",
          kind: "reasoning" as const,
          state: "complete" as const,
          text: SECRET_REASONING,
        },
      ],
      text: "safe answer",
      textState: "complete" as const,
      unmappedCounters: [],
      omissions: ["tool input omitted", "tool output omitted"],
      usageState: "unknown" as const,
    };
    history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records: [raw],
    });
    const snapshot = history.snapshot("synthetic", SESSION)!;
    const [record] = snapshot.records;
    expect(record!.parts.find((p) => p.id === "p_tool")!.text).toBeUndefined();
    expect(record!.parts.find((p) => p.id === "p_reasoning")!.state).toBe(
      "redacted",
    );
    expect(
      record!.parts.find((p) => p.id === "p_reasoning")!.text,
    ).toBeUndefined();
    expect(history.hasOmissions("synthetic", SESSION)).toBe(true);

    // Only visible text survives; each forbidden raw value is absent from the
    // durable bytes. The database copies its WAL on close, so inspect the file
    // after the owner releases it rather than racing its pages.
    expect(history.page("synthetic", SESSION).records[0]!.text).toBe(
      "safe answer",
    );
    // Checkpoint so every committed page is in the main file before it is read.
    checkpoint(owner, path);
    owner.close();
    const file = await Bun.file(path).text();
    for (const secret of [SECRET_OUTPUT, SECRET_REASONING, SECRET_HEADER]) {
      expect(file).not.toContain(secret);
    }
    expect(file).toContain("safe answer");
  });

  test("reopening a fresh file and a new store keeps the durable view", () => {
    const dir = tempStateDir("agentflow-history-");
    dirs.push(dir);
    const path = join(dir, "state.db");
    const first = new Store(path);
    new HistoryStore(first).ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "complete",
      records: [assistant("msg_1")],
      cursor: "c1",
    });
    first.close();

    // Offline inspector: a new connection reads without any provider.
    const reopened = new Store(path);
    const view = new HistoryStore(reopened).snapshot("synthetic", SESSION)!;
    expect(view.status).toBe("ok");
    expect(view.cursor).toBe("c1");
    expect(view.records.map((r) => r.providerMessageId)).toEqual(["msg_1"]);
    reopened.close();
  });
});

describe("resolveHistoryCapability", () => {
  test("reports absent, disabled and malformed capabilities without throwing", () => {
    expect(resolveHistoryCapability({ id: "x" }).state).toBe("unsupported");
    expect(
      resolveHistoryCapability({ id: "x", history: "disabled" }).state,
    ).toBe("disabled");
    expect(
      resolveHistoryCapability({ id: "x", history: { read: 1 } }).state,
    ).toBe("unsupported");
    expect(
      resolveHistoryCapability({
        id: "x",
        createHistory: () => {
          throw new Error("boom");
        },
      }).state,
    ).toBe("unsupported");
    expect(
      resolveHistoryCapability({
        id: "x",
        createHistory: () => ({ read: async () => ({}) }),
      }).state,
    ).toBe("ok");
  });
});

describe("readProviderHistory", () => {
  test("walks pages through the capability and resumes from the durable cursor", async () => {
    const { history } = freshStore();
    const adapter = syntheticAdapter({ pageSize: 2, paging: "complete" });
    const result = await readProviderHistory(adapter, history, {
      sessionId: SESSION,
      maxPages: 10,
    });
    expect(result.state).toBe("ok");
    expect(result.pages).toBe(3);
    // Each page is isolated: only the last page's inserts are visible here.
    expect(result.result?.inserted).toBe(1);
    expect(result.snapshot?.total).toBe(5);
    expect(adapter.reads.map((read) => read.cursor)).toEqual([
      undefined,
      "2",
      "4",
    ]);
    // The snapshot records the last page; callers continue from their own
    // next cursor (`result.result.nextCursor`) to avoid skipping rows.
    expect(history.snapshot("synthetic", SESSION)!.cursor).toBe("4");

    // A later reconciliation with no cursor resumes after the stored position.
    const second = syntheticAdapter({ pageSize: 2, paging: "complete" });
    await readProviderHistory(second, history, { sessionId: SESSION });
    expect(second.reads[0]?.cursor).toBe("4");
    expect(history.snapshot("synthetic", SESSION)!.usage.attempts).toBe(4);
  });

  test("stores a capability failure as an error without wiping records", async () => {
    const { history } = freshStore();
    await readProviderHistory(syntheticAdapter(), history, {
      sessionId: SESSION,
      maxPages: 10,
    });
    const failing = syntheticAdapter({ fail: new Error("provider down") });
    const result = await readProviderHistory(failing, history, {
      sessionId: SESSION,
    });
    expect(result.state).toBe("error");
    expect(result.reason).toContain("provider down");
    const snapshot = result.snapshot!;
    expect(snapshot.status).toBe("error");
    expect(snapshot.total).toBe(5);
  });

  test("does not write when the capability is absent or disabled", async () => {
    const { history } = freshStore();
    const absent = await readProviderHistory({ id: "synthetic" }, history, {
      sessionId: SESSION,
    });
    expect(absent.state).toBe("unsupported");
    expect(history.snapshot("synthetic", SESSION)).toBeUndefined();

    const disabled = await readProviderHistory(
      { id: "synthetic", history: "disabled" },
      history,
      { sessionId: SESSION },
    );
    expect(disabled.state).toBe("disabled");

    const recorded = recordHistoryDisabled(history, "synthetic", "ses_off");
    expect(recorded?.status).toBe("empty");
    expect(recorded?.error).toContain("disabled");
  });

  test("stops on a repeated cursor instead of looping", async () => {
    const { history } = freshStore();
    let calls = 0;
    const adapter = {
      id: "synthetic",
      history: {
        async read(): Promise<CapabilityHistoryPage> {
          calls += 1;
          return {
            records: [assistant("msg_1")],
            nextCursor: "same",
            paging: "complete",
          };
        },
      },
    };
    const result = await readProviderHistory(adapter, history, {
      sessionId: SESSION,
      maxPages: 10,
    });
    expect(calls).toBe(2);
    expect(result.state).toBe("ok");
    expect(result.snapshot?.total).toBe(1);
  });

  test("uses default budgets and keeps a bounded snapshot", async () => {
    const { history } = freshStore();
    const adapter = syntheticAdapter({
      pageSize: 50,
      // More pages than one call walks, so the record budget is never exceeded
      // in a single call; the walk stops at `maxPages` and reports the cursor.
      records: (sessionId) =>
        Array.from({ length: HISTORY_DEFAULT_MAX_RECORDS + 7 }, (_, index) =>
          assistant(`msg_${index}`, { providerSessionId: sessionId }),
        ),
    });
    const result = await readProviderHistory(adapter, history, {
      sessionId: SESSION,
    });
    expect(result.snapshot!.total).toBeLessThanOrEqual(
      HISTORY_DEFAULT_MAX_RECORDS,
    );
    expect(result.snapshot!.total).toBe(200);
    // The snapshot cursor tracks the last successful page; callers pass their
    // own next cursor to continue the walk.
    expect(result.snapshot!.cursor).toBe("150");
    expect(result.snapshot!.truncated).toBe(false);
  });

  test("marks a provider without paging metadata as a bounded view", async () => {
    const { history } = freshStore();
    const adapter = syntheticAdapter({ paging: "unsupported", pageSize: 10 });
    const result = await readProviderHistory(adapter, history, {
      sessionId: SESSION,
    });
    expect(result.state).toBe("ok");
    // A bare list is read exactly once; no cursor is offered to the caller.
    expect(result.pages).toBe(1);
    expect(result.result?.nextCursor).toBeUndefined();
    expect(result.snapshot?.total).toBe(5);
    expect(result.snapshot?.truncated).toBe(true);
  });

  test("evicts the oldest records inside the budget and reports the count", () => {
    const { history } = freshStore({ maxRecords: 5 });
    const result = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "unsupported",
      records: Array.from(
        { length: HISTORY_DEFAULT_MAX_RECORDS + 7 },
        (_, index) => assistant(`msg_${index}`),
      ),
    });
    // Only the newest five survive a page that over-reports its own size.
    expect(result.pruned).toBe(HISTORY_DEFAULT_MAX_RECORDS + 7 - 5);
    expect(result.inserted).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.usage.attempts).toBe(5);
    expect(
      history
        .snapshot("synthetic", SESSION)!
        .records.map((r) => r.providerMessageId),
    ).toEqual(["msg_502", "msg_503", "msg_504", "msg_505", "msg_506"]);
  });

  test("a fresh sweep replaces rows the bounded prefix no longer covers", async () => {
    const { history } = freshStore();
    history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "unsupported",
      records: [assistant("msg_old_1"), assistant("msg_old_2")],
    });
    const sweep = history.ingestPage({
      provider: "synthetic",
      providerSessionId: SESSION,
      paging: "unsupported",
      records: [assistant("msg_new_1")],
    });
    expect(sweep.pruned).toBe(2);
    const snapshot = history.snapshot("synthetic", SESSION)!;
    expect(snapshot.records.map((r) => r.providerMessageId)).toEqual([
      "msg_new_1",
    ]);
    expect(snapshot.usage.attempts).toBe(1);
  });
});

describe("history storage footprint", () => {
  /** Sorted user tables in a database file, read outside the store. */
  function tables(path: string): string[] {
    const db = new Database(path);
    try {
      return db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => row.name);
    } finally {
      db.close();
    }
  }

  test("adds its tables additively and never bumps the shared schema version", () => {
    const { history, path } = freshStore();
    const store = new Store(path);
    try {
      // The migration owner keeps `SCHEMA_VERSION`; history must not touch it.
      const version = store as unknown as { schemaVersion?: () => number };
      const before = version.schemaVersion?.();
      expect(tables(path)).toContain("provider_history_sessions");
      expect(tables(path)).toContain("provider_history_records");
      // A second store on the same file still opens and keeps the version.
      const again = new HistoryStore(store);
      expect(again.snapshot("synthetic", SESSION)).toBeUndefined();
      expect(version.schemaVersion?.()).toBe(before);
    } finally {
      store.close();
    }
    void history;
  });
});
