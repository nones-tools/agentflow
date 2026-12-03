/**
 * Public CLI command surface shared by routing (`program.ts`) and help.
 *
 * Commander is the single source of truth for syntax: every command listed
 * here gets a Commander command with exactly these options. Help is rendered
 * from the same list, so a flag can never be accepted without being documented
 * or documented without being parsed.
 */

export interface CliOptionDefinition {
  readonly name: string;
  readonly short?: string;
  readonly value?: boolean;
}

export interface CommandHelp {
  name: string;
  summary: string;
  usage: string;
  options: readonly string[];
  examples?: readonly string[];
  notes?: readonly string[];
}

export interface CommandDefinition extends CommandHelp {
  /** Command-specific options; global options are added by the router. */
  readonly options_: readonly CliOptionDefinition[];
}

const option = (text: string): string => text;

export const GLOBAL_OPTION_DEFINITIONS: readonly CliOptionDefinition[] = [
  { name: "config", short: "c", value: true },
  { name: "profile", short: "p", value: true },
  { name: "socket", short: "s", value: true },
  { name: "state-dir", value: true },
  { name: "json", short: "j" },
  { name: "compact" },
  { name: "quiet", short: "q" },
  { name: "debug" },
  { name: "help", short: "h" },
  { name: "version", short: "V" },
];

const SKILL_OPTIONS: readonly CliOptionDefinition[] = [
  { name: "target", value: true },
  { name: "scope", value: true },
  { name: "dry-run" },
  { name: "replace" },
  { name: "all" },
];

const WORKFLOW_OPTIONS: readonly CliOptionDefinition[] = [
  { name: "input", value: true },
  { name: "dir", value: true },
  { name: "approve", value: true },
];

export const COMMANDS: readonly CommandDefinition[] = [
  {
    name: "serve",
    summary:
      "Start the local core daemon with OpenCode and the three strategies.",
    usage:
      "agentflow serve [--isolate] [--config <path>] [--profile <id>] [--socket <path>] [--state-dir <path>]",
    options_: [{ name: "isolate" }],
    options: [
      option(
        "--isolate            unique owner-only state dir and short socket for a parallel daemon",
      ),
      option("--config <path>      JSON config file"),
      option("--profile <id>       default profile (must exist in config)"),
      option("--socket <path>      local Unix socket path"),
      option("--state-dir <path>   owner-only state directory"),
    ],
    examples: [
      "agentflow serve --config agentflow.config.json",
      "agentflow serve --isolate --compact",
    ],
    notes: [
      "One safe JSON service record is printed to stdout (pid, socketPath, stateDir, defaultProfile, profiles).",
      "SIGINT and SIGTERM drain the daemon before exiting; a drain error is reported and exit code 1, never a forced success.",
      "Help is available before config is loaded: agentflow serve --help",
    ],
  },
  {
    name: "run",
    summary:
      "Load a trusted TS/JS script in the CLI and call its default export with the flow facade.",
    usage:
      "agentflow run <file.ts|file.js> [--name <label>] [--service-info] [--config <path>] [--profile <id>]",
    options_: [{ name: "name", value: true }, { name: "service-info" }],
    options: [
      option(
        "--name <label>       default display name for runs started by this invocation",
      ),
      option(
        "--service-info       print one envelope with invocationId, runIds, socketPath, stateDir and result",
      ),
      option("--config <path>      JSON config file"),
      option(
        "--profile <id>       default profile used when a request omits one",
      ),
      option("--socket <path>      local Unix socket path"),
    ],
    examples: [
      "agentflow run examples/agent.ts --config agentflow.config.json",
      "agentflow run examples/workflow.ts --name review-main",
      "agentflow run examples/parallel.ts --service-info --compact",
    ],
    notes: [
      "Scripts are imported only in the CLI process; the daemon never evaluates them.",
      "A script-provided run name wins over --name. Names are labels: use the run ID for scripting.",
      "A non-undefined script return value is printed as JSON; --service-info is the only envelope.",
    ],
  },
  {
    name: "runs",
    summary: "List runs, sorted deterministically.",
    usage: "agentflow runs [--limit <n>] [--compact]",
    options_: [{ name: "limit", value: true }],
    options: [
      option("--limit <n>          maximum number of runs to print"),
      option("--compact            one-line JSON"),
    ],
    examples: ["agentflow runs --config agentflow.config.json"],
  },
  {
    name: "status",
    summary: "Print one run snapshot.",
    usage: "agentflow status <run-id> [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow status run-123"],
  },
  {
    name: "watch",
    summary: "Stream run or agent events as newline-delimited JSON.",
    usage:
      "agentflow watch <run-id> [--after <seq>] [--agent <agent-id>] [--once] [--timeout <ms>] [--interval <ms>]",
    options_: [
      { name: "after", value: true },
      { name: "agent", value: true },
      { name: "timeout", value: true },
      { name: "interval", value: true },
      { name: "once" },
      { name: "follow", short: "f" },
    ],
    options: [
      option("--after <seq>        exclusive event cursor (default 0)"),
      option("--agent <agent-id>  only events for this agent"),
      option("--once              fetch once and exit instead of following"),
      option("--timeout <ms>      stop with exit code 4 after this long"),
      option("--interval <ms>      poll interval (default 100)"),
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
    options_: [
      { name: "after", value: true },
      { name: "agent", value: true },
      { name: "timeout", value: true },
      { name: "interval", value: true },
      { name: "delivery", value: true },
      { name: "once" },
      { name: "follow", short: "f" },
      { name: "interactive" },
    ],
    options: [
      option("--agent <agent-id>  agent to attach to"),
      option("--after <seq>        exclusive event cursor (default 0)"),
      option("--once              do not follow"),
      option(
        "--interactive       send non-empty stdin lines to the agent (TTY only)",
      ),
      option(
        "--delivery <mode>   steer or queue for interactive messages (default queue)",
      ),
      option("--timeout <ms>      stop following after this long"),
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
    options_: [
      { name: "json", short: "j", value: true },
      { name: "file", value: true },
      { name: "plan", value: true },
      { name: "wait" },
    ],
    options: [
      option("--json <json>       JSON array of waves or {waves:[...]}"),
      option("--file <path>       read waves from a file; - means stdin"),
      option("--plan <path>       alias for --file"),
      option("--wait              wait for appended waves to become terminal"),
      option("--compact           one-line JSON"),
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
    options_: [
      { name: "message", short: "m", value: true },
      { name: "prompt", value: true },
      { name: "from-run", value: true },
      { name: "delivery", value: true },
      { name: "message-id", value: true },
      { name: "stdin" },
    ],
    options: [
      option("--message <text>    message text (alias -m)"),
      option("--prompt <text>     alias for --message"),
      option("--stdin             read the message from stdin"),
      option("--delivery <mode>   steer or queue (default queue)"),
      option("--from-run <id>     optional source run ID"),
      option("--message-id <id>   deterministic message receipt ID"),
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
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow seal run-123"],
  },
  {
    name: "cancel",
    summary: "Request terminal cancellation of a run.",
    usage: "agentflow cancel <run-id> [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow cancel run-123"],
    notes: [
      "cancel is terminal; use stop to pause a run and continue it later.",
    ],
  },
  {
    name: "resume",
    summary:
      "Resume a paused or blocked agent, optionally with operator feedback.",
    usage:
      "agentflow resume <run-id> <agent-id> [--message <text>] [--compact]",
    options_: [{ name: "message", short: "m", value: true }],
    options: [
      option("--message <text>    optional feedback for the new turn"),
      option("--compact           one-line JSON"),
    ],
    examples: [
      "agentflow resume run-123 reviewer --message 'Verification evidence: ...'",
    ],
    notes: ["resume addresses one agent; use continue to resume a whole run."],
  },
  {
    name: "stop",
    summary:
      "Operator pause: stop new admissions and let admitted steps settle.",
    usage: "agentflow stop <run-id> [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow stop run-123"],
    notes: [
      "The stop is persisted: the run stays stopped across a daemon restart until `agentflow continue`.",
      "The client's pauseRun(id) requires a daemon with lifecycle operator support; older daemons report a capability error.",
    ],
  },
  {
    name: "pause",
    summary: "Alias for stop: operator pause that drains admitted work.",
    usage: "agentflow pause <run-id> [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow pause run-123"],
    notes: ["Equivalent to `agentflow stop <run-id>`."],
  },
  {
    name: "continue",
    summary: "Reopen admission and continue a stopped or paused run.",
    usage: "agentflow continue <run-id> [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow continue run-123"],
    notes: [
      "Refused for cancelled or completed runs. `continue` does not resolve unknown side effects; use retry or amend explicitly.",
    ],
  },
  {
    name: "retry",
    summary: "Retry failed steps of a run without touching retained results.",
    usage: "agentflow retry <run-id> (--failed | --all) [--compact]",
    options_: [{ name: "failed" }, { name: "all" }],
    options: [
      option("--failed            select eligible failed steps (required)"),
      option(
        "--all               explicit override: retry every failed/blocked step",
      ),
      option("--compact           one-line JSON"),
    ],
    examples: ["agentflow retry run-123 --failed"],
    notes: [
      "Only eligible failed steps are retried; a step whose side effect is unknown stays interrupted until it is resolved explicitly.",
      "--all is still `retryRun(id)`; the client has no status filter, so confirm the selection in `inspect` first.",
    ],
  },
  {
    name: "amend",
    summary: "Preview or apply a plan amendment as a successor run.",
    usage:
      "agentflow amend <run-id> (--plan <file> | --json <json>) [--apply] [--new-run-id <id>] [--compact]",
    options_: [
      { name: "plan", value: true },
      { name: "json", short: "j", value: true },
      { name: "apply" },
      { name: "new-run-id", value: true },
    ],
    options: [
      option("--plan <path>       replacement plan file; - means stdin"),
      option("--json <json>       inline replacement plan"),
      option("--apply             create the successor run (default: preview)"),
      option("--new-run-id <id>   explicit successor run ID"),
      option("--compact           one-line JSON"),
    ],
    examples: [
      "agentflow amend run-123 --plan revised.json",
      "agentflow amend run-123 --plan revised.json --apply",
    ],
    notes: [
      "Without --apply nothing is persisted. The predecessor keeps its record and gains a successor link.",
    ],
  },
  {
    name: "limit",
    summary: "Update a run's concurrency ceiling without interrupting work.",
    usage: "agentflow limit <run-id> --concurrency <n> [--compact]",
    options_: [{ name: "concurrency", value: true }],
    options: [
      option("--concurrency <n>   new run concurrency ceiling (positive)"),
      option("--compact           one-line JSON"),
    ],
    examples: ["agentflow limit run-123 --concurrency 4"],
    notes: [
      "Quota group capacity, cooldown and start pacing still apply. A cap below active turns takes effect as turns finish.",
    ],
  },
  {
    name: "shutdown",
    summary: "Drain the daemon, commit checkpoints and release its lock.",
    usage: "agentflow shutdown [--grace <duration>] [--compact]",
    options_: [{ name: "grace", value: true }],
    options: [
      option("--grace <duration>  bounded settle time, e.g. 30s, 500ms or 2m"),
      option("--compact           one-line JSON"),
    ],
    examples: ["agentflow shutdown --grace 30s"],
    notes: [
      "Read-only status, inspect and logs stay available during the grace period.",
      "Exit code 4 when the grace deadline passed: admitted or uncertain work was preserved for reconciliation, not guessed.",
    ],
  },
  {
    name: "restart",
    summary: "Drain the daemon, wait for its lock, then start a new daemon.",
    usage:
      "agentflow restart [--grace <duration>] [--wait <duration>] [--compact]",
    options_: [
      { name: "grace", value: true },
      { name: "wait", value: true },
    ],
    options: [
      option("--grace <duration>  bounded settle time for the old daemon"),
      option("--wait <duration>   time allowed for lock release and startup"),
      option("--compact           one-line JSON"),
    ],
    examples: ["agentflow restart --grace 30s"],
    notes: [
      "The new generation uses the same config, home, state directory and socket.",
      "A replacement never starts while the previous generation still owns the state lock.",
    ],
  },
  {
    name: "inspect",
    summary: "Show runs, phases, rounds, steps and explicit status counts.",
    usage:
      "agentflow inspect [run-id|name] [--follow] [--phase <id>] [--round <id>] [--agent <id>] [--failed] [--project <path>] [--after <cursor>] [--limit <n>]",
    options_: [
      { name: "follow", short: "f" },
      { name: "phase", value: true },
      { name: "round", value: true },
      { name: "agent", value: true },
      { name: "failed" },
      { name: "project", value: true },
      { name: "after", value: true },
      { name: "limit", value: true },
    ],
    options: [
      option("--follow            stream updates until interrupted"),
      option("--phase <id>        only this phase"),
      option("--round <id>        only this round"),
      option("--agent <id>        only this step/agent"),
      option("--failed            only failed, blocked or interrupted steps"),
      option("--project <path>    scope recent runs to one project"),
      option("--after <cursor>    resume from a delivered cursor"),
      option("--limit <n>         page size (default 100, maximum 500)"),
    ],
    examples: [
      "agentflow inspect",
      "agentflow inspect run-123 --json",
      "agentflow inspect review-main --follow",
    ],
    notes: [
      "A display name is resolved only when it is unambiguous in one project; otherwise the colliding run IDs are listed.",
      "Status counts are explicit: a total never means every step succeeded.",
      "Reads the local SQLite database. The daemon can be stopped.",
    ],
  },
  {
    name: "logs",
    summary: "Page one run's diagnostic log by agent, step, level and cursor.",
    usage:
      "agentflow logs <run-id|name|invocation-id|attempt-id> [--agent <id>] [--step <id>] [--level <level>] [--after <cursor>] [--limit <n>] [--follow]",
    options_: [
      { name: "agent", value: true },
      { name: "step", value: true },
      { name: "level", value: true },
      { name: "after", value: true },
      { name: "limit", value: true },
      { name: "follow", short: "f" },
    ],
    options: [
      option("--agent <id>        only this agent"),
      option("--step <id>         only this step"),
      option("--level <level>     debug|info|warn|error"),
      option("--after <cursor>    resume from a delivered cursor"),
      option("--limit <n>         page size (default 100, maximum 500)"),
      option("--follow            stream new pages until interrupted"),
    ],
    examples: [
      "agentflow logs run-123 --agent reviewer --level error",
      "agentflow logs run-123 --limit 50 --json",
      "agentflow logs <invocation-id> --json",
      "agentflow logs <attempt-id> --json",
    ],
    notes: [
      "A run ID wins, then a name. An invocation ID returns every run it started in global event order; an attempt ID returns only events tagged with that attempt.",
      "Omitted, redacted, truncated, disabled and unsupported data is labelled, never shown as success.",
      "Reads the local SQLite database. The daemon can be stopped.",
    ],
  },
  {
    name: "state",
    summary: "Preview or apply an import of previous AgentFlow state.",
    usage:
      "agentflow state import --from <dir|db> [--to <dir>] [--dry-run|--apply]",
    options_: [
      { name: "from", value: true },
      { name: "to", value: true },
      { name: "dry-run" },
      { name: "apply" },
    ],
    options: [
      "--from <dir|db>     previous state directory or database",
      "--to <dir>          empty destination state directory",
      "--dry-run           preview the import, the default",
      "--apply             copy the records after validation",
    ],
    examples: ["agentflow state import --from ./old-state --dry-run"],
  },
  {
    name: "config",
    summary: "Inspect or trust the auto-discovered project config.",
    usage: "agentflow config <trust|show> [path] [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: [
      "agentflow config trust ./agentflow.ts",
      "agentflow config show",
    ],
    notes: [
      "A .ts/.js project config is executable: it runs only when its current hash is trusted.",
      "Editing a trusted config un-trusts it until `agentflow config trust` records the new hash.",
      "config reads and writes trust only; it never executes the config.",
    ],
  },
  {
    name: "init",
    summary:
      "Initialize a standalone project with a config, starter workflow and agent guide.",
    usage: "agentflow init [directory] [--format ts|js|json] [--dry-run]",
    options_: [{ name: "format", value: true }, { name: "dry-run" }],
    options: [
      option("--format <name>     config format: ts (default), js or json"),
      option("--dry-run           print the file plan and write nothing"),
    ],
    examples: [
      "agentflow init",
      "agentflow init ./new-project --format js",
      "agentflow init --dry-run",
    ],
    notes: [
      "Existing config and AGENTS.md instructions are preserved; rerunning is idempotent.",
      "The target must be the current directory or below it; symbolic links are refused.",
      "init never executes project config, starts a daemon, installs packages or fetches anything.",
    ],
  },
  {
    name: "skill",
    summary: "List packaged skills or install them into an agent's skill root.",
    usage:
      "agentflow skill <list|install> [name|--all] --target codex|opencode [--scope user|project] [--dry-run] [--replace]",
    options_: SKILL_OPTIONS,
    options: [
      option("--target <name>     codex or opencode"),
      option("--scope <scope>     user (default) or project"),
      option("--all               install every packaged skill"),
      option("--dry-run           plan only; write nothing"),
      option(
        "--replace           overwrite locally edited files after a backup",
      ),
    ],
    examples: [
      "agentflow skill list",
      "agentflow skill install agentflow --target codex --scope user",
      "agentflow skill install --all --target opencode --scope project --dry-run",
    ],
    notes: [
      "Installation copies release-matched files from the installed CLI package; no network request is made.",
      "Skill and update commands do not execute project config.",
    ],
  },
  {
    name: "workflow",
    summary: "List, plan and run durable workflow templates.",
    usage:
      "agentflow workflow <list|plan|run> [name] [--input <json|@file>] [--dir <path>] [--approve <digest>]",
    options_: WORKFLOW_OPTIONS,
    options: [
      option("--input <json>      typed parameters as JSON or @file"),
      option(
        "--dir <path>        extra template directory (default: project/global)",
      ),
      option("--approve <digest>  run only the plan digest that was previewed"),
    ],
    examples: [
      "agentflow workflow list",
      'agentflow workflow plan review --input \'{"scope":"changed"}\'',
      "agentflow workflow run review --input @params.json",
    ],
    notes: [
      "plan validates and previews without admitting work; it never executes template source.",
      "Templates are JSON data. run admits the same plan the preview showed.",
    ],
  },
  {
    name: "update",
    summary: "Check for or install the stable published CLI release.",
    usage:
      "agentflow update [--check] [--version <semver>] [--with-skills] [--target <name>] [--scope <scope>]",
    options_: [
      { name: "check" },
      { name: "version", value: true },
      { name: "with-skills" },
      { name: "target", value: true },
      { name: "scope", value: true },
    ],
    options: [
      option("--check             report current, available and channel only"),
      option("--version <semver>  exact version to install"),
      option("--with-skills       also reinstall packaged skills"),
      option("--target <name>     skill target for --with-skills"),
      option("--scope <scope>     skill scope for --with-skills"),
    ],
    examples: ["agentflow update --check", "agentflow update"],
    notes: [
      "A project or workspace install reports the matching command instead of editing dependencies.",
      "A failed update leaves the current CLI usable.",
      "update does not execute project config.",
    ],
  },
  {
    name: "providers",
    summary: "List configured profiles without reading or printing secrets.",
    usage: "agentflow providers [--config <path>] [--profile <id>] [--compact]",
    options_: [],
    options: [option("--compact            one-line JSON")],
    examples: ["agentflow providers --config agentflow.config.json"],
  },
  {
    name: "models",
    summary: "List available models from the configured provider profiles.",
    usage: "agentflow models [--profile <id> | --all] [--compact]",
    options_: [{ name: "all" }],
    options: [
      option("--all                query all configured profiles"),
      option("--profile <id>       query one profile"),
      option("--compact            one-line JSON"),
    ],
    examples: ["agentflow models --profile worker", "agentflow models --all"],
  },
  {
    name: "doctor",
    summary: "Check config, socket, state and provider health.",
    usage: "agentflow doctor [--no-provider] [--require-server] [--compact]",
    options_: [{ name: "no-provider" }, { name: "require-server" }],
    options: [
      option("--no-provider       skip adapter doctor calls"),
      option("--require-server    treat an unreachable socket as a failure"),
      option("--compact           one-line JSON"),
    ],
    examples: ["agentflow doctor", "agentflow doctor --no-provider"],
    notes: ["Warnings do not fail; failed checks exit 5."],
  },
  {
    name: "limits",
    summary: "Show shared quota and admission limits.",
    usage: "agentflow limits [--group <id>] [--compact]",
    options_: [{ name: "group", value: true }],
    options: [
      option("--group <id>        filter a groups array/object"),
      option("--compact           one-line JSON"),
    ],
    examples: ["agentflow limits", "agentflow limits --group shared"],
  },
  {
    name: "board",
    summary: "Operate the selected local Beads board through createBoard.",
    usage:
      "agentflow board <ready|show|claim|status|close|unblock|linked> [arguments] [--cwd <repo>]",
    options_: [
      { name: "cwd", value: true },
      { name: "limit", value: true },
      { name: "run", value: true },
      { name: "agent", value: true },
      { name: "state", value: true },
      { name: "dependency", value: true },
      { name: "reason", value: true },
      { name: "evidence", value: true },
    ],
    options: [
      option("--cwd <repo>        repository containing .beads (default cwd)"),
      option("--limit <n>         maximum tasks returned"),
      option(
        "--run <run-id>      associated AgentFlow run (required for claim/linked)",
      ),
      option(
        "--agent <agent-id>  optional associated AgentFlow agent for claim/linked",
      ),
      option(
        "--state <state>     open|in_progress|blocked|deferred status update",
      ),
      option("--dependency <name> dependency to remove for unblock"),
      option("--reason <text>     required reason for close/unblock"),
      option("--evidence <text>   verification evidence for close"),
      option("--compact           one-line JSON"),
    ],
    examples: [
      "agentflow board ready --cwd ~/projects/utils/agentflow",
      "agentflow board claim af-123 --run run-123 --agent planner",
      "agentflow board linked --run run-123 --agent planner --limit 50 --json",
      "agentflow board close af-123 --reason 'verified by test' --evidence 'bun test passed'",
    ],
    notes: [
      "Board commands never initialize Beads and never use remote synchronization.",
      "Claim requires --run and optionally records --agent in the repository's local linkage.",
      "Linked reads the repository linkage and returns each actual issue, including tasks that are no longer ready.",
      "Removing a named dependency always requires --reason.",
    ],
  },
  {
    name: "connect",
    summary:
      "Exchange project-scoped messages with another local Claude/Codex session.",
    usage:
      "agentflow connect [channel] --as <id> [--project <dir>] [--to <peer> --message <text> | --receive [--after <seq>] [--wait <ms>] | --stdio]",
    options_: [
      { name: "as", value: true },
      { name: "project", value: true },
      { name: "to", value: true },
      { name: "message", short: "m", value: true },
      { name: "receive" },
      { name: "after", value: true },
      { name: "wait", value: true },
      { name: "stdio" },
    ],
    options: [
      option("--as <id>           explicit sender/reader identity (required)"),
      option(
        "--project <dir>     project root to join (default: current directory)",
      ),
      option("--to <peer>         target one peer; omit to broadcast"),
      option("--message <text>    send one message and exit"),
      option("--receive           read one bounded batch and exit"),
      option("--after <seq>       exclusive cursor for receive or a session"),
      option(
        "--wait <ms>         wait up to this long for a receive (0-600000, default 0)",
      ),
      option(
        "--stdio             newline JSON records on stdin/stdout instead of text",
      ),
      option("--compact           one-line JSON"),
    ],
    examples: [
      "agentflow connect --as codex --to claude --message 'Tests are green.'",
      "agentflow connect review --as claude --project ../main --receive --after 12",
      "agentflow connect --as claude --receive --after 12 --wait 30000",
      "agentflow connect --as codex --stdio",
      "agentflow connect --as codex",
    ],
    notes: [
      "Channels are scoped to the canonical project (current directory by default) and stored in an owner-only SQLite database under the AgentFlow state directory.",
      "--project resolves relative to the invoking directory (and expands ~), then loads that project's normal trusted config and state. Use one absolute project path from several worktrees to join the same channel.",
      "Omitting --to broadcasts. A reader receives targeted messages plus broadcasts, never its own messages.",
      "Message bodies are data: they are never executed, and human output escapes terminal control characters.",
      "A receive timeout is an empty batch with an explicit cursor, not an error. Save the returned cursor and pass it to --after to resume after a restart.",
      "Interactive text: type text to broadcast, @peer text to target, @all text to broadcast, @@text for a literal leading @.",
      'Stdio stdin accepts {"type":"send","to":"peer","message":"..."} and {"type":"stop"}; stdout emits message and receipt records.',
    ],
  },
  {
    name: "output",
    summary:
      "Write one declared artifact to stdout or an explicit destination.",
    usage: "agentflow output <run-id> <artifact-id> [--to <path>] [--compact]",
    options_: [
      { name: "to", value: true },
      { name: "out", value: true },
    ],
    options: [
      option(
        "--to <path>         write the artifact to this path instead of stdout",
      ),
      option("--compact           compact JSON artifacts"),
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

/** Command-specific option definitions keyed by command name. */
export const COMMAND_OPTION_DEFINITIONS: Readonly<
  Record<string, readonly CliOptionDefinition[]>
> = Object.fromEntries(
  COMMANDS.map((command) => [command.name, command.options_]),
);

export function findCommand(name: string): CommandDefinition | undefined {
  return COMMANDS.find((command) => command.name === name);
}
