#!/usr/bin/env bun
/**
 * Deterministic fake CLI used by the offline harness.
 *
 * It is intentionally not the product CLI. It implements the small JSON
 * surface the fixtures need so the harness can run before apps/cli and
 * apps/core land. Set AGENTFLOW_TEST_STATE_DIR to a temporary directory.
 */
import path from "node:path";
import {
  FakeRuntime,
  FakeRuntimeError,
  createFacade,
} from "../support/fake-runtime";

type JsonRecord = Record<string, unknown>;

const [, , command, ...rest] = process.argv;
const stateDir =
  Bun.env.AGENTFLOW_TEST_STATE_DIR ?? Bun.env.AGENTFLOW_STATE_DIR;

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

class FakeCliFailure extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FakeCliFailure";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new FakeCliFailure(code, message);
}

function requiredArg(value: string | undefined, name: string): string {
  if (!value) {
    fail("USAGE", `missing ${name}`);
  }
  return value;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function positional(args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value.startsWith("--")) {
      index += 1;
      continue;
    }
    result.push(value);
  }
  return result;
}

async function main(): Promise<void> {
  if (!stateDir) {
    fail(
      "STATE_REQUIRED",
      "set AGENTFLOW_TEST_STATE_DIR (or AGENTFLOW_STATE_DIR) to a temporary directory",
    );
  }
  const runtime = new FakeRuntime(stateDir);

  switch (command) {
    case "run": {
      const fixture = requiredArg(positional(rest)[0], "fixture path");
      const absolute = path.resolve(process.cwd(), fixture);
      const module = await import(Bun.pathToFileURL(absolute).href);
      if (typeof module.default !== "function") {
        fail(
          "FIXTURE_EXPORT",
          `${absolute} must export a default async function`,
        );
      }
      const result = await module.default(createFacade(runtime));
      print({ ok: true, command: "run", result });
      return;
    }
    case "status": {
      const runId = requiredArg(positional(rest)[0], "run id");
      const run = await runtime.status(runId);
      print({ ok: true, command: "status", run });
      return;
    }
    case "runs": {
      const runs = await runtime.listRuns();
      print({ ok: true, command: "runs", runs });
      return;
    }
    case "attach": {
      const runId = requiredArg(positional(rest)[0], "run id");
      const after = Number(option(rest, "--after") ?? 0);
      const attached = await runtime.attach(runId, { after });
      print({ ok: true, command: "attach", ...attached });
      return;
    }
    case "append": {
      const runId = requiredArg(positional(rest)[0], "run id");
      const raw = option(rest, "--waves") ?? positional(rest)[1];
      if (!raw) {
        fail("USAGE", "append requires --waves '<json array>'");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        fail(
          "INVALID_JSON",
          error instanceof Error ? error.message : String(error),
        );
      }
      const waves = Array.isArray(parsed)
        ? parsed
        : (parsed as JsonRecord)?.waves;
      if (!Array.isArray(waves)) {
        fail(
          "INVALID_APPEND",
          "append --waves must be a JSON array or { waves: [...] }",
        );
      }
      const run = await runtime.append(runId, { waves });
      print({ ok: true, command: "append", run });
      return;
    }
    case "seal": {
      const runId = requiredArg(positional(rest)[0], "run id");
      const run = await runtime.seal(runId);
      print({ ok: true, command: "seal", run });
      return;
    }
    case "send": {
      const args = positional(rest);
      const runId = requiredArg(args[0], "run id");
      const agentId = requiredArg(args[1], "agent id");
      const prompt = requiredArg(args[2], "prompt");
      const result = await runtime.send(runId, agentId, {
        prompt,
        delivery: option(rest, "--delivery") ?? "queue",
      });
      print({ ok: true, command: "send", ...result });
      return;
    }
    case "output": {
      const args = positional(rest);
      const runId = requiredArg(args[0], "run id");
      const artifactId = requiredArg(args[1], "artifact id");
      const value = await runtime.output(runId, artifactId);
      const text = typeof value === "string" ? value : JSON.stringify(value);
      process.stdout.write(`${text}\n`);
      return;
    }
    default:
      fail(
        "UNKNOWN_COMMAND",
        `unknown command ${command ?? "(none)"}; expected run|status|runs|attach|append|seal|send|output`,
      );
  }
}

main().catch((error) => {
  const code =
    error instanceof FakeCliFailure
      ? error.code
      : error instanceof FakeRuntimeError
        ? error.code
        : "FAKE_CLI_ERROR";
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `${JSON.stringify({ ok: false, error: { code, message } })}\n`,
  );
  process.exitCode = 1;
});
