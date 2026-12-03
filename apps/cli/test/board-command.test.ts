import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv } from "../src/args";
import {
  boardLinkagePath,
  loadBoardModule,
  runBoardCommand,
  type BoardIssueLike,
  type BoardLike,
  type BoardModule,
} from "../src/board-command";
import { CliError, UsageError } from "../src/errors";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-board-command-test-"));
  tempDirs.push(dir);
  return dir;
}

interface Fixture {
  module: BoardModule;
  calls: [method: string, ...args: unknown[]][];
  issue: BoardIssueLike;
}

interface FixtureOptions {
  /** Resolve each issue the way an actual Beads board would. */
  show?: (id: string) => Promise<BoardIssueLike>;
}

function fixture(options: FixtureOptions = {}): Fixture {
  const calls: Fixture["calls"] = [];
  const issue = { id: "af-1", status: "open" };
  const board: Omit<BoardLike, "cwd" | "workspace"> = {
    ready: async () => {
      calls.push(["ready"]);
      return [issue, { id: "af-2" }];
    },
    show: async (id) => {
      calls.push(["show", id]);
      return options.show ? options.show(id) : issue;
    },
    claim: async (id) => {
      calls.push(["claim", id]);
      return issue;
    },
    status: async (id, status: string) => {
      calls.push(["status", id, status]);
      if (status === "closed") throw new Error("use close() with evidence");
      return issue;
    },
    close: async (id, request) => {
      calls.push(["close", id, request]);
      return issue;
    },
    unblock: async (id, dependency, request) => {
      calls.push(["unblock", id, dependency, request]);
      return issue;
    },
  };
  return {
    calls,
    issue,
    module: {
      createBoard: async (options) => {
        calls.push(["createBoard", options]);
        const { cwd } = options;
        const beadsDir = join(cwd, ".beads");
        return {
          ...board,
          cwd,
          workspace: async () => ({ cwd, beadsDir, location: beadsDir }),
        };
      },
    },
  };
}

describe("board command integration", () => {
  test("ready and show use the actual board API", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const fake = fixture();

    const ready = await runBoardCommand({
      args: parseArgv(["board", "ready", "--limit", "1"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(ready).toEqual([{ id: "af-1", status: "open" }]);

    const shown = await runBoardCommand({
      args: parseArgv(["board", "show", "af-1"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(shown).toEqual({ ...fake.issue, linkage: null });
    expect(fake.calls).toEqual([
      ["createBoard", { cwd: repo }],
      ["ready"],
      ["createBoard", { cwd: repo }],
      ["show", "af-1"],
    ]);
  });

  test("claim persists the run/agent association after the atomic claim", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const fake = fixture();

    const issue = await runBoardCommand({
      args: parseArgv([
        "board",
        "claim",
        "af-1",
        "--run",
        "run-1",
        "--agent",
        "worker",
      ]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(issue).toEqual({
      ...fake.issue,
      linkage: { issueId: "af-1", runId: "run-1", agentId: "worker" },
    });
    expect(fake.calls.slice(0, 2)).toEqual([
      ["createBoard", { cwd: repo }],
      ["claim", "af-1"],
    ]);
    const stored = await Bun.file(boardLinkagePath(repo, "af-1")).json();
    expect(stored).toMatchObject({
      issueId: "af-1",
      runId: "run-1",
      agentId: "worker",
    });
  });

  test("status, close and unblock pass the board module's native shapes", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const fake = fixture();

    await runBoardCommand({
      args: parseArgv(["board", "status", "af-1", "--state", "in_progress"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    await runBoardCommand({
      args: parseArgv([
        "board",
        "close",
        "af-1",
        "--reason",
        "verified",
        "--evidence",
        "bun test",
      ]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    await runBoardCommand({
      args: parseArgv([
        "board",
        "unblock",
        "af-1",
        "--dependency",
        "af-0",
        "--reason",
        "resolved",
      ]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(fake.calls).toContainEqual(["status", "af-1", "in_progress"]);
    expect(fake.calls).toContainEqual([
      "close",
      "af-1",
      { reason: "verified", evidence: "bun test" },
    ]);
    expect(fake.calls).toContainEqual([
      "unblock",
      "af-1",
      "af-0",
      { reason: "resolved" },
    ]);
  });

  test("rejects a claim without a run and a closed status update before mutation", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const fake = fixture();

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "claim", "af-1"]),
        cwd: repo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toBeInstanceOf(UsageError);

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "status", "af-1", "--state", "closed"]),
        cwd: repo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toThrow("close");

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "linked"]),
        cwd: repo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toBeInstanceOf(UsageError);

    expect(fake.calls.some((call) => call[0] === "claim")).toBe(false);
  });

  test("a board command without an installed package fails with setup guidance", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    try {
      await runBoardCommand({
        args: parseArgv(["board", "ready"]),
        cwd: repo,
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      const cli = error as CliError;
      expect(cli.code).toBe("RUNTIME");
      expect(cli.message).toContain("@nones/agentflow-beads");
      expect(cli.message).toContain("not installed");
      expect(cli.hint).toContain("bun add @nones/agentflow-beads");
    }
  });

  test("loadBoardModule resolves the package from the selected project", async () => {
    const module = await loadBoardModule({ cwd: process.cwd() });
    expect(typeof module.createBoard).toBe("function");
  });

  test("linked returns actual issues filtered by run and optional agent", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const issues: Record<string, BoardIssueLike> = {
      "af-1": { id: "af-1", title: "Already closed", status: "closed" },
      "af-2": { id: "af-2", status: "open" },
      "af-3": { id: "af-3", status: "in_progress" },
    };
    const issueFor = (id: string): BoardIssueLike => issues[id] ?? { id };
    const fake = fixture({ show: async (id) => issueFor(id) });
    const claim = async (taskId: string, runId: string, agent?: string) => {
      await runBoardCommand({
        args: parseArgv([
          "board",
          "claim",
          taskId,
          "--run",
          runId,
          ...(agent === undefined ? [] : ["--agent", agent]),
        ]),
        cwd: repo,
        loadBoard: async () => fake.module,
      });
    };
    await claim("af-1", "run-1", "agent-a");
    await claim("af-2", "run-1", "agent-b");
    await claim("af-3", "run-2");
    fake.calls.length = 0;

    const byRun = await runBoardCommand({
      args: parseArgv(["board", "linked", "--run", "run-1", "--json"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(byRun).toEqual([
      {
        ...issueFor("af-1"),
        linkage: { issueId: "af-1", runId: "run-1", agentId: "agent-a" },
      },
      {
        ...issueFor("af-2"),
        linkage: { issueId: "af-2", runId: "run-1", agentId: "agent-b" },
      },
    ]);
    expect(
      fake.calls.filter((call) => call[0] === "show").map((call) => call[1]),
    ).toEqual(["af-1", "af-2"]);

    const byAgent = await runBoardCommand({
      args: parseArgv([
        "board",
        "linked",
        "--run",
        "run-1",
        "--agent",
        "agent-b",
      ]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(byAgent).toEqual([
      {
        ...issueFor("af-2"),
        linkage: { issueId: "af-2", runId: "run-1", agentId: "agent-b" },
      },
    ]);

    const limited = await runBoardCommand({
      args: parseArgv(["board", "linked", "--run", "run-1", "--limit", "1"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(limited).toEqual([
      {
        ...issueFor("af-1"),
        linkage: { issueId: "af-1", runId: "run-1", agentId: "agent-a" },
      },
    ]);

    const otherRun = await runBoardCommand({
      args: parseArgv(["board", "linked", "--run", "run-2"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(otherRun).toEqual([
      {
        ...issueFor("af-3"),
        linkage: { issueId: "af-3", runId: "run-2", agentId: null },
      },
    ]);
  });

  test("linked is empty when the repository has no linkage store", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const fake = fixture();

    const result = await runBoardCommand({
      args: parseArgv(["board", "linked", "--run", "run-1"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(result).toEqual([]);
    expect(fake.calls.some((call) => call[0] === "show")).toBe(false);
  });

  test("linked skips stale issues but surfaces systemic board failures", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".beads"));
    const issues: Record<string, BoardIssueLike> = {
      "af-1": { id: "af-1", status: "closed" },
      "af-2": { id: "af-2", status: "open" },
    };
    const stale = Object.assign(new Error("issue af-1 not found"), {
      name: "BoardCommandError",
      exitCode: 1,
      stderr: 'Error: Issue "af-1" not found',
    });
    const fake = fixture({
      show: async (id) => {
        if (id === "af-1") throw stale;
        return issues[id] ?? { id };
      },
    });
    for (const taskId of ["af-1", "af-2"]) {
      await runBoardCommand({
        args: parseArgv([
          "board",
          "claim",
          taskId,
          "--run",
          "run-1",
          "--agent",
          "worker",
        ]),
        cwd: repo,
        loadBoard: async () => fake.module,
      });
    }

    const result = await runBoardCommand({
      args: parseArgv(["board", "linked", "--run", "run-1", "--limit", "1"]),
      cwd: repo,
      loadBoard: async () => fake.module,
    });
    expect(result).toEqual([
      {
        ...issues["af-2"],
        linkage: { issueId: "af-2", runId: "run-1", agentId: "worker" },
      },
    ]);

    const failure = Object.assign(
      new Error(
        "bd command failed with exit code 3: show af-1 --json\ndatabase is locked",
      ),
      {
        name: "BoardCommandError",
        exitCode: 3,
        stderr: "database is locked",
      },
    );
    const failing = fixture({
      show: async () => {
        throw failure;
      },
    });
    await expect(
      runBoardCommand({
        args: parseArgv(["board", "linked", "--run", "run-1"]),
        cwd: repo,
        loadBoard: async () => failing.module,
      }),
    ).rejects.toBe(failure);
  });

  test("linked refuses symlinked linkage directories and files", async () => {
    const directoryRepo = tempDir();
    mkdirSync(join(directoryRepo, ".beads"));
    const outside = tempDir();
    symlinkSync(outside, join(directoryRepo, ".beads", "agentflow"));
    const fake = fixture();

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "linked", "--run", "run-1"]),
        cwd: directoryRepo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toThrow(/symlinked board linkage directory/);

    const fileRepo = tempDir();
    mkdirSync(join(fileRepo, ".beads", "agentflow"), { recursive: true });
    const target = join(outside, "af-1.json");
    writeFileSync(
      target,
      JSON.stringify({ issueId: "af-1", runId: "run-1", agentId: null }),
    );
    symlinkSync(target, join(fileRepo, ".beads", "agentflow", "af-1.json"));

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "linked", "--run", "run-1"]),
        cwd: fileRepo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toThrow(/symlinked board linkage/);
  });

  test("linked validates linkage file names and record keys", async () => {
    const mismatchRepo = tempDir();
    mkdirSync(join(mismatchRepo, ".beads", "agentflow"), { recursive: true });
    writeFileSync(
      join(mismatchRepo, ".beads", "agentflow", "af-1.json"),
      JSON.stringify({ issueId: "af-2", runId: "run-1", agentId: null }),
    );
    const fake = fixture();

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "linked", "--run", "run-1"]),
        cwd: mismatchRepo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toThrow(/expected af-1/);

    const filenameRepo = tempDir();
    mkdirSync(join(filenameRepo, ".beads", "agentflow"), { recursive: true });
    writeFileSync(
      join(filenameRepo, ".beads", "agentflow", "bad%ZZ.json"),
      JSON.stringify({ issueId: "af-1", runId: "run-1", agentId: null }),
    );

    await expect(
      runBoardCommand({
        args: parseArgv(["board", "linked", "--run", "run-1"]),
        cwd: filenameRepo,
        loadBoard: async () => fake.module,
      }),
    ).rejects.toThrow(/invalid board linkage filename/);
  });
});
