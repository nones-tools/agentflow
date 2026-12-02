import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

function fixture(): Fixture {
  const calls: Fixture["calls"] = [];
  const issue = { id: "af-1", status: "open" };
  const board: Omit<BoardLike, "cwd" | "workspace"> = {
    ready: async () => {
      calls.push(["ready"]);
      return [issue, { id: "af-2" }];
    },
    show: async (id) => {
      calls.push(["show", id]);
      return issue;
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
});
