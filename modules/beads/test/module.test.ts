import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentFlowModuleOperationContext } from "@nones/agentflow-core";
import {
  BEADS_GUARD_PERMISSIONS,
  createBeadsModule,
  type BoardCommandResult,
  type BoardExecOptions,
  type BoardExecutor,
} from "../src/index";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-beads-module-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, ".beads"));
  return realpathSync(dir);
}

function context(cwd: string): AgentFlowModuleOperationContext {
  return {
    runId: "run-1",
    agentId: "agent-1",
    turnId: "turn-1",
    turn: 2,
    call: 1,
    cwd,
    signal: new AbortController().signal,
  };
}

interface Fixture {
  calls: Array<{ argv: readonly string[]; options: BoardExecOptions }>;
  exec: BoardExecutor;
}

function fixture(
  cwd: string,
  options: { fail?: boolean; issues?: unknown[] } = {},
): Fixture {
  const calls: Fixture["calls"] = [];
  const issue = {
    id: "af-1",
    title: "A ".repeat(500),
    status: "open",
    priority: 2,
    issue_type: "task",
    description: "description ".repeat(500),
    dependencies: [{ id: "af-0" }, "af-x"],
    stdout: "RAW STDOUT MUST NOT LEAK",
  };
  const exec: BoardExecutor = async (argv, execOptions) => {
    calls.push({ argv, options: execOptions });
    if (options.fail) {
      return {
        code: 2,
        stdout: "RAW STDOUT MUST NOT LEAK",
        stderr: "SECRET RAW COMMAND OUTPUT",
      };
    }
    if (argv[0] === "where") {
      return ok({ beads_dir: join(cwd, ".beads") });
    }
    if (argv[0] === "ready") {
      const issues =
        options.issues ??
        Array.from({ length: 30 }, (_, index) => ({
          ...issue,
          id: `af-${index + 1}`,
        }));
      return ok({ issues });
    }
    if (argv[0] === "show") {
      return ok({ issue });
    }
    if (argv[0] === "update" || argv[0] === "close") {
      return ok({ issue });
    }
    return { code: 1, stdout: "", stderr: `unexpected ${argv.join(" ")}` };
  };
  return { calls, exec };
}

function ok(value: unknown): BoardCommandResult {
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

function operation(module: ReturnType<typeof createBeadsModule>, name: string) {
  const found = module.operations.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`missing operation ${name}`);
  return found;
}

describe("beads module", () => {
  test("is read-only by default with short instructions and native guards", () => {
    const cwd = repo();
    const fake = fixture(cwd);
    const module = createBeadsModule({ cwd, exec: fake.exec, maxReady: 5 });

    expect(module.id).toBe("beads");
    expect(module.operations.map((entry) => entry.name)).toEqual([
      "beads.ready",
      "beads.show",
    ]);
    expect(module.instructions).toContain(cwd);
    expect(module.instructions).toContain("read-only");
    expect(module.instructions).not.toContain("af-1");
    expect(module.permissions).toEqual(BEADS_GUARD_PERMISSIONS);
    expect(module.permissions).toContainEqual({
      action: "shell",
      resource: "bd *",
      effect: "deny",
    });
    expect(module.permissions).toContainEqual({
      action: "shell",
      resource: "*/agentflow board *",
      effect: "deny",
    });
    expect(module.permissions).toContainEqual({
      action: "shell",
      resource: "*apps/cli/src/main.ts board*",
      effect: "deny",
    });
    for (const pattern of [".beads/**", "**/.beads/**"]) {
      expect(module.permissions).toContainEqual({
        action: "read",
        resource: pattern,
        effect: "deny",
      });
      expect(module.permissions).toContainEqual({
        action: "edit",
        resource: pattern,
        effect: "deny",
      });
    }
  });

  test("ready applies a bounded limit and returns short summaries only", async () => {
    const cwd = repo();
    const fake = fixture(cwd);
    const module = createBeadsModule({
      cwd,
      exec: fake.exec,
      maxReady: 5,
      maxText: 20,
    });

    const result = (await operation(module, "beads.ready").handler(
      { limit: 2 },
      context(cwd),
    )) as {
      issues: Array<Record<string, unknown>>;
      total: number;
      truncated: boolean;
    };
    expect(result.total).toBe(30);
    expect(result.truncated).toBe(true);
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0]).toMatchObject({
      id: "af-1",
      status: "open",
      priority: 2,
      issue_type: "task",
      dependencies: ["af-0", "af-x"],
    });
    expect(String(result.issues[0]?.title).length).toBeLessThanOrEqual(23);
    expect(String(result.issues[0]?.description).length).toBeLessThanOrEqual(
      23,
    );
    expect(result.issues[0]).not.toHaveProperty("stdout");
    expect(fake.calls.map((call) => call.argv)).toContainEqual([
      "ready",
      "--json",
    ]);
  });

  test("show and cwd/argv rejection are explicit", async () => {
    const cwd = repo();
    const fake = fixture(cwd);
    const module = createBeadsModule({ cwd, exec: fake.exec });

    const shown = (await operation(module, "beads.show").handler(
      { id: "af-1" },
      context(cwd),
    )) as Record<string, unknown>;
    expect(shown.id).toBe("af-1");
    expect(shown).not.toHaveProperty("stdout");

    await expect(
      operation(module, "beads.show").handler(
        { id: "af-1", cwd: "/tmp" },
        context(cwd),
      ),
    ).rejects.toThrow(/cwd and argv are never accepted/);
    await expect(
      operation(module, "beads.show").handler(
        { id: "two words" },
        context(cwd),
      ),
    ).rejects.toThrow(/without whitespace/);
    expect(
      module.operations.some((entry) => entry.name === "beads.claim"),
    ).toBe(false);
  });

  test("write is opt-in and validates status, reason and evidence", async () => {
    const cwd = repo();
    const fake = fixture(cwd);
    const module = createBeadsModule({
      cwd,
      write: true,
      exec: fake.exec,
      maxText: 50,
    });
    expect(module.operations.map((entry) => entry.name)).toEqual([
      "beads.ready",
      "beads.show",
      "beads.claim",
      "beads.status",
      "beads.close",
      "beads.unblock",
    ]);
    expect(module.instructions).toContain("Write operations");

    await operation(module, "beads.claim").handler(
      { id: "af-1" },
      context(cwd),
    );
    expect(fake.calls.map((call) => call.argv)).toContainEqual([
      "update",
      "af-1",
      "--claim",
      "--json",
    ]);

    await operation(module, "beads.status").handler(
      { id: "af-1", status: "in_progress" },
      context(cwd),
    );
    await expect(
      operation(module, "beads.status").handler(
        { id: "af-1", status: "closed" },
        context(cwd),
      ),
    ).rejects.toThrow(/use beads.close/);

    await operation(module, "beads.close").handler(
      { id: "af-1", reason: "verified", evidence: "bun test" },
      context(cwd),
    );
    expect(fake.calls.map((call) => call.argv)).toContainEqual([
      "close",
      "af-1",
      "--reason",
      "verified [evidence: bun test]",
      "--json",
    ]);
    await expect(
      operation(module, "beads.close").handler({ id: "af-1" }, context(cwd)),
    ).rejects.toThrow(/reason is required/);
    await expect(
      operation(module, "beads.unblock").handler(
        { issueId: "af-1", dependencyId: "af-0" },
        context(cwd),
      ),
    ).rejects.toThrow(/reason is required/);
  });

  test("never forwards raw command stdout or stderr", async () => {
    const cwd = repo();
    const fake = fixture(cwd, { fail: true });
    const module = createBeadsModule({ cwd, exec: fake.exec });
    let message = "";
    try {
      await operation(module, "beads.ready").handler({}, context(cwd));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("beads.ready failed");
    expect(message).not.toContain("SECRET RAW COMMAND OUTPUT");
    expect(message).not.toContain("RAW STDOUT MUST NOT LEAK");
  });
});
