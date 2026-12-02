import { describe, expect, test } from "bun:test";
import { allOptions, option, parseArgv, parseIntegerOption } from "../src/args";
import { UsageError } from "../src/errors";

describe("argument parser", () => {
  test("accepts global options before or after the command and repeated values", () => {
    const parsed = parseArgv([
      "--config",
      "a.json",
      "watch",
      "run-1",
      "--profile=local",
      "--after",
      "4",
      "--agent",
      "worker",
      "--json",
    ]);
    expect(parsed.command).toBe("watch");
    expect(parsed.positionals).toEqual(["run-1"]);
    expect(option(parsed, "config")).toBe("a.json");
    expect(option(parsed, "profile")).toBe("local");
    expect(option(parsed, "after")).toBe("4");
    expect(parsed.flags.has("json")).toBe(true);

    const repeated = parseArgv(["append", "run", "--json", "a", "--json", "b"]);
    expect(allOptions(repeated, "json")).toEqual(["a", "b"]);
  });

  test("supports short aliases and the -- terminator", () => {
    const parsed = parseArgv([
      "-c=cfg.json",
      "-q",
      "run",
      "--",
      "--not-an-option",
    ]);
    expect(parsed.command).toBe("run");
    expect(parsed.positionals).toEqual(["--not-an-option"]);
    expect(option(parsed, "config")).toBe("cfg.json");
    expect(parsed.flags.has("quiet")).toBe(true);
  });

  test("rejects missing values and unknown options for a command", () => {
    expect(() => parseArgv(["status", "--config"])).toThrow(UsageError);
    expect(() => parseArgv(["status", "-x"])).toThrow(UsageError);

    expect(() => parseArgv(["status", "run-1", "--bogus", "value"])).toThrow(
      UsageError,
    );
  });

  test("does not consume another flag as a missing option value", () => {
    expect(() =>
      parseArgv(["send", "run-1", "agent-1", "--message", "--stdin"]),
    ).toThrow("option --message requires a value");
    const literal = parseArgv([
      "send",
      "run-1",
      "agent-1",
      "--message=--stdin",
    ]);
    expect(option(literal, "message")).toBe("--stdin");
    expect(literal.flags.has("stdin")).toBe(false);
  });

  test("normalizes long option underscores but keeps the terminator literal", () => {
    const parsed = parseArgv(["runs", "--state_dir", "/tmp/state"]);
    expect(option(parsed, "state-dir")).toBe("/tmp/state");

    const literal = parseArgv(["runs", "--", "--state_dir"]);
    expect(literal.positionals).toEqual(["--state_dir"]);
    expect(option(literal, "state-dir")).toBeUndefined();

    const shortLiteral = parseArgv(["runs", "--", "-c=cfg.json"]);
    expect(shortLiteral.positionals).toEqual(["-c=cfg.json"]);
    expect(option(shortLiteral, "config")).toBeUndefined();
  });

  test("keeps --json as a flag except where append requires a payload", () => {
    expect(parseArgv(["runs", "--json"]).flags.has("json")).toBe(true);
    expect(
      option(parseArgv(["append", "run-1", "--json", '{"waves":[]}']), "json"),
    ).toBe('{"waves":[]}');
    expect(() => parseArgv(["append", "run-1", "--json"])).toThrow(UsageError);
  });

  test("parses bounded integers deterministically", () => {
    expect(parseIntegerOption("0", "--after", { min: 0 })).toBe(0);
    expect(parseIntegerOption("12", "--limit", { min: 1 })).toBe(12);
    expect(parseIntegerOption(undefined, "--limit")).toBeUndefined();
    expect(() => parseIntegerOption("-1", "--after")).toThrow(UsageError);
    expect(() => parseIntegerOption("1.5", "--after")).toThrow(UsageError);
    expect(() => parseIntegerOption("2", "--limit", { min: 3 })).toThrow(
      UsageError,
    );
  });
});
