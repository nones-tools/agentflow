import { UsageError } from "./errors";
import { parseArgv } from "./program";

export { parseArgv };

/**
 * Commander owns command routing and option syntax. `ParsedArgs` remains the
 * stable internal shape consumed by the command implementations and the board
 * command integration.
 */
export interface ParsedArgs {
  command?: string;
  positionals: string[];
  options: Map<string, string[]>;
  flags: Set<string>;
  raw: string[];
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
