import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli, type CliDeps } from "../src/cli";
import {
  chatDatabasePath,
  escapeForTerminal,
  formatMessageForHuman,
  openChatStore,
  parseHumanChatInput,
  parseStdioChatInput,
  receiveChatBatch,
  resolveChatProjectDir,
  runChatStream,
  type ChatStore,
} from "../src/chat";
import type { CliConfig } from "../src/config";
import { ConfigError, UsageError } from "../src/errors";
import type { Writer } from "../src/types";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-chat-test-"));
  tempDirs.push(dir);
  return dir;
}

interface Collector extends Writer {
  text: string;
}

function collector(): Collector {
  return {
    text: "",
    write(chunk: string | Uint8Array) {
      this.text +=
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    },
  };
}

function storeFor(stateDir: string, projectDir: string): ChatStore {
  return openChatStore({ stateDir, projectDir });
}

describe("chat store", () => {
  test("targeted and broadcast delivery excludes the sender", () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);

    const first = store.send({
      channel: "general",
      from: "alice",
      to: "bob",
      message: "hi bob",
    });
    const second = store.send({
      channel: "general",
      from: "alice",
      message: "hello all",
    });
    const third = store.send({
      channel: "general",
      from: "bob",
      to: "alice",
      message: "hi alice",
    });

    expect(first.seq).toBeGreaterThan(0);
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(third.seq).toBeGreaterThan(second.seq);
    expect("cursor" in first).toBe(false);

    expect(
      store
        .read({ channel: "general", as: "bob", after: 0 })
        .map((message) => message.message),
    ).toEqual(["hi bob", "hello all"]);
    expect(
      store
        .read({ channel: "general", as: "carol", after: 0 })
        .map((message) => message.message),
    ).toEqual(["hello all"]);
    expect(
      store
        .read({ channel: "general", as: "alice", after: 0 })
        .map((message) => message.message),
    ).toEqual(["hi alice"]);
    store.close();
  });

  test("channels and projects are isolated in the same state directory", () => {
    const state = tempDir();
    const project = tempDir();
    const otherProject = tempDir();
    const store = storeFor(state, project);

    expect(chatDatabasePath(state, project)).not.toBe(
      chatDatabasePath(state, otherProject),
    );
    store.send({
      channel: "review",
      from: "alice",
      to: "bob",
      message: "review only",
    });
    store.send({
      channel: "general",
      from: "alice",
      message: "general only",
    });

    expect(
      store.read({ channel: "general", as: "bob", after: 0 }),
    ).toHaveLength(1);
    expect(store.read({ channel: "review", as: "bob", after: 0 })).toHaveLength(
      1,
    );
    store.close();

    const other = storeFor(state, otherProject);
    expect(other.read({ channel: "review", as: "bob", after: 0 })).toHaveLength(
      0,
    );
    other.close();
  });

  test("messages and cursors survive closing and reopening the store", () => {
    const state = tempDir();
    const project = tempDir();

    const first = storeFor(state, project);
    const receipt = first.send({
      channel: "general",
      from: "alice",
      to: "bob",
      message: "persist me",
    });
    first.close();

    const reopened = storeFor(state, project);
    const batch = reopened.read({ channel: "general", as: "bob", after: 0 });
    expect(batch.map((message) => message.message)).toEqual(["persist me"]);
    expect(batch[0]?.seq).toBe(receipt.seq);
    reopened.close();
  });

  test("the chat directory and database are owner-only", () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);
    store.send({
      channel: "general",
      from: "alice",
      message: "permissions",
    });
    expect(statSync(join(state, "chat")).mode & 0o777).toBe(0o700);
    expect(statSync(store.databasePath).mode & 0o777).toBe(0o600);
    store.close();

    // Startup must not force WAL: the default rollback journal avoids the
    // mode-conversion lock that broke concurrent first connects.
    const db = new Database(store.databasePath, { readonly: true });
    expect(db.query("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "delete",
    });
    db.close();
  });

  test("a symlinked chat directory is refused", () => {
    const state = tempDir();
    const project = tempDir();
    const target = tempDir();
    symlinkSync(target, join(state, "chat"));
    expect(() => storeFor(state, project)).toThrow(ConfigError);
  });

  test("symlinked SQLite sidecars are refused before they are touched", () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);
    store.close();

    const target = join(state, "target");
    symlinkSync(target, `${store.databasePath}-journal`);
    expect(() => storeFor(state, project)).toThrow(ConfigError);
  });

  test("validates channels, identities, messages and self-targeting", () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);

    expect(() =>
      store.send({ channel: "bad channel", from: "alice", message: "x" }),
    ).toThrow(UsageError);
    expect(() =>
      store.send({ channel: "general", from: "-bad", message: "x" }),
    ).toThrow(UsageError);
    expect(() =>
      store.send({ channel: "general", from: "alice", message: "   " }),
    ).toThrow(UsageError);
    expect(() =>
      store.send({
        channel: "general",
        from: "alice",
        message: "x".repeat(64 * 1024 + 1),
      }),
    ).toThrow(UsageError);
    expect(() =>
      store.send({
        channel: "general",
        from: "alice",
        to: "alice",
        message: "x",
      }),
    ).toThrow(UsageError);
    store.close();
  });
});

describe("project selection", () => {
  test("--project resolves against the invoking directory and expands home", () => {
    const root = tempDir();
    const worktree = join(root, "worktree");
    const shared = join(root, "shared");
    const homeProject = join(root, "home-project");
    mkdirSync(worktree);
    mkdirSync(shared);
    mkdirSync(homeProject);

    expect(resolveChatProjectDir("../shared", worktree, { HOME: root })).toBe(
      shared,
    );
    expect(
      resolveChatProjectDir("~/home-project", worktree, { HOME: root }),
    ).toBe(homeProject);
    expect(() =>
      resolveChatProjectDir("missing", worktree, { HOME: root }),
    ).toThrow(ConfigError);
  });
});

describe("bounded receive", () => {
  test("an exhausted wait returns an empty batch at the explicit cursor", async () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);
    const first = store.send({
      channel: "general",
      from: "alice",
      message: "old",
    });

    let now = 0;
    const batch = await receiveChatBatch(store, {
      channel: "general",
      as: "bob",
      after: first.seq,
      waitMs: 100,
      pollMs: 25,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    expect(batch.count).toBe(0);
    expect(batch.messages).toEqual([]);
    expect(batch.after).toBe(first.seq);
    expect(batch.cursor).toBe(first.seq);
    store.close();
  });

  test("a wait returns the first batch and advances the cursor", async () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);
    let now = 0;
    const batch = await receiveChatBatch(store, {
      channel: "general",
      as: "bob",
      after: 0,
      waitMs: 100,
      pollMs: 25,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        if (now >= 50) {
          store.send({
            channel: "general",
            from: "alice",
            to: "bob",
            message: "late arrival",
          });
        }
      },
    });

    expect(batch.count).toBe(1);
    expect(batch.messages[0]?.message).toBe("late arrival");
    expect(batch.cursor).toBe(batch.messages[0]?.seq ?? -1);
    store.close();
  });
});

describe("human and stdio input parsing", () => {
  test("human input targets peers and broadcasts otherwise", () => {
    expect(parseHumanChatInput("hello", "alice")).toEqual({
      to: null,
      message: "hello",
    });
    expect(parseHumanChatInput("@bob hello bob", "alice")).toEqual({
      to: "bob",
      message: "hello bob",
    });
    expect(parseHumanChatInput("@all hello", "alice")).toEqual({
      to: null,
      message: "hello",
    });
    expect(parseHumanChatInput("@@literal", "alice")).toEqual({
      to: null,
      message: "@literal",
    });
    expect(parseHumanChatInput("   ", "alice")).toBeNull();
    expect(() => parseHumanChatInput("@alice self", "alice")).toThrow(
      UsageError,
    );
  });

  test("stdio input accepts send and stop records", () => {
    expect(
      parseStdioChatInput('{"type":"send","to":"bob","message":"hi"}'),
    ).toEqual({ type: "send", to: "bob", message: "hi" });
    expect(parseStdioChatInput('{"message":"broadcast"}')).toEqual({
      type: "send",
      to: null,
      message: "broadcast",
    });
    expect(parseStdioChatInput('{"type":"stop"}')).toEqual({ type: "stop" });
    expect(parseStdioChatInput("not json").type).toBe("invalid");
    expect(parseStdioChatInput('{"type":"other"}').type).toBe("invalid");
  });

  test("human rendering escapes control characters and bounds the body", () => {
    expect(escapeForTerminal("a\x1b[31m\nb\\c")).toBe("a\\x1b[31m\\nb\\\\c");
    const line = formatMessageForHuman({
      type: "message",
      seq: 1,
      channel: "general",
      from: "alice",
      to: "bob",
      message: "x".repeat(2_500),
      at: new Date(0).toISOString(),
    });
    expect(line).toStartWith("#general alice -> bob [1] ");
    expect(line).toContain("[truncated 500 chars]");
  });
});

describe("stdio streaming", () => {
  test("writes receipts and incoming records as bounded JSON lines", async () => {
    const state = tempDir();
    const project = tempDir();
    const store = storeFor(state, project);
    store.send({
      channel: "general",
      from: "bob",
      to: "alice",
      message: "incoming\x1b[31m text",
    });

    const stdout = collector();
    const stderr = collector();
    const controller = new AbortController();
    const input = (async function* () {
      await Bun.sleep(20);
      yield '{"type":"send","to":"bob","message":"outgoing"}';
      await Bun.sleep(20);
      yield '{"type":"stop"}';
    })();

    await runChatStream({
      store,
      channel: "general",
      as: "alice",
      mode: "stdio",
      input,
      stdout,
      stderr,
      signal: controller.signal,
      waitMs: 10,
      pollMs: 5,
    });

    const records = stdout.text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const incoming = records.find((record) => record.type === "message");
    expect(incoming?.seq).toBeGreaterThan(0);
    expect(incoming?.message).toBe("incoming\x1b[31m text");
    expect(records.find((record) => record.type === "receipt")?.to).toBe("bob");
    expect(stderr.text).toBe("");
    expect(stdout.text).not.toContain("\n\n");
    store.close();
  });
});

describe("connect CLI integration", () => {
  const config: CliConfig = { profiles: {} };

  async function runProcess(
    argv: string[],
    cwd: string,
    stateDir: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(
      [process.execPath, resolve(import.meta.dir, "../src/main.ts"), ...argv],
      {
        cwd,
        env: {
          ...process.env,
          HOME: stateDir,
          AGENTFLOW_HOME: stateDir,
          AGENTFLOW_STATE_DIR: stateDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  async function invoke(
    argv: string[],
    cwd: string,
    stateDir: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout = collector();
    const stderr = collector();
    const env = { HOME: stateDir, AGENTFLOW_STATE_DIR: stateDir };
    const deps: Partial<CliDeps> = {
      loadConfig: async () => ({ config }),
    };
    const code = await runCli({
      argv,
      cwd,
      env,
      stdout,
      stderr,
      ...deps,
    });
    return { code, stdout: stdout.text, stderr: stderr.text };
  }

  test("one-shot send and receive use JSON receipts, batches and cursors", async () => {
    const state = tempDir();
    const project = tempDir();

    const sent = await invoke(
      [
        "connect",
        "--as",
        "alice",
        "--to",
        "bob",
        "--message",
        "hello from alice",
      ],
      project,
      state,
    );
    expect(sent.code).toBe(0);
    const receipt = JSON.parse(sent.stdout) as {
      type: string;
      seq: number;
      to: string;
    };
    expect(receipt.type).toBe("receipt");
    expect(receipt.to).toBe("bob");
    expect(receipt.seq).toBeGreaterThan(0);

    const broadcast = await invoke(
      ["connect", "general", "--as", "alice", "--message", "hello everyone"],
      project,
      state,
    );
    expect(broadcast.code).toBe(0);

    const received = await invoke(
      ["connect", "--as", "bob", "--receive", "--after", "0", "--wait", "0"],
      project,
      state,
    );
    expect(received.code).toBe(0);
    const batch = JSON.parse(received.stdout) as {
      type: string;
      count: number;
      cursor: number;
      messages: { message: string; to: string | null }[];
    };
    expect(batch.type).toBe("batch");
    expect(batch.count).toBe(2);
    expect(batch.messages.map((entry) => entry.message)).toEqual([
      "hello from alice",
      "hello everyone",
    ]);
    expect(batch.cursor).toBeGreaterThan(0);

    const own = await invoke(
      ["connect", "--as", "alice", "--receive", "--after", "0"],
      project,
      state,
    );
    expect((JSON.parse(own.stdout) as { count: number }).count).toBe(0);

    const resumed = await invoke(
      ["connect", "--as", "bob", "--receive", "--after", String(batch.cursor)],
      project,
      state,
    );
    expect((JSON.parse(resumed.stdout) as { count: number }).count).toBe(0);
    expect((JSON.parse(resumed.stdout) as { cursor: number }).cursor).toBe(
      batch.cursor,
    );
  });

  test("channels and projects stay isolated through the CLI", async () => {
    const state = tempDir();
    const project = tempDir();
    const other = tempDir();

    await invoke(
      ["connect", "review", "--as", "alice", "--message", "review message"],
      project,
      state,
    );

    const otherChannel = await invoke(
      ["connect", "general", "--as", "bob", "--receive", "--after", "0"],
      project,
      state,
    );
    expect((JSON.parse(otherChannel.stdout) as { count: number }).count).toBe(
      0,
    );

    const otherProject = await invoke(
      ["connect", "review", "--as", "bob", "--receive", "--after", "0"],
      other,
      state,
    );
    expect((JSON.parse(otherProject.stdout) as { count: number }).count).toBe(
      0,
    );
  });

  test("a bounded wait expires successfully with an empty batch", async () => {
    const state = tempDir();
    const project = tempDir();
    const received = await invoke(
      ["connect", "--as", "bob", "--receive", "--after", "7", "--wait", "30"],
      project,
      state,
    );
    expect(received.code).toBe(0);
    const batch = JSON.parse(received.stdout) as {
      count: number;
      after: number;
      cursor: number;
    };
    expect(batch.count).toBe(0);
    expect(batch.after).toBe(7);
    expect(batch.cursor).toBe(7);
  });

  test("conflicting modes and invalid input are usage errors", async () => {
    const state = tempDir();
    const project = tempDir();
    const cases: string[][] = [
      ["connect", "--as", "alice", "--message", "x", "--receive"],
      ["connect", "--as", "alice", "--stdio", "--message", "x"],
      ["connect", "--as", "alice", "--to", "bob", "--receive"],
      ["connect", "--as", "alice", "--wait", "10", "--message", "x"],
      ["connect", "--message", "x"],
      ["connect", "--as", "alice", "--message", "   "],
      ["connect", "--as", "alice", "--receive", "--wait", "600001"],
      ["connect", "bad channel", "--as", "alice", "--receive"],
    ];
    for (const argv of cases) {
      const result = await invoke(argv, project, state);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("agentflow:");
    }
  });

  test("--project joins one shared project from different worktrees", async () => {
    const root = tempDir();
    const worktreeA = join(root, "a");
    const worktreeB = join(root, "b");
    const shared = join(root, "shared");
    mkdirSync(worktreeA);
    mkdirSync(worktreeB);
    mkdirSync(shared);

    // The selected project's own config supplies its state directory; both
    // worktrees must load that config relative to the shared project.
    const sharedConfig: CliConfig = { profiles: {}, stateDir: "./state" };
    const loadedFrom: string[] = [];
    const run = async (
      projectCwd: string,
      argv: string[],
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      const stdout = collector();
      const stderr = collector();
      const code = await runCli({
        argv,
        cwd: projectCwd,
        env: { HOME: root },
        stdout,
        stderr,
        loadConfig: async (options) => {
          loadedFrom.push(options.cwd ?? "");
          return { config: sharedConfig };
        },
      });
      return { code, stdout: stdout.text, stderr: stderr.text };
    };

    const sent = await run(worktreeA, [
      "connect",
      "--project",
      "../shared",
      "--as",
      "alice",
      "--message",
      "shared hello",
    ]);
    expect(sent.code).toBe(0);
    expect(loadedFrom).toContain(shared);

    const received = await run(worktreeB, [
      "connect",
      "--project",
      "../shared",
      "--as",
      "bob",
      "--receive",
      "--after",
      "0",
    ]);
    expect(received.code).toBe(0);
    expect((JSON.parse(received.stdout) as { count: number }).count).toBe(1);

    // Without --project the same worktree stays in its own project scope.
    const isolated = await run(worktreeB, [
      "connect",
      "--as",
      "bob",
      "--receive",
      "--after",
      "0",
    ]);
    expect(isolated.code).toBe(0);
    expect((JSON.parse(isolated.stdout) as { count: number }).count).toBe(0);
    expect(loadedFrom).toContain(worktreeB);
    expect(existsSync(join(shared, "state", "chat"))).toBe(true);
  });

  test("20 simultaneous sender/receiver pairs start from empty state without lock errors", async () => {
    const state = tempDir();
    const project = tempDir();

    const pairs = await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const sender = runProcess(
          [
            "connect",
            "--as",
            `pair-sender-${index}`,
            "--message",
            `pair-${index}`,
          ],
          project,
          state,
        );
        const receiver = runProcess(
          [
            "connect",
            "--as",
            `pair-reader-${index}`,
            "--receive",
            "--after",
            "0",
            "--wait",
            "3000",
          ],
          project,
          state,
        );
        return Promise.all([sender, receiver]);
      }),
    );
    for (const [sender, receiver] of pairs) {
      expect(sender.code).toBe(0);
      expect(sender.stderr).toBe("");
      expect(receiver.code).toBe(0);
      expect(receiver.stderr).toBe("");
    }

    const observer = await runProcess(
      ["connect", "--as", "observer", "--receive", "--after", "0"],
      project,
      state,
    );
    expect(observer.code).toBe(0);
    const batch = JSON.parse(observer.stdout) as {
      count: number;
      cursor: number;
    };
    expect(batch.count).toBe(20);
    expect(batch.cursor).toBe(20);
  }, 60_000);

  test("20 simultaneous processes initialize an empty state without a lock error", async () => {
    const state = tempDir();
    const project = tempDir();

    const sends = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        runProcess(
          ["connect", "--as", `agent-${index}`, "--message", `first-${index}`],
          project,
          state,
        ),
      ),
    );
    for (const result of sends) {
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
    }
    const sequences = sends.map(
      (result) => (JSON.parse(result.stdout) as { seq: number }).seq,
    );
    expect(new Set(sequences).size).toBe(20);
    expect(Math.min(...sequences)).toBe(1);
    expect(Math.max(...sequences)).toBe(20);

    const receives = await Promise.all(
      Array.from({ length: 20 }, () =>
        runProcess(
          ["connect", "--as", "observer", "--receive", "--after", "0"],
          project,
          state,
        ),
      ),
    );
    for (const result of receives) {
      expect(result.code).toBe(0);
      const batch = JSON.parse(result.stdout) as {
        count: number;
        cursor: number;
      };
      expect(batch.count).toBe(20);
      expect(batch.cursor).toBe(20);
    }
  }, 60_000);
});
