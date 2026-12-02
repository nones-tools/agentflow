import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { option, type ParsedArgs } from "./args";
import { ConfigError, UsageError } from "./errors";

/**
 * Standalone project onboarding for `agentflow init`.
 *
 * The command writes a small starting point:
 *
 *   agentflow.ts|js|json   project config (profiles, presets, opt-in extensions)
 *   workflow.ts|js         one-wave starter workflow using an imported strategy
 *   .agentflow/AGENTS.md   standalone guide for agents working in the project
 *   AGENTS.md              one marked link to the guide, appended in place
 *
 * Every new file is created with an exclusive open so an existing file is
 * never overwritten. An existing canonical config is recognized and
 * preserved; a second config format is never added. The command never loads
 * project config, starts a daemon, installs packages or fetches anything.
 */

export type InitConfigFormat = "ts" | "js" | "json";

export type InitFileStatus =
  "created" | "would-create" | "preserved" | "updated" | "would-update";

/** Statuses before the write phase settles them into created/preserved/updated. */
type PlannedStatus = "would-create" | "preserved" | "would-update";

export type InitFileRole =
  "config" | "workflow" | "agent-guide" | "agents-link";

export interface InitFileResult {
  role: InitFileRole;
  path: string;
  status: InitFileStatus;
}

export interface InitConfigResult {
  path: string;
  format: InitConfigFormat;
  status: "created" | "would-create" | "preserved";
}

export interface InitResult {
  ok: true;
  dryRun: boolean;
  directory: string;
  format: InitConfigFormat;
  config: InitConfigResult;
  files: InitFileResult[];
  warnings: string[];
}

export interface InitOptions {
  args: ParsedArgs;
  cwd: string;
}

interface CanonicalConfig {
  name: string;
  format: InitConfigFormat;
}

/**
 * The canonical project config names, in discovery order. The legacy alias is
 * handled separately so a canonical file always wins, matching the runtime.
 */
const CANONICAL_CONFIGS: readonly CanonicalConfig[] = [
  { name: "agentflow.json", format: "json" },
  { name: "agentflow.ts", format: "ts" },
  { name: "agentflow.js", format: "js" },
];

const LEGACY_CONFIG: CanonicalConfig = {
  name: "agentflow.config.json",
  format: "json",
};

const GUIDE_DIRECTORY = ".agentflow";
const GUIDE_FILENAME = "AGENTS.md";
const ROOT_INSTRUCTIONS = "AGENTS.md";

const BEGIN_MARKER = "<!-- agentflow:init:begin -->";
const END_MARKER = "<!-- agentflow:init:end -->";

const SUPPORTED_FORMATS: readonly InitConfigFormat[] = ["ts", "js", "json"];

export function runInitCommand(options: InitOptions): InitResult {
  const { args, cwd } = options;
  if (args.positionals.length > 1) {
    throw new UsageError(
      "init accepts at most one directory",
      "usage: agentflow init [directory] [--format ts|js|json] [--dry-run]",
    );
  }

  const requestedFormat = option(args, "format");
  const format = parseFormat(requestedFormat);
  const dryRun = args.flags.has("dry-run");

  const requestedDirectory = args.positionals[0];
  if (requestedDirectory !== undefined && requestedDirectory.trim() === "") {
    throw new UsageError("init directory must not be empty");
  }

  const target = resolveTarget(cwd, requestedDirectory);
  const warnings: string[] = [];

  assertNoSymlinkComponents(target);
  assertTargetBoundary(target);

  const config = planConfig(
    target.root,
    format,
    requestedFormat !== undefined,
    warnings,
  );
  const configGenerated = config.status !== "preserved";
  const workflowName = config.format === "ts" ? "workflow.ts" : "workflow.js";
  const workflowPath = join(target.root, workflowName);
  const guideDirectory = join(target.root, GUIDE_DIRECTORY);
  const guidePath = join(guideDirectory, GUIDE_FILENAME);
  const instructionsPath = join(target.root, ROOT_INSTRUCTIONS);

  assertDirectorySlot(guideDirectory, ".agentflow");
  assertManagedFile(workflowPath, "starter workflow");
  assertManagedFile(guidePath, "agent guide");
  assertManagedFile(instructionsPath, "AGENTS.md");

  const currentInstructions = readOptionalText(instructionsPath);
  const linkPresent =
    currentInstructions !== undefined &&
    (currentInstructions.includes(BEGIN_MARKER) ||
      currentInstructions.includes(END_MARKER));

  const workflow: InitFileResult & { status: PlannedStatus } = {
    role: "workflow",
    path: workflowPath,
    status: plannedStatus(workflowPath),
  };
  const guide: InitFileResult & { status: PlannedStatus } = {
    role: "agent-guide",
    path: guidePath,
    status: plannedStatus(guidePath),
  };
  const instructions: InitFileResult & { status: PlannedStatus } = {
    role: "agents-link",
    path: instructionsPath,
    status:
      currentInstructions === undefined
        ? "would-create"
        : linkPresent
          ? "preserved"
          : "would-update",
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun,
      directory: target.root,
      format: config.format,
      config: config.summary,
      files: [config.file, workflow, guide, instructions],
      warnings,
    };
  }

  ensureDirectory(target.root, target.cwdReal);
  ensureDirectory(guideDirectory, target.cwdReal);

  const configCreated = createExclusive(
    config.summary.path,
    configContent(config.format),
  );
  const workflowCreated = createExclusive(
    workflowPath,
    workflowContent(workflowName, configGenerated, config.format),
  );
  const guideCreated = createExclusive(
    guidePath,
    guideContent({
      configName: configNameFor(config.format),
      workflowName,
      format: config.format,
      configGenerated,
    }),
  );

  let instructionsStatus: InitFileStatus;
  if (currentInstructions === undefined) {
    const created = createExclusive(
      instructionsPath,
      `${instructionsBlock()}\n`,
    );
    instructionsStatus = created ? "created" : "preserved";
  } else if (linkPresent) {
    instructionsStatus = "preserved";
  } else {
    appendInstructions(instructionsPath, currentInstructions);
    instructionsStatus = "updated";
  }

  const configStatus: InitConfigResult["status"] =
    config.status === "preserved"
      ? "preserved"
      : configCreated
        ? "created"
        : "preserved";
  const files: InitFileResult[] = [
    { role: "config", path: config.summary.path, status: configStatus },
    {
      role: "workflow",
      path: workflowPath,
      status: settledStatus(workflow.status, workflowCreated),
    },
    {
      role: "agent-guide",
      path: guidePath,
      status: settledStatus(guide.status, guideCreated),
    },
    {
      role: "agents-link",
      path: instructionsPath,
      status: instructionsStatus,
    },
  ];

  return {
    ok: true,
    dryRun,
    directory: target.root,
    format: config.format,
    config: {
      ...config.summary,
      status: configStatus,
    },
    files,
    warnings,
  };
}

function parseFormat(value: string | undefined): InitConfigFormat {
  if (value === undefined) return "ts";
  if (SUPPORTED_FORMATS.includes(value as InitConfigFormat)) {
    return value as InitConfigFormat;
  }
  throw new UsageError(
    `unsupported config format "${value}"`,
    "use --format ts, --format js or --format json",
  );
}

interface InitTarget {
  root: string;
  cwdRoot: string;
  cwdReal: string;
}

function resolveTarget(cwd: string, requested: string | undefined): InitTarget {
  const cwdRoot = resolve(cwd);
  const root = requested === undefined ? cwdRoot : resolve(cwdRoot, requested);
  const rel = relative(cwdRoot, root);
  if (
    rel !== "" &&
    (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
  ) {
    throw new UsageError(
      `init target must be the current directory or below it: ${root}`,
      "run agentflow init from the project root, or name a subdirectory",
    );
  }
  return { root, cwdRoot, cwdReal: realpathSync(cwdRoot) };
}

/** Reject a symlinked component between the current directory and the target. */
function assertNoSymlinkComponents(target: InitTarget): void {
  const rel = relative(target.cwdRoot, target.root);
  if (rel === "") return;
  let current = target.cwdRoot;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    const kind = pathKind(current);
    if (kind === "missing") return;
    if (kind === "symlink") {
      throw new ConfigError(
        `refusing to initialize through a symbolic link: ${current}`,
        "use the real directory path instead",
      );
    }
    if (kind !== "directory") {
      throw new ConfigError(`init target is not a directory: ${current}`);
    }
  }
}

function assertTargetBoundary(target: InitTarget): void {
  let existing: string;
  const kind = pathKind(target.root);
  if (kind === "missing") {
    existing = nearestExistingAncestor(target.root);
  } else if (kind === "directory") {
    existing = target.root;
  } else if (kind === "symlink") {
    throw new ConfigError(
      `refusing to initialize through a symbolic link: ${target.root}`,
    );
  } else {
    throw new ConfigError(`init target is not a directory: ${target.root}`);
  }

  const real = realpathSync(existing);
  if (!isInside(target.cwdReal, real)) {
    throw new UsageError(
      `init target resolves outside the current directory: ${target.root}`,
      "symbolic links must not redirect initialization into another worktree",
    );
  }
}

function nearestExistingAncestor(path: string): string {
  let current = path;
  for (;;) {
    const parent = resolve(current, "..");
    if (parent === current) return current;
    try {
      lstatSync(parent);
      return parent;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      current = parent;
    }
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

interface ConfigPlan {
  summary: InitConfigResult;
  format: InitConfigFormat;
  status: "would-create" | "preserved";
  file: InitFileResult;
}

function planConfig(
  root: string,
  requested: InitConfigFormat,
  explicitFormat: boolean,
  warnings: string[],
): ConfigPlan {
  const existing: CanonicalConfig[] = [];
  for (const candidate of CANONICAL_CONFIGS) {
    const path = join(root, candidate.name);
    const kind = pathKind(path);
    if (kind === "symlink") {
      throw new ConfigError(
        `refusing to initialize through a symbolic link: ${path}`,
        "replace it with a real config file",
      );
    }
    if (kind === "file") existing.push(candidate);
  }
  if (existing.length > 1) {
    throw new ConfigError(
      `multiple project configs found: ${existing
        .map((entry) => entry.name)
        .join(", ")}`,
      "keep a single agentflow.json, agentflow.ts or agentflow.js",
    );
  }

  let chosen: CanonicalConfig | undefined = existing[0];
  if (chosen === undefined) {
    const aliasPath = join(root, LEGACY_CONFIG.name);
    const kind = pathKind(aliasPath);
    if (kind === "symlink") {
      throw new ConfigError(
        `refusing to initialize through a symbolic link: ${aliasPath}`,
        "replace it with a real config file",
      );
    }
    if (kind === "file") {
      chosen = LEGACY_CONFIG;
      warnings.push(
        `using legacy config ${LEGACY_CONFIG.name}; rename it to agentflow.json when convenient`,
      );
    }
  }

  if (chosen !== undefined) {
    if (explicitFormat && requested !== chosen.format) {
      warnings.push(
        `existing ${chosen.name} kept; --format ${requested} was not written`,
      );
    }
    const path = join(root, chosen.name);
    const summary: InitConfigResult = {
      path,
      format: chosen.format,
      status: "preserved",
    };
    return {
      summary,
      format: chosen.format,
      status: "preserved",
      file: { role: "config", path, status: "preserved" },
    };
  }

  const path = join(root, configNameFor(requested));
  const summary: InitConfigResult = {
    path,
    format: requested,
    status: "would-create",
  };
  return {
    summary,
    format: requested,
    status: "would-create",
    file: { role: "config", path, status: "would-create" },
  };
}

function configNameFor(format: InitConfigFormat): string {
  return `agentflow.${format}`;
}

function pathKind(
  path: string,
): "missing" | "file" | "directory" | "symlink" | "other" {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw error;
  }
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  return "other";
}

function assertDirectorySlot(path: string, label: string): void {
  const kind = pathKind(path);
  if (kind === "missing" || kind === "directory") return;
  if (kind === "symlink") {
    throw new ConfigError(
      `refusing to write ${label} through a symbolic link: ${path}`,
    );
  }
  throw new ConfigError(`${label} is not a directory: ${path}`);
}

function assertManagedFile(path: string, label: string): void {
  const kind = pathKind(path);
  if (kind === "missing" || kind === "file") return;
  if (kind === "symlink") {
    throw new ConfigError(
      `refusing to write ${label} through a symbolic link: ${path}`,
    );
  }
  throw new ConfigError(`refusing to replace ${label} with a file: ${path}`);
}

function plannedStatus(path: string): PlannedStatus {
  return pathKind(path) === "missing" ? "would-create" : "preserved";
}

function readOptionalText(path: string): string | undefined {
  if (pathKind(path) !== "file") return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(
      `cannot read existing ${ROOT_INSTRUCTIONS}: ${errorMessage(error)}`,
    );
  }
}

function ensureDirectory(path: string, cwdReal: string): void {
  const kind = pathKind(path);
  if (kind === "symlink") {
    throw new ConfigError(
      `refusing to initialize through a symbolic link: ${path}`,
    );
  }
  if (kind === "directory") return;
  if (kind !== "missing") {
    throw new ConfigError(`expected a directory, found a file: ${path}`);
  }
  mkdirSync(path, { recursive: true });
  if (!isInside(cwdReal, realpathSync(path))) {
    throw new ConfigError(
      `refusing to write outside the current directory: ${path}`,
    );
  }
}

/**
 * Create a file atomically and exclusively. A lost race is not an error: the
 * existing file wins, which keeps repeated initialization idempotent.
 */
function createExclusive(path: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o644);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  return true;
}

function appendInstructions(path: string, current: string): void {
  const separator =
    current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(path, `${separator}${instructionsBlock()}\n`, {
    encoding: "utf8",
    flag: "a",
  });
}

function settledStatus(
  planned: PlannedStatus,
  created: boolean,
): InitFileStatus {
  if (planned === "would-create") return created ? "created" : "preserved";
  return planned;
}

function instructionsBlock(): string {
  return [
    BEGIN_MARKER,
    "## AgentFlow",
    "",
    "This project uses AgentFlow. Read",
    "[.agentflow/AGENTS.md](.agentflow/AGENTS.md) for the project guide covering",
    "config formats, subagent presets, the starter workflow and run commands.",
    "",
    END_MARKER,
  ].join("\n");
}

/**
 * Packages the generated TypeScript/JavaScript project registers explicitly.
 * `agentflow init` never installs them; the header and guide state the command.
 */
const STARTER_PACKAGES =
  "@nones/agentflow @nones/agentflow-opencode @nones/agentflow-strategy-workflow";

const STARTER_SCRIPT_PACKAGES =
  "@nones/agentflow @nones/agentflow-strategy-workflow";

/** The data object is shared by the TS and JS templates. */
const CONFIG_DATA = `  // Register only the extensions this project uses. The daemon imports no
  // provider or strategy on its own.
  providers: [createOpenCodeAdapter()],
  strategies: [workflowStrategy],
  defaultProfile: "local",
  // Profiles stay explicit so the starter runs without global data. Replace
  // the endpoint and model with what the local OpenCode service exposes.
  profiles: {
    local: {
      adapter: "opencode",
      endpoint: "http://127.0.0.1:4096",
      model: "your-model-id",
    },
  },
  // Defaults applied to every admitted agent. Add profile, model or settings.
  agentDefaults: {},
  // Named presets selected by an agent with \`preset: "reviewer"\`.
  subagents: {
    reviewer: {
      settings: {
        contextFiles: ["./.agentflow/AGENTS.md"],
      },
    },
  },`;

function configContent(format: InitConfigFormat): string {
  if (format === "json") {
    return `${JSON.stringify(configObject(), null, 2)}\n`;
  }
  const header = `/**
 * AgentFlow project configuration.
 *
 * This starter registers only the extensions it uses. Install them in the
 * project before starting the daemon:
 *   bun add -D ${STARTER_PACKAGES}
 *
 * Pick a model and endpoint the OpenCode service exposes for the \`local\`
 * profile. Add another provider or strategy here only when this project uses it.
 */
`;
  // TS and JS share one runtime shape; TS is executable Bun TypeScript.
  return `${header}import { defineConfig } from "@nones/agentflow";
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default defineConfig({
${CONFIG_DATA}
});
`;
}

function configObject(): Record<string, unknown> {
  return {
    defaultProfile: "local",
    profiles: {
      local: {
        adapter: "opencode",
        endpoint: "http://127.0.0.1:4096",
        model: "your-model-id",
      },
    },
    agentDefaults: {},
    subagents: {
      reviewer: {
        settings: {
          contextFiles: ["./.agentflow/AGENTS.md"],
        },
      },
    },
  };
}

function workflowContent(
  fileName: string,
  configGenerated: boolean,
  format: InitConfigFormat,
): string {
  const preset = configGenerated ? '              preset: "reviewer",\n' : "";
  const typescript = fileName.endsWith(".ts");
  const registration =
    format === "json"
      ? `The project config is data only. Register \`workflowStrategy\` in the
 * trusted global TS/JS config before starting the daemon; install the opt-in
 * packages named in .agentflow/AGENTS.md.`
      : configGenerated
        ? `The generated \`agentflow.${format}\` already registers
 * \`workflowStrategy\`; install the opt-in packages it imports.`
        : `Register this same \`workflowStrategy\` instance in the project's
 * trusted TS/JS config before starting the daemon.`;
  const imports = typescript
    ? `import type { FlowFacade } from "@nones/agentflow";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";`
    : `import { workflowStrategy } from "@nones/agentflow-strategy-workflow";`;
  const signature = typescript
    ? "export default async function starterWorkflow(flow: FlowFacade) {"
    : "export default async function starterWorkflow(flow) {";
  const header = `/**
 * Starter AgentFlow workflow: one wave with one agent.
 *
 * ${registration}
 *
 * Run with: agentflow run ${fileName}
 */
`;
  return `${header}${imports}

${signature}
  const run = await flow.start({
    strategy: workflowStrategy,
    input: {
      waves: [
        {
          id: "review",
          agents: [
            {
              id: "reviewer",
${preset}              prompt:
                "Review this project and summarize its purpose, entry points and the best place to start a change. Do not modify files.",
              cwd: process.cwd(),
            },
          ],
        },
      ],
    },
  });

  const runId = run.id ?? run.runId;
  if (!runId) throw new Error("AgentFlow did not return a run ID");

  await flow.waitWave(runId, "review", { timeoutMs: 10 * 60_000 });
  await flow.seal(runId);
  return flow.status(runId);
}
`;
}

interface GuideOptions {
  configName: string;
  workflowName: string;
  format: InitConfigFormat;
  configGenerated: boolean;
}

function guideContent(options: GuideOptions): string {
  const { configName, workflowName, format, configGenerated } = options;
  const trust =
    format === "json"
      ? `${configName} is JSON and needs no trust step.`
      : `${configName} is executable: review it, then run \`agentflow config trust ./${configName}\`. Re-trust after any edit.`;
  const snippet =
    format === "json"
      ? `{
  "subagents": {
    "reviewer": {
      "settings": { "contextFiles": ["./.agentflow/AGENTS.md"] }
    }
  }
}`
      : `subagents: {
  reviewer: {
    settings: { contextFiles: ["./.agentflow/AGENTS.md"] },
  },
},`;
  const registration =
    format === "json"
      ? `## Install and register

\`${configName}\` is data only: it carries the \`local\` profile, agent defaults
and named presets. Executable extensions live in a trusted global TS/JS config
and combine with this project file.

Install the packages the starter workflow script imports in the project:

\`\`\`sh
bun add -D ${STARTER_SCRIPT_PACKAGES}
\`\`\`

Install the extension packages next to the global config and register the
provider and strategy there:

\`\`\`sh
GLOBAL_CONFIG="\${AGENTFLOW_HOME:-$HOME/configs/nones/agentflow}/config"
mkdir -p "$GLOBAL_CONFIG"
cd "$GLOBAL_CONFIG"
bun add @nones/agentflow-opencode @nones/agentflow-strategy-workflow
\`\`\`

\`\`\`ts
// $AGENTFLOW_HOME/config/agentflow.ts (default ~/configs/nones/agentflow/config/)
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default {
  providers: [createOpenCodeAdapter()],
  strategies: [workflowStrategy],
};
\`\`\`

\`\`\`sh
cd "$GLOBAL_CONFIG" && agentflow config trust ./agentflow.ts
\`\`\`

The daemon compiles the workflow only after that trusted registry registers
\`workflowStrategy\`. The JSON project layer then supplies the \`local\` profile
and the reviewer preset.`
      : `## Install and register

The generated \`${configName}\` imports and registers only the OpenCode provider
and the workflow strategy. Install those opt-in packages in the project:

\`\`\`sh
bun add -D ${STARTER_PACKAGES}
\`\`\`

\`\`\`${format}
providers: [createOpenCodeAdapter()],
strategies: [workflowStrategy],
\`\`\`

The \`local\` profile uses a placeholder model. Replace it with a model the local
OpenCode service exposes, and keep the endpoint reachable. Add another provider
or strategy only when this project uses it; the CLI never loads one on its own.
${configGenerated ? "" : "\nThe existing config was preserved, so add this registration yourself before starting the daemon.\n"}`;
  const profileNote = configGenerated
    ? "The generated config declares a `local` profile and selects it as `defaultProfile`, so the starter runs without global profile data. Edit the endpoint and model before the first run."
    : "The project config is layered over the global config in `~/configs/nones/agentflow/config/` (or `$AGENTFLOW_HOME/config`). Project values win; add a profile here only to override or extend one.";
  return `# AgentFlow project guide

This project is set up for AgentFlow, a local control plane for Bun workflow
scripts. The CLI schedules agent waves against a provider profile you already
configure; it does not install providers or run project code implicitly.

## Layout

- \`${configName}\` — project configuration.
- \`${workflowName}\` — starter single-wave workflow.
- \`AGENTS.md\` — project instructions with a link to this guide.
- \`.agentflow/AGENTS.md\` — this guide.

Keep exactly one config format. The runtime recognizes \`agentflow.json\`,
\`agentflow.ts\` and \`agentflow.js\` (and the legacy
\`agentflow.config.json\`). Do not add a second canonical file.

${registration}

## Start

${trust}

\`\`\`sh
agentflow providers           # confirm the configured profiles
agentflow models --all        # optional: inspect model IDs
agentflow serve               # start the local daemon in this directory
agentflow run ${workflowName}  # in another terminal
agentflow runs
agentflow inspect <run-id>
agentflow shutdown
\`\`\`

\`agentflow run\` loads the workflow in the CLI process and calls its default
export with the flow facade. The script imports \`workflowStrategy\` and passes
the instance to \`flow.start({ strategy: workflowStrategy, input })\`; only the
strategy ID and the serializable input cross the socket. Save the run ID and use
\`inspect\`, \`watch\`, \`logs\` or \`status\` to follow it. Use
\`agentflow output <run-id> <artifact>\` for declared artifacts.

## Configuration

${profileNote} Use one provider adapter per run.

\`agentDefaults\` applies \`profile\`, \`model\` and \`settings\` to every admitted
agent. Each entry in \`subagents\` is a named preset; an agent opts in with
\`preset: "<name>"\`. Explicit agent fields win over the preset, and the preset
wins over \`agentDefaults\`.${
    configGenerated
      ? " The starter workflow selects the `reviewer` preset."
      : ""
  }

Keep the same fields in the chosen config format:

\`\`\`${format === "json" ? "json" : format}
${snippet}
\`\`\`

Paths in config resolve against the file that declares them. Use directories
and files that exist.

## Optional Beads module

Agents get no Beads access unless a trusted bootstrap passes the module. This
starter does not import it, so onboarding needs no Beads repository,
credentials or extra dependency:

\`\`\`ts
import { createBeadsModule } from "@nones/agentflow-beads";

export default {
  profiles: {},
  modules: [createBeadsModule({ cwd: import.meta.dir })],
};
\`\`\`

Use the module only with a provider adapter that enforces its guards, such as
OpenCode. It is read-only by default; set \`write: true\` deliberately.

## Safety

Initialization never executes project config, starts a daemon, installs
packages or fetches anything. It preserves existing files, so rerunning
\`agentflow init\` is idempotent. Use \`agentflow init --dry-run\` to preview the
file plan.
`;
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
