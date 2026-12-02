import { describe, expect, test } from "bun:test";
import {
  assertKnownOptions,
  allOptions,
  option,
  parseArgv,
  parseIntegerOption,
} from "../src/args";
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

    const parsed = parseArgv(["status", "run-1", "--bogus", "value"]);
    expect(() => assertKnownOptions(parsed, {})).toThrow(UsageError);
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
