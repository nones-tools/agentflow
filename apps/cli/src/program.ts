import { Command, CommanderError, Option } from "commander";
import type { ParsedArgs } from "./args";
import { UsageError } from "./errors";

/**
 * Commander is the single source of truth for option syntax and command
 * routing. The option definitions below describe the public CLI surface; the
 * helpers convert Commander's parse result back into the small
 * `ParsedArgs` shape the command implementations consume.
 */

export interface CliOptionDefinition {
  readonly name: string;
  readonly short?: string;
  readonly value?: boolean;
}

export const GLOBAL_OPTION_DEFINITIONS: readonly CliOptionDefinition[] = [
  { name: "config", short: "c", value: true },
  { name: "profile", short: "p", value: true },
  { name: "socket", short: "s", value: true },
  { name: "state-dir", value: true },
  { name: "json", short: "j" },
  { name: "compact" },
  { name: "quiet", short: "q" },
  { name: "help", short: "h" },
  { name: "version", short: "V" },
];

export const COMMAND_OPTION_DEFINITIONS: Readonly<
  Record<string, readonly CliOptionDefinition[]>
> = {
  serve: [],
  run: [],
  runs: [{ name: "limit", value: true }],
  status: [],
  watch: [
    { name: "after", value: true },
    { name: "agent", value: true },
    { name: "timeout", value: true },
    { name: "interval", value: true },
    { name: "once" },
    { name: "follow", short: "f" },
  ],
  attach: [
    { name: "after", value: true },
    { name: "agent", value: true },
    { name: "timeout", value: true },
    { name: "interval", value: true },
    { name: "delivery", value: true },
    { name: "once" },
    { name: "follow", short: "f" },
    { name: "interactive" },
  ],
  append: [
    { name: "json", short: "j", value: true },
    { name: "file", value: true },
    { name: "plan", value: true },
    { name: "wait" },
  ],
  send: [
    { name: "message", short: "m", value: true },
    { name: "prompt", value: true },
    { name: "from-run", value: true },
    { name: "delivery", value: true },
    { name: "message-id", value: true },
    { name: "stdin" },
  ],
  seal: [],
  cancel: [],
  resume: [{ name: "message", short: "m", value: true }],
  providers: [],
  doctor: [{ name: "no-provider" }, { name: "require-server" }],
  limits: [{ name: "group", value: true }],
  board: [
    { name: "cwd", value: true },
    { name: "limit", value: true },
    { name: "run", value: true },
    { name: "agent", value: true },
    { name: "state", value: true },
    { name: "dependency", value: true },
    { name: "reason", value: true },
    { name: "evidence", value: true },
  ],
  output: [
    { name: "to", value: true },
    { name: "out", value: true },
  ],
};

const SHORT_ALIASES = new Map<string, string>();
for (const definition of [
  ...GLOBAL_OPTION_DEFINITIONS,
  ...Object.values(COMMAND_OPTION_DEFINITIONS).flat(),
]) {
  if (definition.short !== undefined) {
    SHORT_ALIASES.set(definition.short, definition.name);
  }
}

const accumulate = (value: string, previous?: string[]): string[] => [
  ...(previous ?? []),
  value,
];

/**
 * Preserve the CLI's historical equals-sign spelling for short options.
 * Commander treats the equals sign as part of the attached short-option
 * value, while the existing scripts contract strips it.
 */
export function normalizeArgv(argv: readonly string[]): string[] {
  const normalized: string[] = [];
  let afterTerminator = false;
  for (const token of argv) {
    if (afterTerminator) {
      normalized.push(token);
      continue;
    }
    if (token === "--") {
      afterTerminator = true;
      normalized.push(token);
      continue;
    }
    if (token.startsWith("--") && token.length > 2) {
      const equals = token.indexOf("=");
      const name = token.slice(2, equals === -1 ? undefined : equals);
      if (name.includes("_")) {
        normalized.push(
          `--${name.replaceAll("_", "-")}${equals === -1 ? "" : token.slice(equals)}`,
        );
        continue;
      }
      normalized.push(token);
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      normalized.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    if (equals === -1) {
      normalized.push(token);
      continue;
    }
    const short = token.slice(1, equals);
    if (short.length !== 1) {
      normalized.push(token);
      continue;
    }
    const long = SHORT_ALIASES.get(short);
    if (long === undefined) {
      normalized.push(token);
      continue;
    }
    normalized.push(`--${long}=${token.slice(equals + 1)}`);
  }
  return normalized;
}

function addOptions(
  command: Command,
  definitions: readonly CliOptionDefinition[],
): void {
  for (const definition of definitions) {
    const flags = `${definition.short === undefined ? "" : `-${definition.short}, `}--${definition.name}`;
    if (definition.value === true) {
      // Let Commander leave a following flag unconsumed, then reject a missing value.
      // Attached values such as --message=--stdin are still literal text.
      const option = new Option(`${flags} [value]`).argParser(accumulate);
      command.addOption(option);
      command.on(`option:${option.name()}`, (value: string | null) => {
        if (value === null) {
          throw new UsageError(`option --${definition.name} requires a value`);
        }
      });
    } else {
      command.addOption(new Option(flags));
    }
  }
}

function optionsForCommand(name: string): readonly CliOptionDefinition[] {
  const specific = COMMAND_OPTION_DEFINITIONS[name] ?? [];
  const overrides = new Map(
    specific.map((definition) => [definition.name, definition]),
  );
  const globals = GLOBAL_OPTION_DEFINITIONS.map(
    (definition) => overrides.get(definition.name) ?? definition,
  );
  const extras = specific.filter(
    (entry) =>
      !GLOBAL_OPTION_DEFINITIONS.some(
        (candidate) => candidate.name === entry.name,
      ),
  );
  return globals.concat(extras);
}

function configure(command: Command): Command {
  command.exitOverride();
  command.helpOption(false);
  command.allowExcessArguments(true);
  command.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  return command;
}

/** Build the declarative Commander program shared by routing and parsing. */
export function buildProgram(): Command {
  const program = configure(new Command("agentflow"));
  program.enablePositionalOptions();
  addOptions(program, GLOBAL_OPTION_DEFINITIONS);

  for (const name of Object.keys(COMMAND_OPTION_DEFINITIONS)) {
    const command = configure(program.command(name));
    command.argument("[args...]");
    addOptions(command, optionsForCommand(name));
  }

  const help = configure(program.command("help"));
  help.argument("[args...]");
  addOptions(help, GLOBAL_OPTION_DEFINITIONS);

  return program;
}

function readOptions(command: Command, parsed: ParsedArgs): void {
  const owners = command.parent ? [command.parent, command] : [command];
  for (const owner of owners) {
    for (const option of owner.options) {
      const long = option.long?.replace(/^--/, "") ?? option.name();
      const value = owner.getOptionValue(option.attributeName());
      if (option.negate) {
        const source = owner.getOptionValueSource(option.attributeName());
        if (source === "cli" && value === false) parsed.flags.add(long);
        continue;
      }
      if (option.isBoolean()) {
        if (value === true) parsed.flags.add(long);
        continue;
      }
      if (value === undefined) continue;
      parsed.options.set(
        long,
        Array.isArray(value) ? value.map(String) : [String(value)],
      );
      parsed.flags.delete(long);
    }
  }
}

/** Convert a parsed Commander command into the CLI's internal args shape. */
export function parsedArgsFromCommand(
  command: Command,
  raw: readonly string[] = [],
): ParsedArgs {
  const parsed: ParsedArgs = {
    command: command.parent ? command.name() : undefined,
    positionals: [...command.args],
    options: new Map(),
    flags: new Set(),
    raw: [...raw],
  };
  readOptions(command, parsed);
  return parsed;
}

/**
 * Parse arguments through the same strict Commander program that routes the
 * CLI. Actions capture the selected command so the internal `ParsedArgs`
 * shape stays available to unit and board-command tests.
 */
export function parseArgv(argv: readonly string[]): ParsedArgs {
  const program = buildProgram();
  let captured: ParsedArgs | undefined;

  const capture = function (this: Command): void {
    const parsed = parsedArgsFromCommand(this, argv);
    if (!this.parent) {
      const [name, ...rest] = parsed.positionals;
      if (name !== undefined) {
        parsed.command = name;
        parsed.positionals = rest;
      }
    }
    captured = parsed;
  };

  program.action(capture);
  for (const command of program.commands) command.action(capture);

  try {
    program.parse(normalizeArgv(argv), { from: "user" });
  } catch (error) {
    throw asUsageError(error);
  }

  if (captured) return captured;
  const parsed = parsedArgsFromCommand(program, argv);
  const [name, ...rest] = parsed.positionals;
  parsed.command = name;
  parsed.positionals = rest;
  return parsed;
}

/** Convert Commander's parse exceptions into the CLI's usage errors. */
export function asUsageError(error: unknown): unknown {
  if (!(error instanceof CommanderError)) return error;
  const message = error.message.replace(/^error: /, "");
  if (error.code === "commander.optionMissingArgument") {
    const name = /--([\w-]+)/.exec(message)?.[1];
    return new UsageError(
      name === undefined ? message : `option --${name} requires a value`,
    );
  }
  if (error.code === "commander.unknownOption") {
    const firstLine = message.split("\n")[0] as string;
    const quoted = /'([^']+)'/.exec(firstLine)?.[1];
    if (quoted !== undefined && quoted.startsWith("--")) {
      return new UsageError(
        `unknown option ${quoted}`,
        "run with --help to see accepted options",
      );
    }
    return new UsageError(
      quoted === undefined ? firstLine : `unknown option ${quoted}`,
    );
  }
  return new UsageError(message);
}
