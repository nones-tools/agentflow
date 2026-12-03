import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import type { PlanHandler, PlanHandlerContext } from "@nones/agentflow-core";
import { createShellHandler } from "../src/index";

function context(
  overrides: Partial<PlanHandlerContext> = {},
): PlanHandlerContext {
  return {
    runId: "run-1",
    waveId: "wave-1",
    stepId: "step-1",
    kind: "script",
    handler: "test",
    handlerVersion: "1",
    cwd: "/",
    dependsOn: [],
    upstream: new Map(),
    ...overrides,
  };
}

async function run(handler: PlanHandler, input = context()) {
  return await handler.run(input);
}

function dataOf(result: Awaited<ReturnType<PlanHandler["run"]>>) {
  expect(result.data).toBeDefined();
  return result.data as Record<string, unknown>;
}

describe("createShellHandler", () => {
  test("runs a fixed argv vector and returns bounded result data", async () => {
    const handler = createShellHandler({
      name: "echo",
      argv: [
        process.execPath,
        "-e",
        'process.stdout.write("hello"); process.stderr.write("warn")',
      ],
    });

    expect(handler.name).toBe("echo");
    expect(handler.version).toBe("1");
    expect(handler.kind).toBe("script");

    const result = await run(handler);
    expect(result.status).toBe("succeeded");
    expect(dataOf(result)).toMatchObject({
      stdout: "hello",
      stderr: "warn",
      exitCode: 0,
      signal: null,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
    });
    expect(typeof dataOf(result).durationMs).toBe("number");
  });

  test("passes arguments literally without shell interpolation", async () => {
    const handler = createShellHandler({
      name: "literal.args",
      argv: [
        process.execPath,
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1)))",
        "a b",
        "$(echo hacked)",
        "semi;colon",
      ],
    });

    const result = await run(handler);
    expect(result.status).toBe("succeeded");
    expect(JSON.parse(String(dataOf(result).stdout))).toEqual([
      "a b",
      "$(echo hacked)",
      "semi;colon",
    ]);
  });

  test("inherits only the platform allowlist and explicit trusted env", async () => {
    const previous = Bun.env.SHELL_HANDLER_AMBIENT;
    Bun.env.SHELL_HANDLER_AMBIENT = "ambient-secret";
    try {
      const handler = createShellHandler({
        name: "env",
        argv: [
          process.execPath,
          "-e",
          'console.log(process.env.SHELL_HANDLER_AMBIENT ?? "missing"); console.log(process.env.SHELL_HANDLER_EXPLICIT ?? "missing"); console.log(process.env.PATH ? "path" : "no-path")',
        ],
        env: { SHELL_HANDLER_EXPLICIT: "explicit-value" },
      });

      const result = await run(handler);
      expect(result.status).toBe("succeeded");
      expect(String(dataOf(result).stdout).trim().split("\n")).toEqual([
        "missing",
        "explicit-value",
        "path",
      ]);
    } finally {
      if (previous === undefined) {
        delete Bun.env.SHELL_HANDLER_AMBIENT;
      } else {
        Bun.env.SHELL_HANDLER_AMBIENT = previous;
      }
    }
  });

  test("uses trusted cwd and ignores plan-provided cwd", async () => {
    const trusted = realpathSync(process.cwd());
    const handler = createShellHandler({
      name: "cwd",
      argv: [process.execPath, "-e", "console.log(process.cwd())"],
      cwd: trusted,
    });

    const result = await run(handler, context({ cwd: "/" }));
    expect(result.status).toBe("succeeded");
    expect(String(dataOf(result).stdout).trim()).toBe(trusted);
  });

  test("defaults to the daemon cwd instead of plan-provided cwd", async () => {
    const handler = createShellHandler({
      name: "default.cwd",
      argv: [process.execPath, "-e", "console.log(process.cwd())"],
    });

    const result = await run(handler, context({ cwd: "/" }));
    expect(result.status).toBe("succeeded");
    expect(String(dataOf(result).stdout).trim()).not.toBe("/");
  });

  test("reports a nonzero exit as a failed result with output", async () => {
    const handler = createShellHandler({
      name: "failure",
      argv: [process.execPath, "-e", 'console.error("boom"); process.exit(7)'],
    });

    const result = await run(handler);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/exited with code 7/);
    expect(dataOf(result)).toMatchObject({
      stdout: "",
      stderr: "boom\n",
      exitCode: 7,
      signal: null,
      timedOut: false,
    });
  });

  test("reports a signal termination as a failed result", async () => {
    const handler = createShellHandler({
      name: "signal",
      argv: [process.execPath, "-e", 'process.kill(process.pid, "SIGTERM")'],
    });

    const result = await run(handler);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/signal SIGTERM/);
    expect(dataOf(result)).toMatchObject({
      signal: "SIGTERM",
      timedOut: false,
    });
  });

  test("truncates oversized stdout and stderr and records evidence", async () => {
    const handler = createShellHandler({
      name: "truncate",
      argv: [
        process.execPath,
        "-e",
        'process.stdout.write("x".repeat(40000)); process.stderr.write("y".repeat(40000))',
      ],
    });

    const result = await run(handler);
    const data = dataOf(result);
    expect(result.status).toBe("succeeded");
    expect(data.stdoutTruncated).toBe(true);
    expect(data.stderrTruncated).toBe(true);
    expect(String(data.stdout).length).toBe(16 * 1024);
    expect(String(data.stderr).length).toBe(16 * 1024);
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(64 * 1024);
  });

  test("times out, terminates the child and keeps partial evidence", async () => {
    const handler = createShellHandler({
      name: "timeout",
      argv: [
        process.execPath,
        "-e",
        'console.log("started"); setTimeout(() => {}, 10000)',
      ],
      timeoutMs: 100,
    });

    const started = Date.now();
    const result = await run(handler);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/timed out after 100ms/);
    expect(dataOf(result)).toMatchObject({ timedOut: true });
    expect(typeof dataOf(result).stdout).toBe("string");
    expect(typeof dataOf(result).stderr).toBe("string");
  });

  test("closes inherited pipes when the direct child already exited", async () => {
    const handler = createShellHandler({
      name: "repro",
      argv: ["/bin/sh", "-c", "sleep 0.6 &"],
      timeoutMs: 100,
    });

    const started = Date.now();
    const result = await run(handler);
    const elapsed = Date.now() - started;

    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/timed out after 100ms/);
    expect(dataOf(result).timedOut).toBe(true);
    expect(elapsed).toBeLessThan(500);
  });

  test("cancels through the run signal and terminates the child", async () => {
    const controller = new AbortController();
    const handler = createShellHandler({
      name: "cancel",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 10000)"],
    });

    const promise = run(handler, context({ signal: controller.signal }));
    await Bun.sleep(100);
    controller.abort();

    await expect(promise).rejects.toThrow(/cancelled/);
  });

  test("rejects an already-aborted run signal before spawning", async () => {
    const controller = new AbortController();
    controller.abort();
    const handler = createShellHandler({
      name: "already.cancelled",
      argv: [process.execPath, "-e", "process.exit(1)"],
    });

    await expect(
      run(handler, context({ signal: controller.signal })),
    ).rejects.toThrow(/cancelled/);
  });

  test("feeds bounded upstream JSON to stdin when requested", async () => {
    const handler = createShellHandler({
      name: "stdin",
      argv: [
        process.execPath,
        "-e",
        "process.stdout.write(await Bun.stdin.text())",
      ],
      stdin: "upstream",
    });

    const upstream = new Map<string, unknown>([
      ["wave-1/source", { status: "succeeded", data: { version: "1.2.3" } }],
    ]);
    const result = await run(handler, context({ upstream }));
    expect(result.status).toBe("succeeded");
    expect(JSON.parse(String(dataOf(result).stdout))).toEqual({
      "wave-1/source": {
        status: "succeeded",
        data: { version: "1.2.3" },
      },
    });
  });

  test("keeps stdin closed by default", async () => {
    const handler = createShellHandler({
      name: "stdin.closed",
      argv: [
        process.execPath,
        "-e",
        "process.stdout.write(String(await Bun.stdin.text()))",
      ],
    });

    const result = await run(handler, context({ upstream: new Map() }));
    expect(result.status).toBe("succeeded");
    expect(dataOf(result).stdout).toBe("");
  });

  test("fails before spawning when upstream JSON exceeds the stdin bound", async () => {
    const handler = createShellHandler({
      name: "stdin.limit",
      argv: [process.execPath, "-e", 'console.log("should not run")'],
      stdin: "upstream",
    });

    const upstream = new Map<string, unknown>([
      ["wave-1/source", { data: "x".repeat(65 * 1024) }],
    ]);
    const result = await run(handler, context({ upstream }));
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/stdin limit/);
    expect(dataOf(result).exitCode).toBeNull();
  });

  test("reports a missing executable as a failed result", async () => {
    const handler = createShellHandler({
      name: "missing",
      argv: ["/definitely/not/a/real/command"],
    });

    const result = await run(handler);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/failed to start command/);
    expect(dataOf(result)).toMatchObject({
      stdout: "",
      stderr: "",
      exitCode: null,
      signal: null,
    });
  });

  test("rejects raw commands, unknown fields and invalid options", () => {
    expect(() =>
      createShellHandler({ name: "raw", argv: "echo hi" } as never),
    ).toThrow(/array of strings/);
    expect(() => createShellHandler({ name: "empty", argv: [] })).toThrow(
      /executable/,
    );
    expect(() =>
      createShellHandler({ name: "bad.arg", argv: ["echo", 1] } as never),
    ).toThrow(/must be a string/);
    expect(() =>
      createShellHandler({ name: "bad name", argv: ["echo"] }),
    ).toThrow(/registered handler name/);
    expect(() =>
      createShellHandler({ name: "bad.timeout", argv: ["echo"], timeoutMs: 0 }),
    ).toThrow(/positive safe integer/);
    expect(() =>
      createShellHandler({
        name: "bad.env",
        argv: ["echo"],
        env: { VALUE: 1 } as never,
      }),
    ).toThrow(/must be a string/);
    expect(() =>
      createShellHandler({
        name: "bad.stdin",
        argv: ["echo"],
        stdin: "yes" as never,
      }),
    ).toThrow(/ignore.*upstream/);
    expect(() =>
      createShellHandler({
        name: "unknown",
        argv: ["echo"],
        command: "echo hi",
      } as never),
    ).toThrow(/not a recognized field/);
  });
});
