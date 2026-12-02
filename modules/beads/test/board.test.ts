import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BoardCommandError,
  BoardExecutionError,
  BoardInputError,
  BoardProtocolError,
  BoardValidationError,
  BoardWorkspaceError,
  DEFAULT_MAX_STDIN_BYTES,
  beadsDirectoryFor,
  bunBoardExecutor,
  createAssignmentLink,
  createBoard,
  parseAssignmentLink,
  serializeAssignmentLink,
  type BoardCommandResult,
  type BoardExecOptions,
  type BoardExecutor,
} from "../src/board";

interface RecordedCall {
  readonly argv: readonly string[];
  readonly options: BoardExecOptions;
}

type Handler = (
  argv: readonly string[],
  options: BoardExecOptions,
) => BoardCommandResult | Promise<BoardCommandResult>;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function repo(withBeads = true): string {
  const cwd = mkdtempSync(join(tmpdir(), "agentflow-board-test-"));
  tempDirs.push(cwd);
  if (withBeads) mkdirSync(join(cwd, ".beads"));
  return cwd;
}

function ok(value: unknown): BoardCommandResult {
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

function result(code: number, stdout = "", stderr = ""): BoardCommandResult {
  return { code, stdout, stderr };
}

function recorder(handler: Handler): {
  exec: BoardExecutor;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const exec: BoardExecutor = async (argv, options) => {
    calls.push({ argv: [...argv], options });
    return handler(argv, options);
  };
  return { exec, calls };
}

function whereOk(cwd: string): BoardCommandResult {
  const beadsDir = beadsDirectoryFor(cwd);
  return ok({ beads_dir: beadsDir, database_path: join(beadsDir, "beads.db") });
}

function commandNames(calls: readonly RecordedCall[]): string[] {
  return calls.map((call) => call.argv.join(" "));
}

describe("board workspace scoping", () => {
  test("probes bd where and runs every command in the selected repository", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "ready")
        return ok([{ id: "af-frw.5", title: "board", status: "open" }]);
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });
    const previousDb = Bun.env.BEADS_DB;
    Bun.env.BEADS_DB = "/global/beads.db";
    try {
      const board = createBoard({ cwd, exec });
      const issues = await board.ready();

      expect(issues.map((issue) => issue.id)).toEqual(["af-frw.5"]);
      expect(commandNames(calls)).toEqual(["where --json", "ready --json"]);
      expect(calls[0]?.options.cwd).toBe(cwd);
      expect(calls[0]?.options.env.BEADS_DIR).toBe(join(cwd, ".beads"));
      expect(calls[0]?.options.env.BEADS_DB).toBeUndefined();
      expect(calls[0]?.options.env.GIT_ALLOW_PROTOCOL).toBe("file");
      expect(calls[0]?.options.stdin).toBeUndefined();
    } finally {
      if (previousDb === undefined) delete Bun.env.BEADS_DB;
      else Bun.env.BEADS_DB = previousDb;
    }
  });

  test("refuses to run without an existing local .beads workspace", async () => {
    const cwd = repo(false);
    const { exec, calls } = recorder(() => {
      throw new Error("executor must not run");
    });

    const board = createBoard({ cwd, exec });
    await expect(board.ready()).rejects.toBeInstanceOf(BoardWorkspaceError);
    expect(calls).toEqual([]);
  });

  test("rejects a symlinked .beads workspace", async () => {
    const cwd = repo(false);
    const other = repo();
    symlinkSync(join(other, ".beads"), join(cwd, ".beads"), "dir");
    const { exec, calls } = recorder(() => {
      throw new Error("executor must not run");
    });

    const board = createBoard({ cwd, exec });
    await expect(board.ready()).rejects.toBeInstanceOf(BoardWorkspaceError);
    expect(calls).toEqual([]);
  });

  test("rejects a reported home workspace instead of falling back", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where")
        return ok({ beads_dir: join(homedir(), ".beads") });
      return ok([]);
    });

    const board = createBoard({ cwd, exec });
    await expect(board.ready()).rejects.toBeInstanceOf(BoardWorkspaceError);
    expect(commandNames(calls)).toEqual(["where --json"]);
  });

  test("rejects a where result without a usable path", async () => {
    const cwd = repo();
    const { exec } = recorder((argv) => {
      if (argv[0] === "where") return ok({ backend: "sqlite" });
      return ok([]);
    });

    const board = createBoard({ cwd, exec });
    await expect(board.workspace()).rejects.toBeInstanceOf(BoardWorkspaceError);
  });

  test("accepts a database path inside the repository .beads directory", async () => {
    const cwd = repo();
    const { exec } = recorder((argv) => {
      if (argv[0] === "where") {
        return ok({ database_path: join(cwd, ".beads", "beads.db") });
      }
      return ok([]);
    });

    const board = createBoard({ cwd, exec });
    const workspace = await board.workspace();
    expect(workspace.cwd).toBe(cwd);
    expect(workspace.beadsDir).toBe(join(cwd, ".beads"));
    expect(workspace.location).toBe(
      join(realpathSync(join(cwd, ".beads")), "beads.db"),
    );
  });
});

describe("board mutations", () => {
  test("show normalizes an issue wrapper from bd", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "show")
        return ok({ issue: { id: "bd-1", status: "open" } });
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    const issue = await board.show("bd-1");

    expect(issue.id).toBe("bd-1");
    expect(commandNames(calls)).toEqual(["where --json", "show bd-1 --json"]);
  });

  test("claims atomically with bd update --claim and does not set status or blockers", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "update")
        return ok({ id: "bd-1", status: "in_progress", assignee: "me" });
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    const issue = await board.claim("bd-1");

    expect(issue.status).toBe("in_progress");
    expect(commandNames(calls)).toEqual([
      "where --json",
      "update bd-1 --claim --json",
    ]);
    expect(calls[1]?.argv).not.toContain("--status");
    expect(calls[1]?.argv).not.toContain("dependencies");
  });

  test("updates an allowed status through the update command", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "update") return ok({ id: "bd-1", status: "blocked" });
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    const issue = await board.status("bd-1", "blocked");

    expect(issue.status).toBe("blocked");
    expect(commandNames(calls)).toEqual([
      "where --json",
      "update bd-1 --status blocked --json",
    ]);
  });

  test("rejects status(closed) before any command so close evidence is required", async () => {
    const cwd = repo();
    const { exec, calls } = recorder(() => {
      throw new Error("executor must not run");
    });

    const board = createBoard({ cwd, exec });
    await expect(
      board.status("bd-1", "closed" as never),
    ).rejects.toBeInstanceOf(BoardValidationError);
    expect(calls).toEqual([]);
  });
});

describe("board close", () => {
  test("requires a reason and passes evidence to bd close", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "close") return ok({ id: "bd-1", status: "closed" });
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    const issue = await board.close("bd-1", {
      reason: "tests pass",
      evidence: "bun test apps/cli/test/board.test.ts",
    });

    expect(issue.status).toBe("closed");
    expect(commandNames(calls)).toEqual([
      "where --json",
      "close bd-1 --reason tests pass [evidence: bun test apps/cli/test/board.test.ts] --json",
    ]);
  });

  test("rejects a missing reason before probing or mutating", async () => {
    const cwd = repo();
    const { exec, calls } = recorder(() => {
      throw new Error("executor must not run");
    });

    const board = createBoard({ cwd, exec });
    await expect(board.close("bd-1", { reason: "   " })).rejects.toBeInstanceOf(
      BoardValidationError,
    );
    expect(calls).toEqual([]);
  });

  test("preserves the original command error, exit code, stdout, and stderr", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "close")
        return result(3, "partial output", "database is locked");
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    let caught: unknown;
    try {
      await board.close("bd-1", { reason: "done" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BoardCommandError);
    const error = caught as BoardCommandError;
    expect(error.exitCode).toBe(3);
    expect(error.stdout).toBe("partial output");
    expect(error.stderr).toBe("database is locked");
    expect(error.argv).toEqual(["close", "bd-1", "--reason", "done", "--json"]);
    expect(error.message).toContain("database is locked");
    expect(commandNames(calls)).toHaveLength(2);
  });
});

describe("board unblock", () => {
  test("uses a transactional batch with audit text and stdin, then fresh show", async () => {
    const cwd = repo();
    let shows = 0;
    const { exec, calls } = recorder((argv, options) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "show") {
        shows += 1;
        return ok({
          id: "bd-1",
          status: "blocked",
          dependencies:
            shows === 1 ? [{ id: "bd-2" }, { id: "bd-3" }] : [{ id: "bd-3" }],
        });
      }
      if (argv[0] === "batch") {
        expect(argv).toEqual([
          "batch",
          "--message",
          "remove dependency bd-2 from bd-1; reason: upstream fix landed",
          "--json",
        ]);
        expect(options.stdin).toBe("dep remove bd-1 bd-2\n");
        return ok({ ok: true });
      }
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    const issue = await board.unblock("bd-1", "bd-2", {
      reason: "upstream fix landed",
    });

    expect(issue.id).toBe("bd-1");
    expect(issue.dependencies).toEqual([{ id: "bd-3" }]);
    expect(commandNames(calls)).toEqual([
      "where --json",
      "show bd-1 --json",
      "batch --message remove dependency bd-2 from bd-1; reason: upstream fix landed --json",
      "show bd-1 --json",
    ]);
    expect(calls[2]?.options.stdin).toBe("dep remove bd-1 bd-2\n");
    expect(calls[1]?.options.stdin).toBeUndefined();
    expect(calls[3]?.options.stdin).toBeUndefined();
  });

  test("reports a protocol error if the fresh show still lists the removed dependency", async () => {
    const cwd = repo();
    let shows = 0;
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "show") {
        shows += 1;
        return ok({
          id: "bd-1",
          dependencies: shows === 1 ? [{ id: "bd-2" }] : [{ id: "bd-2" }],
        });
      }
      if (argv[0] === "batch") return ok({ ok: true });
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    await expect(
      board.unblock("bd-1", "bd-2", { reason: "retry" }),
    ).rejects.toBeInstanceOf(BoardProtocolError);
    expect(commandNames(calls)).toEqual([
      "where --json",
      "show bd-1 --json",
      "batch --message remove dependency bd-2 from bd-1; reason: retry --json",
      "show bd-1 --json",
    ]);
  });

  test("refuses to remove a dependency that is not listed by exact ID", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "show") {
        return ok({ id: "bd-1", dependencies: [{ id: "bd-3" }] });
      }
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    await expect(
      board.unblock("bd-1", "bd-2", { reason: "not actually blocked by this" }),
    ).rejects.toBeInstanceOf(BoardValidationError);
    expect(commandNames(calls)).toEqual(["where --json", "show bd-1 --json"]);
  });

  test("refuses when bd show does not expose dependency data", async () => {
    const cwd = repo();
    const { exec, calls } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "show") return ok({ id: "bd-1", status: "blocked" });
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    await expect(
      board.unblock("bd-1", "bd-2", { reason: "remove one blocker" }),
    ).rejects.toBeInstanceOf(BoardValidationError);
    expect(commandNames(calls)).toEqual(["where --json", "show bd-1 --json"]);
  });

  test("requires a reason and exact, non-self dependency IDs before any command", async () => {
    const cwd = repo();
    const { exec, calls } = recorder(() => {
      throw new Error("executor must not run");
    });
    const board = createBoard({ cwd, exec });

    await expect(
      board.unblock("bd-1", "bd-2", { reason: "  " }),
    ).rejects.toBeInstanceOf(BoardValidationError);
    await expect(
      board.unblock("bd-1", "bd-1", { reason: "self" }),
    ).rejects.toBeInstanceOf(BoardValidationError);
    await expect(
      board.unblock("bd 1", "bd-2", { reason: "bad id" }),
    ).rejects.toBeInstanceOf(BoardValidationError);
    expect(calls).toEqual([]);
  });
});

describe("board protocol and executor failures", () => {
  test("rejects non-JSON bd output and keeps the raw streams", async () => {
    const cwd = repo();
    const { exec } = recorder((argv) => {
      if (argv[0] === "where") return whereOk(cwd);
      if (argv[0] === "ready") return result(0, "not json", "");
      throw new Error(`unexpected command ${argv.join(" ")}`);
    });

    const board = createBoard({ cwd, exec });
    let caught: unknown;
    try {
      await board.ready();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BoardProtocolError);
    expect((caught as BoardProtocolError).stdout).toBe("not json");
  });

  test("preserves an executor's original error as the cause", async () => {
    const cwd = repo();
    const original = new Error("spawn failed");
    const { exec } = recorder(() => {
      throw original;
    });

    const board = createBoard({ cwd, exec });
    let caught: unknown;
    try {
      await board.ready();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BoardExecutionError);
    const error = caught as BoardExecutionError;
    expect(error.originalError).toBe(original);
    expect(error.cause).toBe(original);
  });
});

describe("default executor", () => {
  test("invokes bd --sandbox, pins the workspace env, and closes piped stdin", async () => {
    const cwd = repo();
    const binDir = join(cwd, "bin");
    mkdirSync(binDir);
    const capture = join(cwd, "capture.json");
    const executable = join(binDir, "bd");
    const script = `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const capture = Bun.env.FAKE_BD_CAPTURE;
if (!capture) process.exit(2);
const stdin = await Bun.stdin.text();
writeFileSync(capture, JSON.stringify({
  executable: process.argv[1],
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    BEADS_DIR: Bun.env.BEADS_DIR ?? null,
    GIT_ALLOW_PROTOCOL: Bun.env.GIT_ALLOW_PROTOCOL ?? null,
  },
  stdin,
}));
process.stdout.write(JSON.stringify({ ok: true }));
`;
    writeFileSync(executable, script, { mode: 0o755 });
    chmodSync(executable, 0o755);

    const result = await bunBoardExecutor(
      ["batch", "--message", "audit", "--json"],
      {
        cwd,
        env: {
          PATH: `${binDir}:${Bun.env.PATH ?? ""}`,
          HOME: Bun.env.HOME ?? cwd,
          BEADS_DIR: join(cwd, ".beads"),
          GIT_ALLOW_PROTOCOL: "file",
          FAKE_BD_CAPTURE: capture,
        },
        maxOutputBytes: 4096,
        stdin: "dep remove bd-1 bd-2\n",
      },
    );

    expect(result.code).toBe(0);
    const recorded = JSON.parse(readFileSync(capture, "utf8")) as {
      executable: string;
      argv: string[];
      cwd: string;
      env: { BEADS_DIR: string | null; GIT_ALLOW_PROTOCOL: string | null };
      stdin: string;
    };
    expect(recorded.executable.endsWith("/bd")).toBe(true);
    expect(recorded.argv).toEqual([
      "--sandbox",
      "batch",
      "--message",
      "audit",
      "--json",
    ]);
    expect(recorded.cwd).toBe(realpathSync(cwd));
    expect(recorded.env.BEADS_DIR).toBe(join(cwd, ".beads"));
    expect(recorded.env.GIT_ALLOW_PROTOCOL).toBe("file");
    expect(recorded.stdin).toBe("dep remove bd-1 bd-2\n");
  });

  test("rejects piped stdin above the cap before spawning", () => {
    const cwd = repo();
    return expect(
      bunBoardExecutor(["batch", "--json"], {
        cwd,
        env: { PATH: Bun.env.PATH ?? "" },
        maxOutputBytes: 1024,
        stdin: "x".repeat(DEFAULT_MAX_STDIN_BYTES + 1),
      }),
    ).rejects.toBeInstanceOf(BoardInputError);
  });
});

describe("assignment helpers", () => {
  test("validate and round-trip serializable associations without owning storage", () => {
    const link = createAssignmentLink({
      issueId: "af-frw.5",
      runId: "run_123",
      agentId: "agent_1",
    });

    expect(Object.isFrozen(link)).toBe(true);
    expect(parseAssignmentLink(serializeAssignmentLink(link))).toEqual(link);
    expect(parseAssignmentLink({ ...link })).toEqual(link);
  });

  test("reject malformed or whitespace-bearing associations", () => {
    expect(() =>
      createAssignmentLink({
        issueId: " ",
        runId: "run_1",
        agentId: "agent_1",
      }),
    ).toThrow(BoardValidationError);
    expect(() =>
      createAssignmentLink({
        issueId: "bd-1",
        runId: "run 1",
        agentId: "agent_1",
      }),
    ).toThrow(BoardValidationError);
    expect(() => parseAssignmentLink("{")).toThrow(BoardValidationError);
    expect(() => parseAssignmentLink([])).toThrow(BoardValidationError);
  });
});
