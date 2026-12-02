import { UsageError } from "./errors";

/**
 * A small intentional parser. It is deliberately strict about option syntax
 * but allows global options anywhere on the command line, so
 * `agentflow runs --config x` and `agentflow --config x runs` are equivalent.
 */

const ALIASES: Record<string, string> = {
  h: "help",
  V: "version",
  c: "config",
  p: "profile",
  s: "socket",
  m: "message",
  j: "json",
  q: "quiet",
  f: "follow",
};

const BOOLEAN_OPTIONS = new Set([
  "help",
  "version",
  "json",
  "quiet",
  "compact",
  "follow",
  "once",
  "interactive",
  "stdin",
  "wait",
  "require-server",
  "no-provider",
]);

export const GLOBAL_VALUE_OPTIONS = new Set([
  "config",
  "profile",
  "socket",
  "state-dir",
]);

export const GLOBAL_FLAGS = new Set([
  "help",
  "version",
  "json",
  "quiet",
  "compact",
]);

export interface ParsedArgs {
  command?: string;
  positionals: string[];
  options: Map<string, string[]>;
  flags: Set<string>;
  raw: string[];
}

export interface CommandOptionSpec {
  values?: readonly string[];
  flags?: readonly string[];
  repeatable?: readonly string[];
}

export function parseArgv(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: undefined,
    positionals: [],
    options: new Map(),
    flags: new Set(),
    raw: [...argv],
  };

  // `append --json <payload>` needs a value while every other command accepts
  // `--json` as a boolean compatibility flag. Detect the command first so the
  // parser can make that one context-sensitive decision.
  const commandHint = detectCommand(argv);
  const jsonTakesValue = commandHint === "append";
  const isBoolean = (name: string): boolean =>
    BOOLEAN_OPTIONS.has(name) && !(name === "json" && jsonTakesValue);

  let afterTerminator = false;
  let index = 0;

  const addOption = (name: string, value: string): void => {
    const current = parsed.options.get(name);
    if (current) current.push(value);
    else parsed.options.set(name, [value]);
  };

  const addPositional = (value: string): void => {
    if (parsed.command === undefined) parsed.command = value;
    else parsed.positionals.push(value);
  };

  while (index < argv.length) {
    const token = argv[index] as string;
    index += 1;

    if (afterTerminator) {
      addPositional(token);
      continue;
    }

    if (token === "--") {
      afterTerminator = true;
      continue;
    }

    if (token.startsWith("--") && token.length > 2) {
      const equals = token.indexOf("=");
      const name = normalizeName(
        token.slice(2, equals === -1 ? undefined : equals),
      );
      if (isBoolean(name)) {
        if (equals !== -1) {
          throw new UsageError(`option --${name} does not take a value`);
        }
        parsed.flags.add(name);
        continue;
      }
      let value: string;
      if (equals !== -1) {
        value = token.slice(equals + 1);
      } else {
        const next = argv[index];
        if (next === undefined || isOptionLike(next)) {
          throw new UsageError(`option --${name} requires a value`);
        }
        value = next;
        index += 1;
      }
      addOption(name, value);
      continue;
    }

    if (token.startsWith("-") && token !== "-") {
      const equals = token.indexOf("=");
      const short = equals === -1 ? token.slice(1) : token.slice(1, equals);
      if (short.length !== 1) {
        throw new UsageError(`unknown option ${token}`);
      }
      const name = ALIASES[short];
      if (!name) throw new UsageError(`unknown option -${short}`);
      if (isBoolean(name)) {
        if (equals !== -1) {
          throw new UsageError(`option -${short} does not take a value`);
        }
        parsed.flags.add(name);
        continue;
      }
      let value: string;
      if (equals !== -1) {
        value = token.slice(equals + 1);
      } else {
        const next = argv[index];
        if (next === undefined || isOptionLike(next)) {
          throw new UsageError(`option -${short} requires a value`);
        }
        value = next;
        index += 1;
      }
      addOption(name, value);
      continue;
    }

    addPositional(token);
  }

  return parsed;
}

function detectCommand(argv: readonly string[]): string | undefined {
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] as string;
    index += 1;
    if (token === "--") return argv[index];
    if (token.startsWith("--") && token.length > 2) {
      const equals = token.indexOf("=");
      if (equals !== -1) continue;
      const name = normalizeName(token.slice(2));
      if (BOOLEAN_OPTIONS.has(name)) continue;
      if (index < argv.length && !isOptionLike(argv[index] as string))
        index += 1;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      const equals = token.indexOf("=");
      const short = equals === -1 ? token.slice(1) : token.slice(1, equals);
      if (short.length !== 1) continue;
      const name = ALIASES[short];
      if (!name) continue;
      if (equals !== -1 || BOOLEAN_OPTIONS.has(name)) continue;
      if (index < argv.length && !isOptionLike(argv[index] as string))
        index += 1;
      continue;
    }
    return token;
  }
  return undefined;
}

function isOptionLike(token: string): boolean {
  return token.length > 1 && token.startsWith("-");
}

function normalizeName(name: string): string {
  return name.replaceAll("_", "-");
}

export function hasFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.has(name);
}

export function option(
  args: ParsedArgs,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const values = args.options.get(name);
    if (values && values.length > 0) return values[values.length - 1];
  }
  return undefined;
}

export function allOptions(args: ParsedArgs, name: string): string[] {
  return args.options.get(name) ?? [];
}

export function requireOption(
  args: ParsedArgs,
  names: string[],
  label: string,
): string {
  const value = option(args, ...names);
  if (value === undefined || value.length === 0) {
    throw new UsageError(
      `missing required ${label} (use ${names.map((n) => `--${n}`).join(" or ")})`,
    );
  }
  return value;
}

export function requirePositional(
  args: ParsedArgs,
  index: number,
  label: string,
): string {
  const value = args.positionals[index];
  if (value === undefined || value.length === 0) {
    throw new UsageError(`missing required ${label}`);
  }
  return value;
}

export function assertKnownOptions(
  args: ParsedArgs,
  spec: CommandOptionSpec,
): void {
  const values = new Set([...(spec.values ?? []), ...GLOBAL_VALUE_OPTIONS]);
  const flags = new Set([...(spec.flags ?? []), ...GLOBAL_FLAGS]);

  for (const name of args.options.keys()) {
    if (!values.has(name)) {
      throw new UsageError(
        `unknown option --${name}`,
        "run with --help to see accepted options",
      );
    }
  }
  for (const name of args.flags) {
    if (!flags.has(name)) {
      throw new UsageError(
        `unknown option --${name}`,
        "run with --help to see accepted options",
      );
    }
  }
}

export function parseIntegerOption(
  value: string | undefined,
  label: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  if (value === undefined) return undefined;
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new UsageError(`${label} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new UsageError(`${label} must be between ${min} and ${max}`);
  }
  return parsed;
}
