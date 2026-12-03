import { describe, expect, test } from "bun:test";
import {
  activateOrca,
  createOrcaModule,
  orcaActivation,
  orcaModule,
  probeOrca,
} from "../src/harnesses/orca";
import type { CommandResult, CommandRunner } from "../src/harnesses/command";

const context = {
  projectDir: "/work/agent's project",
  url: "http://127.0.0.1:4321",
};

function readyStatus(): string {
  return JSON.stringify({
    ok: true,
    result: {
      target: { kind: "local" },
      app: { running: true, pid: 123 },
      runtime: {
        state: "ready",
        reachable: true,
        appVersion: "1.4.287",
      },
    },
  });
}

function runner(
  result: CommandResult,
  calls: { command: string; args: readonly string[] }[] = [],
): CommandRunner {
  return async (command, args) => {
    calls.push({ command, args });
    return result;
  };
}

describe("Orca harness module", () => {
  test("declares the optional module descriptor", () => {
    expect(orcaModule.id).toBe("orca");
    expect(orcaModule.title).toBe("Orca workspace");
    expect(orcaModule.section).toMatchObject({
      id: "orca",
      kind: "module",
      module: "orca",
    });
  });

  test("builds the documented embedded browser activation", () => {
    const activation = orcaActivation(context);
    expect(activation.args).toEqual([
      "tab",
      "create",
      "--url",
      "http://127.0.0.1:4321",
      "--worktree",
      "path:/work/agent's project",
      "--focus",
      "--json",
    ]);
    expect(activation.command).toBe(
      "'orca' 'tab' 'create' '--url' 'http://127.0.0.1:4321' '--worktree' 'path:/work/agent'\\''s project' '--focus' '--json'",
    );
  });

  test("reports a ready Orca runtime with bounded host facts", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const host = await probeOrca({
      runner: runner(
        { ok: true, code: 0, stdout: readyStatus(), stderr: "" },
        calls,
      ),
    });
    expect(calls).toEqual([{ command: "orca", args: ["status", "--json"] }]);
    expect(host).toEqual({
      available: true,
      version: "1.4.287",
      runtime: "ready",
      target: "local",
    });
  });

  test("loads an available projection without opening a tab", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const module = createOrcaModule({
      runner: runner(
        { ok: true, code: 0, stdout: readyStatus(), stderr: "" },
        calls,
      ),
    });
    const value = (await module.load(context)) as Record<string, unknown>;
    expect(value.state).toBe("available");
    expect(value.integration).toBe("orca");
    expect(value.activation).toMatchObject({
      kind: "orca-browser-tab",
      url: context.url,
      worktree: `path:${context.projectDir}`,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["status", "--json"]);
  });

  test("returns an explicit unavailable state when Orca is not ready", async () => {
    const value = (await createOrcaModule({
      runner: runner({
        ok: true,
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { app: { running: false }, runtime: { state: "stopped" } },
        }),
        stderr: "",
      }),
    }).load(context)) as Record<string, unknown>;
    expect(value.state).toBe("unavailable");
    expect(value.reason).toContain("not ready");
  });

  test("does not expose command stderr details beyond a bounded reason", async () => {
    const value = (await createOrcaModule({
      runner: runner({
        ok: false,
        code: 1,
        stdout: "",
        stderr: "boom api_key=secret-value",
      }),
    }).load(context)) as Record<string, unknown>;
    expect(value.state).toBe("unavailable");
    expect(String(value.reason)).not.toContain("secret-value");
    expect(String(value.reason).length).toBeLessThan(700);
  });

  test("activates with fixed argv and never uses a shell", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const result = await activateOrca(context, {
      runner: runner({ ok: true, code: 0, stdout: "{}", stderr: "" }, calls),
    });
    expect(result.state).toBe("opened");
    expect(calls).toEqual([
      {
        command: "orca",
        args: [
          "tab",
          "create",
          "--url",
          context.url,
          "--worktree",
          `path:${context.projectDir}`,
          "--focus",
          "--json",
        ],
      },
    ]);
  });
});
