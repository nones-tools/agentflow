import manifest from "../package.json";
import { COMMANDS as DEFINITIONS, findCommand } from "./commands";
import { UsageError } from "./errors";

export const CLI_VERSION = manifest.version;

export type { CommandHelp } from "./commands";
export { findCommand } from "./commands";

/** Public command help, in main-help order. */
export const COMMANDS = DEFINITIONS;

/**
 * Main help lists every command one per line. Grouping keeps a long list
 * readable while the order inside a group stays stable.
 */
const COMMAND_GROUPS: readonly {
  title: string;
  names: readonly string[];
}[] = [
  {
    title: "Runtime",
    names: ["serve", "run", "runs", "status", "watch", "attach"],
  },
  {
    title: "Run control",
    names: [
      "append",
      "send",
      "seal",
      "cancel",
      "resume",
      "stop",
      "pause",
      "continue",
      "retry",
      "amend",
      "limit",
    ],
  },
  {
    title: "Observation",
    names: ["inspect", "logs", "output"],
  },
  {
    title: "Daemon",
    names: ["shutdown", "restart"],
  },
  {
    title: "Local chat",
    names: ["connect"],
  },
  {
    title: "Project and distribution",
    names: ["config", "init", "state", "workflow", "skill", "update"],
  },
  {
    title: "Diagnostics",
    names: ["providers", "doctor", "limits", "board"],
  },
];

export function renderMainHelp(): string {
  const lines: string[] = [];
  lines.push("AgentFlow local control plane");
  lines.push("");
  lines.push("Usage: agentflow <command> [options]");
  lines.push("");
  lines.push("Commands:");
  const listed = new Set<string>();
  for (const group of COMMAND_GROUPS) {
    for (const name of group.names) {
      const command = findCommand(name);
      if (!command) continue;
      listed.add(name);
      lines.push(`  ${command.name.padEnd(10)} ${command.summary}`);
    }
  }
  for (const command of COMMANDS) {
    if (listed.has(command.name)) continue;
    lines.push(`  ${command.name.padEnd(10)} ${command.summary}`);
  }
  lines.push("");
  lines.push("Global options:");
  lines.push("  -c, --config <path>      JSON config file");
  lines.push("  -p, --profile <id>       default profile override");
  lines.push("  -s, --socket <path>      local Unix socket path");
  lines.push("      --state-dir <path>   local state directory");
  lines.push(
    "  -j, --json               accepted for scripts; data output is JSON",
  );
  lines.push("      --compact            one-line JSON for data commands");
  lines.push("  -q, --quiet              suppress non-error diagnostics");
  lines.push("  -h, --help               show help (does not load config)");
  lines.push("  -V, --version            show version");
  lines.push("");
  lines.push("Exit codes:");
  lines.push("  0 success");
  lines.push("  1 runtime/operational failure");
  lines.push("  2 usage or configuration error");
  lines.push("  3 not found");
  lines.push("  4 timeout (including a grace deadline that passed)");
  lines.push("  5 provider or doctor check failure");
  lines.push("");
  lines.push(
    "Run `agentflow help <command>` or `agentflow <command> --help` for details.",
  );
  return `${lines.join("\n")}\n`;
}

export function renderCommandHelp(name: string): string {
  const command = findCommand(name);
  if (!command) {
    throw new UsageError(`unknown command "${name}"`, "run agentflow --help");
  }
  const lines: string[] = [];
  lines.push(command.summary);
  lines.push("");
  lines.push(`Usage: ${command.usage}`);
  lines.push("");
  if (command.options.length > 0) {
    lines.push("Options:");
    for (const option of command.options) {
      lines.push(`  ${option}`);
    }
    lines.push("");
  }
  if (command.examples && command.examples.length > 0) {
    lines.push("Examples:");
    for (const example of command.examples) lines.push(`  ${example}`);
    lines.push("");
  }
  if (command.notes && command.notes.length > 0) {
    lines.push("Notes:");
    for (const note of command.notes) lines.push(`  ${note}`);
    lines.push("");
  }
  lines.push(
    "Global options: --config, --profile, --socket, --state-dir, --json, --compact, --quiet,",
  );
  lines.push("--help, --version.");
  return `${lines.join("\n")}\n`;
}
