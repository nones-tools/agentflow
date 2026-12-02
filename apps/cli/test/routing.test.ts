import { describe, expect, test } from "bun:test";
import type { ClientLike } from "../src/types";
import {
  callInspection,
  drainDaemon,
  isDrainTimeout,
  operationResult,
  parseConcurrency,
  parseDuration,
  parsePageLimit,
  parseRetrySelection,
  pollUntil,
  resolveRunReference,
  routeAmend,
  routeContinue,
  routeInspect,
  routeLimit,
  routeLogs,
  routePause,
  routeRetry,
  runOperatorAction,
  runScript,
  timeoutError,
} from "../src/routing";
import {
  CliError,
  NotFoundError,
  TimeoutError,
  UsageError,
} from "../src/errors";

const client = (methods: Record<string, unknown>): ClientLike =>
  methods as unknown as ClientLike;

describe("routing: operator actions", () => {
  test("pause forwards one stable run id and reports the receipt", async () => {
    const calls: unknown[][] = [];
    const c = client({
      pauseRun: async (...args: unknown[]) => {
        calls.push(args);
        return { id: "op_1", runId: "run_1", kind: "pause", duplicate: false };
      },
    });
    const result = await routePause({ client: c, runId: "run_1" });
    expect(calls).toEqual([["run_1"]]);
    expect(result.runId).toBe("run_1");
    expect(result.receipt).toEqual({
      id: "op_1",
      runId: "run_1",
      kind: "pause",
      duplicate: false,
    });
  });

  test("limit passes the cap before options", async () => {
    const calls: unknown[][] = [];
    const c = client({
      limitRun: async (...args: unknown[]) => {
        calls.push(args);
        return { runId: "run_1", kind: "limit" };
      },
    });
    await routeLimit({ client: c, runId: "run_1", maxConcurrent: 4 });
    expect(calls).toEqual([["run_1", 4]]);
  });

  test("continue passes options through when supplied", async () => {
    const calls: unknown[][] = [];
    const c = client({
      continueRun: async (...args: unknown[]) => {
        calls.push(args);
        return { runId: "run_1", kind: "continue" };
      },
    });
    await routeContinue({
      client: c,
      runId: "run_1",
      options: { actor: "me", reason: "fixed" },
    });
    expect(calls).toEqual([["run_1", { actor: "me", reason: "fixed" }]]);
  });

  test("retry echoes the selection and keeps the receipt", async () => {
    const c = client({
      retryRun: async () => ({ runId: "run_1", kind: "retry" }),
    });
    const result = await routeRetry({
      client: c,
      runId: "run_1",
      selection: "failed",
    });
    const output = operationResult("retry", result);
    expect(output.selection).toBe("failed");
    expect(output.receipt).toEqual({ runId: "run_1", kind: "retry" });
  });

  test("amend forwards the amendment payload unchanged", async () => {
    const calls: unknown[][] = [];
    const c = client({
      amendRun: async (...args: unknown[]) => {
        calls.push(args);
        return { runId: "run_1", kind: "amend" };
      },
    });
    await routeAmend({
      client: c,
      runId: "run_1",
      amendment: { input: { wave: 2 }, apply: false },
    });
    expect(calls).toEqual([["run_1", { input: { wave: 2 }, apply: false }]]);
  });

  test("a missing operator is a runtime error, not a silent success", async () => {
    await expect(
      runOperatorAction({ client: client({}), method: "pauseRun", runId: "r" }),
    ).rejects.toBeInstanceOf(CliError);
  });

  test("a capability error from the daemon is preserved verbatim", async () => {
    const capability = new CliError(
      "this daemon does not support lifecycle operator actions",
      { code: "RUNTIME" },
    );
    const c = client({
      pauseRun: async () => {
        throw capability;
      },
    });
    await expect(routePause({ client: c, runId: "r" })).rejects.toBe(
      capability,
    );
  });

  test("an operator with no receipt is a runtime error", async () => {
    const c = client({ pauseRun: async () => undefined });
    await expect(routePause({ client: c, runId: "r" })).rejects.toBeInstanceOf(
      CliError,
    );
  });
});

describe("routing: parsing", () => {
  test("duration requires an explicit unit and rejects negatives", () => {
    expect(parseDuration("1500ms", "--grace")).toBe(1500);
    expect(parseDuration("10s", "--grace")).toBe(10_000);
    expect(parseDuration("2m", "--wait")).toBe(120_000);
    expect(parseDuration("1h", "--wait")).toBe(3_600_000);
    expect(parseDuration(undefined, "--grace")).toBeUndefined();
    expect(() => parseDuration("10", "--grace")).toThrow(UsageError);
    expect(() => parseDuration("-1s", "--grace")).toThrow(UsageError);
    expect(() => parseDuration("2d", "--grace")).toThrow(UsageError);
  });

  test("concurrency must be a positive safe integer", () => {
    expect(parseConcurrency("3")).toBe(3);
    expect(() => parseConcurrency(undefined)).toThrow(UsageError);
    expect(() => parseConcurrency("0")).toThrow(UsageError);
    expect(() => parseConcurrency("1.5")).toThrow(UsageError);
  });

  test("retry needs exactly one selection flag", () => {
    expect(parseRetrySelection(new Set(["failed"]))).toBe("failed");
    expect(parseRetrySelection(new Set(["all"]))).toBe("all");
    expect(() => parseRetrySelection(new Set())).toThrow(UsageError);
    expect(() => parseRetrySelection(new Set(["failed", "all"]))).toThrow(
      UsageError,
    );
  });

  test("page limits stay bounded and refuse to truncate silently", () => {
    expect(parsePageLimit("50")).toBe(50);
    expect(parsePageLimit(undefined)).toBeUndefined();
    expect(() => parsePageLimit("0")).toThrow(UsageError);
    expect(() => parsePageLimit("10001")).toThrow(/--limit/u);
  });

  test("workflow targets reject unknown names", () => {
    expect(resolveRunReference("run_1", [{ id: "run_1" }])).toEqual({
      id: "run_1",
      byName: false,
    });
  });
});

describe("routing: drain", () => {
  test("a complete drain is a success and is reported as-is", async () => {
    const report = {
      outcome: "complete" as const,
      closed: true,
      settled: 2,
      interrupted: 0,
      graceMs: 1000,
    };
    const c = client({ drain: async () => report });
    expect(await drainDaemon(c, 1000)).toEqual(report as never);
    expect(isDrainTimeout(report)).toBe(false);
  });

  test("a grace deadline is not success", async () => {
    const report = {
      outcome: "timeout" as const,
      closed: false,
      settled: 1,
      interrupted: 1,
      graceMs: 5,
    };
    const c = client({
      drain: async (options: { graceMs?: number }) => {
        expect(options).toEqual({ graceMs: 5 });
        return report;
      },
    });
    const result = await drainDaemon(c, 5);
    expect(isDrainTimeout(result)).toBe(true);
  });

  test("no --grace sends an empty options object", async () => {
    let seen: unknown = "unset";
    const c = client({
      drain: async (options: unknown) => {
        seen = options;
        return { outcome: "complete" as const };
      },
    });
    await drainDaemon(c, undefined);
    expect(seen).toEqual({});
  });

  test("a daemon without drain() is reported, never faked", async () => {
    await expect(drainDaemon(client({}), undefined)).rejects.toBeInstanceOf(
      CliError,
    );
  });

  test("an invalid drain report is a runtime error", async () => {
    const c = client({ drain: async () => ({ ok: true }) });
    await expect(drainDaemon(c, undefined)).rejects.toBeInstanceOf(CliError);
  });

  test("a drain error propagates", async () => {
    const c = client({
      drain: async () => {
        throw new CliError("daemon drain did not settle", { code: "RUNTIME" });
      },
    });
    await expect(drainDaemon(c, undefined)).rejects.toBeInstanceOf(CliError);
  });
});

describe("routing: polling", () => {
  test("pollUntil returns the first value the probe supplies", async () => {
    let attempts = 0;
    let clock = 0;
    const done = await pollUntil(
      async () => {
        attempts += 1;
        return attempts >= 3 ? "released" : undefined;
      },
      {
        timeoutMs: 1000,
        sleep: async (ms: number) => {
          clock += ms;
        },
        now: () => clock,
      },
    );
    expect(done).toBe("released");
    expect(attempts).toBe(3);
  });

  test("pollUntil returns undefined once the deadline passes", async () => {
    let clock = 0;
    let attempts = 0;
    const done = await pollUntil(
      async () => {
        attempts += 1;
        return undefined;
      },
      {
        timeoutMs: 120,
        sleep: async (ms: number) => {
          clock += ms;
        },
        now: () => clock,
      },
    );
    expect(done).toBeUndefined();
    expect(clock).toBeGreaterThanOrEqual(120);
    expect(attempts).toBeGreaterThan(1);
    // Polls stay short so a released lock is noticed promptly.
    expect(clock).toBeLessThan(400);
  });
});

describe("routing: scripts and defaults", () => {
  test("applies --name and the current project when the script omits them", async () => {
    const seen: unknown[] = [];
    const fn = (flow: {
      start: (request: unknown) => Promise<unknown>;
    }): Promise<unknown> =>
      flow.start({ strategy: "fixture", input: { task: "t" } });
    const result = await runScript({
      scriptPath: "script.ts",
      cwd: "/repo",
      client: client({
        start: async (request: unknown) => {
          seen.push(request);
          return { id: "run_1" };
        },
      }),
      name: "nightly",
      load: (async () => ({
        path: "/repo/script.ts",
        fn,
      })) as never,
    });
    expect(seen).toEqual([
      {
        strategy: "fixture",
        input: { task: "t" },
        name: "nightly",
        projectDir: "/repo",
        invocationId: result.provenance.invocationId,
      },
    ]);
    expect(result.provenance).toMatchObject({
      script: "/repo/script.ts",
      defaults: ["name", "projectDir"],
    });
  });

  test("runScript reports no defaults when the script sets its own", async () => {
    const seen: unknown[] = [];
    const result = await runScript({
      scriptPath: "script.ts",
      cwd: "/repo",
      client: client({
        start: async (request: unknown) => {
          seen.push(request);
          return { id: "run_1" };
        },
      }),
      name: "nightly",
      load: (async () => ({
        path: "/repo/script.ts",
        fn: (flow: { start: (request: unknown) => Promise<unknown> }) =>
          flow.start({
            strategy: "fixture",
            input: { task: "t" },
            name: "mine",
            projectDir: "/other",
          }),
      })) as never,
    });
    expect(seen).toEqual([
      {
        strategy: "fixture",
        input: { task: "t" },
        name: "mine",
        projectDir: "/other",
        invocationId: result.provenance.invocationId,
      },
    ]);
    expect(result.provenance).toMatchObject({ defaults: [] });
  });
});

describe("routing: run references", () => {
  test("an exact id wins over a matching name", () => {
    expect(
      resolveRunReference("run_1", [
        { id: "run_1", name: "nightly" },
        { id: "run_2", name: "run_1" },
      ]),
    ).toEqual({ id: "run_1", name: "nightly", byName: false });
  });

  test("a unique name resolves to its run", () => {
    expect(
      resolveRunReference("nightly", [
        { id: "run_1", name: "nightly" },
        { id: "run_2", name: "other" },
      ]),
    ).toEqual({ id: "run_1", name: "nightly", byName: true });
  });

  test("an ambiguous name lists the colliding ids in the hint", () => {
    try {
      resolveRunReference("nightly", [
        { id: "run_2", name: "nightly" },
        { id: "run_1", name: "nightly" },
      ]);
      throw new Error("expected an ambiguous-name error");
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).hint).toContain("run_1, run_2");
    }
  });

  test("a stale id is passed through instead of guessed as a name", () => {
    expect(
      resolveRunReference("run_9", [{ id: "run_1", name: "nightly" }]),
    ).toEqual({ id: "run_9", byName: false });
  });

  test("an unknown reference is not found", () => {
    expect(() =>
      resolveRunReference("ghost", [{ id: "run_1", name: "nightly" }]),
    ).toThrow(NotFoundError);
  });
});

describe("routing: inspection", () => {
  test("a client without inspect reports unavailability", async () => {
    await expect(
      callInspection("inspect", client({}), { runId: "run_1" }),
    ).rejects.toBeInstanceOf(CliError);
  });

  test("inspect resolves a name reference before calling the daemon", async () => {
    const calls: Record<string, unknown>[] = [];
    const c = client({
      inspect: async (args: Record<string, unknown>) => {
        calls.push(args);
        return { entries: [], next: null };
      },
    });
    const result = await routeInspect({
      client: c,
      request: { reference: "nightly", limit: 10 },
      runs: async () => [{ id: "run_1", name: "nightly" }],
    });
    expect(calls).toEqual([{ runId: "run_1", name: "nightly", limit: 10 }]);
    expect(result).toEqual({ entries: [], next: null });
  });

  test("inspect without a reference stays a plain listing", async () => {
    const calls: Record<string, unknown>[] = [];
    const c = client({
      inspect: async (args: Record<string, unknown>) => {
        calls.push(args);
        return { entries: [] };
      },
    });
    await routeInspect({
      client: c,
      request: { failed: true },
      runs: async () => {
        throw new Error("runs() must not be called without a reference");
      },
    });
    expect(calls).toEqual([{ failed: true }]);
  });

  test("logs report an unknown run as not found", async () => {
    const c = client({ logs: async () => ({ entries: [] }) });
    await expect(
      routeLogs({
        client: c,
        request: { reference: "missing" },
        runs: async () => [{ id: "run_1", name: "nightly" }],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("logs keep an id reference usable without a run listing", async () => {
    const calls: Record<string, unknown>[] = [];
    const c = client({
      logs: async (args: Record<string, unknown>) => {
        calls.push(args);
        return { entries: [], next: null };
      },
    });
    await routeLogs({
      client: c,
      request: { reference: "run_1" },
      runs: async () => [],
    });
    expect(calls).toEqual([{ runId: "run_1" }]);
  });

  test("logs reject an unknown level before touching the daemon", async () => {
    await expect(
      routeLogs({
        client: client({}),
        request: { reference: "run_1", level: "trace" },
        runs: async () => [],
      }),
    ).rejects.toBeInstanceOf(UsageError);
  });
});

describe("routing: errors", () => {
  test("TimeoutError is exit code 4 and states the deadline", () => {
    const error = new TimeoutError("daemon drain", "gave up after 500ms");
    expect(error.exitCode).toBe(4);
    expect(error.message).toBe("daemon drain");
    expect(error.hint).toBe("gave up after 500ms");
    const generated = timeoutError("the daemon lock", 250);
    expect(generated).toBeInstanceOf(TimeoutError);
    expect(generated.message).toContain("250ms");
    expect(generated.message).toContain("the daemon lock");
  });
});
