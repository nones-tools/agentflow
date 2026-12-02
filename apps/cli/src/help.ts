import manifest from "../package.json";
import { UsageError } from "./errors";

export const CLI_VERSION = manifest.version;

export interface CommandHelp {
  name: string;
  summary: string;
  usage: string;
  options: readonly string[];
  examples?: readonly string[];
  notes?: readonly string[];
}

export const COMMANDS: readonly CommandHelp[] = [
  {
    name: "serve",
    summary:
      "Start the local core daemon with OpenCode and the three strategies.",
    usage:
      "agentflow serve [--config <path>] [--profile <id>] [--socket <path>] [--state-dir <path>]",
    options: [
      "--config <path>      JSON config file",
      "--profile <id>       default profile (must exist in config)",
      "--socket <path>      local Unix socket path",
      "--state-dir <path>   owner-only state directory",
    ],
    examples: ["agentflow serve --config agentflow.config.json"],
    notes: [
      "Help is available before config is loaded: agentflow serve --help",
    ],
  },
  {
    name: "run",
    summary:
      "Load a trusted TS/JS script in the CLI and call its default export with the flow facade.",
    usage: "agentflow run <file.ts|file.js> [--config <path>] [--profile <id>]",
    options: [
      "--config <path>      JSON config file",
      "--profile <id>       default profile used when a request omits one",
      "--socket <path>      local Unix socket path",
    ],
    examples: [
      "agentflow run examples/agent.ts --config agentflow.config.json",
      "agentflow run examples/workflow.ts --profile local",
    ],
    notes: [
      "Scripts are imported only in the CLI process; the daemon never evaluates them.",
      "A non-undefined script return value is printed as JSON.",
    ],
  },
  {
    name: "runs",
    summary: "List runs, sorted deterministically.",
    usage: "agentflow runs [--limit <n>] [--compact]",
    options: [
      "--limit <n>          maximum number of runs to print",
      "--compact            one-line JSON",
    ],
    examples: ["agentflow runs --config agentflow.config.json"],
  },
  {
    name: "status",
    summary: "Print one run snapshot.",
    usage: "agentflow status <run-id> [--compact]",
    options: ["--compact            one-line JSON"],
    examples: ["agentflow status run-123"],
  },
  {
    name: "watch",
    summary: "Stream run or agent events as newline-delimited JSON.",
    usage:
      "agentflow watch <run-id> [--after <seq>] [--agent <agent-id>] [--once] [--timeout <ms>] [--interval <ms>]",
    options: [
      "--after <seq>        exclusive event cursor (default 0)",
      "--agent <agent-id>  only events for this agent",
      "--once              fetch once and exit instead of following",
      "--timeout <ms>      stop with exit code 4 after this long",
      "--interval <ms>      poll interval (default 100)",
    ],
    examples: [
      "agentflow watch run-123 --after 0",
      "agentflow watch run-123 --once",
    ],
  },
  {
    name: "attach",
    summary:
      "Watch one agent's events and optionally send stdin lines to its session.",
    usage:
      "agentflow attach <run-id> [agent-id] [--agent <agent-id>] [--interactive] [--delivery steer|queue]",
    options: [
      "--agent <agent-id>  agent to attach to",
      "--after <seq>        exclusive event cursor (default 0)",
      "--once              do not follow",
      "--interactive       send non-empty stdin lines to the agent (TTY only)",
      "--delivery <mode>   steer or queue for interactive messages (default queue)",
      "--timeout <ms>      stop following after this long",
    ],
    examples: [
      "agentflow attach run-123 reviewer",
      "agentflow attach run-123 --interactive",
    ],
  },
  {
    name: "append",
    summary: "Atomically append waves to a run.",
    usage:
      "agentflow append <run-id> (--json <json> | --file <path> | --plan <path> | <path>) [--wait] [--compact]",
    options: [
      "--json <json>       JSON array of waves or {waves:[...]}",
      "--file <path>       read waves from a file; - means stdin",
      "--plan <path>       alias for --file",
      "--wait              wait for appended waves to become terminal",
      "--compact           one-line JSON",
    ],
    examples: [
      "agentflow append run-123 --json '{\"waves\":[]}'",
      "agentflow append run-123 waves.json --wait",
    ],
  },
  {
    name: "send",
    summary: "Send an explicit message to a run's agent session.",
    usage:
      "agentflow send <run-id> <agent-id> (--message <text> | --prompt <text> | --stdin) [--delivery steer|queue] [--from-run <id>] [--message-id <id>]",
    options: [
      "--message <text>    message text (alias -m)",
      "--prompt <text>     alias for --message",
      "--stdin             read the message from stdin",
      "--delivery <mode>   steer or queue (default queue)",
      "--from-run <id>     optional source run ID",
      "--message-id <id>   deterministic message receipt ID",
    ],
    examples: [
      "agentflow send run-123 reviewer --message 'Please re-check the failing test.'",
      "agentflow send run-123 reviewer --stdin --delivery queue < note.txt",
    ],
    notes: ["Unsupported steer is a capability error; queue is the default."],
  },
  {
    name: "seal",
    summary: "Prevent new work and wait for admitted work.",
    usage: "agentflow seal <run-id> [--compact]",
    options: ["--compact            one-line JSON"],
    examples: ["agentflow seal run-123"],
  },
  {
    name: "cancel",
    summary: "Request cancellation of a run.",
    usage: "agentflow cancel <run-id> [--compact]",
    options: ["--compact            one-line JSON"],
    examples: ["agentflow cancel run-123"],
  },
  {
    name: "resume",
    summary:
      "Resume a paused or blocked agent, optionally with operator feedback.",
    usage:
      "agentflow resume <run-id> <agent-id> [--message <text>] [--compact]",
    options: [
      "--message <text>    optional feedback for the new turn",
      "--compact           one-line JSON",
    ],
    examples: [
      "agentflow resume run-123 reviewer --message 'Verification evidence: ...'",
    ],
  },
  {
    name: "providers",
    summary: "List configured profiles without reading or printing secrets.",
    usage: "agentflow providers [--config <path>] [--profile <id>] [--compact]",
    options: ["--compact            one-line JSON"],
    examples: ["agentflow providers --config agentflow.config.json"],
  },
  {
    name: "doctor",
    summary: "Check config, socket, state and provider health.",
    usage: "agentflow doctor [--no-provider] [--require-server] [--compact]",
    options: [
      "--no-provider       skip adapter doctor calls",
      "--require-server    treat an unreachable socket as a failure",
      "--compact           one-line JSON",
    ],
    examples: ["agentflow doctor", "agentflow doctor --no-provider"],
    notes: ["Warnings do not fail; failed checks exit 5."],
  },
  {
    name: "limits",
    summary: "Show shared quota and admission limits.",
    usage: "agentflow limits [--group <id>] [--compact]",
    options: [
      "--group <id>        filter a groups array/object",
      "--compact           one-line JSON",
    ],
    examples: ["agentflow limits", "agentflow limits --group shared"],
  },
  {
    name: "board",
    summary: "Operate the selected local Beads board through createBoard.",
    usage:
      "agentflow board <ready|show|claim|status|close|unblock> [arguments] [--cwd <repo>]",
    options: [
      "--cwd <repo>        repository containing .beads (default cwd)",
      "--limit <n>         maximum ready tasks",
      "--run <run-id>      associated AgentFlow run (required for claim)",
      "--agent <agent-id>  optional associated AgentFlow agent for claim",
      "--state <state>     open|in_progress|blocked|deferred status update",
      "--dependency <name> dependency to remove for unblock",
      "--reason <text>     required reason for close/unblock",
      "--evidence <text>   verification evidence for close",
      "--compact           one-line JSON",
    ],
    examples: [
      "agentflow board ready --cwd ~/projects/utils/agentflow",
      "agentflow board claim af-123 --run run-123 --agent planner",
      "agentflow board close af-123 --reason 'verified by test' --evidence 'bun test passed'",
    ],
    notes: [
      "Board commands never initialize Beads and never use remote synchronization.",
      "Claim requires --run and optionally records --agent in the repository's local linkage.",
      "Removing a named dependency always requires --reason.",
    ],
  },
  {
    name: "output",
    summary:
      "Write one declared artifact to stdout or an explicit destination.",
    usage: "agentflow output <run-id> <artifact-id> [--to <path>] [--compact]",
    options: [
      "--to <path>         write the artifact to this path instead of stdout",
      "--compact           compact JSON artifacts",
    ],
    examples: [
      "agentflow output run-123 report",
      "agentflow output run-123 report --to ./report.json",
    ],
    notes: [
      "Status and diagnostics stay on stderr; stdout contains only the artifact.",
      "Core enforces artifact declaration, schema and path scope.",
    ],
  },
];

export function findCommand(name: string): CommandHelp | undefined {
  return COMMANDS.find((command) => command.name === name);
}

export function renderMainHelp(): string {
  const lines: string[] = [];
  lines.push("AgentFlow local control plane");
  lines.push("");
  lines.push("Usage: agentflow <command> [options]");
  lines.push("");
  lines.push("Commands:");
  for (const command of COMMANDS) {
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
  lines.push("  4 timeout");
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
  lines.push("Options:");
  for (const option of command.options) {
    lines.push(`  ${option}`);
  }
  if (command.examples && command.examples.length > 0) {
    lines.push("");
    lines.push("Examples:");
    for (const example of command.examples) lines.push(`  ${example}`);
  }
  if (command.notes && command.notes.length > 0) {
    lines.push("");
    lines.push("Notes:");
    for (const note of command.notes) lines.push(`  ${note}`);
  }
  lines.push("");
  lines.push(
    "Global options: --config, --profile, --socket, --state-dir, --json, --compact, --quiet,",
  );
  lines.push("--help, --version.");
  return `${lines.join("\n")}\n`;
}
