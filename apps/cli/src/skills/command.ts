import { join } from "node:path";
import { option, type ParsedArgs } from "../args";
import type { Env } from "../config";
import { UsageError } from "../errors";
import {
  DESCRIPTOR_FILE,
  createFileSkillSource,
  createSkillInstaller,
  readSkillsDescriptor,
  type SkillInstallOutcome,
  type SkillInstallerConfig,
  type SkillScope,
} from "./installer";
import { loadPackagedSkillTree } from "./packaged";
import {
  SUPPORTED_TARGETS,
  createTargetAdapters,
  type SupportedTarget,
} from "./targets";

/**
 * `agentflow skill list|install` as a pure function over parsed arguments.
 *
 * The command lives here instead of `cli.ts` so it can be tested without the
 * Commander program. It reads the packaged skill tree, resolves the selected
 * agent's root, and returns a plain object the CLI can print as JSON.
 */

export interface SkillCommandOptions {
  args: ParsedArgs;
  cwd?: string;
  env?: Env;
  /** Version recorded in the manifest; pass the CLI version. */
  version: string;
  /** Overrides the whole installer configuration (tests supply fixtures). */
  config?: SkillInstallerConfig;
  /** Module directory that holds the packaged `skills/` tree. */
  moduleDirectory?: string;
  /** Private target root override; tests use it instead of home/project. */
  targetRoot?: string;
}

export interface SkillCommandResult {
  ok: boolean;
  command: "list" | "install";
  /** Scope, target and private root the command resolved, for diagnostics. */
  selection?: { scope: SkillScope; target: string | null; root: string | null };
  skills?: unknown;
  plans?: unknown;
  results?: unknown;
  status?: SkillInstallOutcome["status"];
}

export async function runSkillCommand(
  options: SkillCommandOptions,
): Promise<SkillCommandResult> {
  const subcommand = options.args.positionals[0];
  if (subcommand === "list") return list(options);
  if (subcommand === "install") return install(options);
  throw new UsageError(
    subcommand === undefined
      ? "skill needs a subcommand: list or install"
      : `unknown skill subcommand "${subcommand}"`,
    "use `agentflow skill list` or `agentflow skill install <name|--all>`",
  );
}

async function list(options: SkillCommandOptions): Promise<SkillCommandResult> {
  const { installer, scope, root, target } = await setup(options);
  const skills = await installer.list({ scope, ...(root ? { root } : {}) });
  return {
    ok: true,
    command: "list",
    selection: { scope, target: target ?? null, root: root ?? null },
    skills,
  };
}

async function install(
  options: SkillCommandOptions,
): Promise<SkillCommandResult> {
  const { installer, scope, root, target } = await setup(options);
  const args = options.args;
  if (target === undefined) {
    throw new UsageError(
      "skill install needs --target codex or --target opencode",
      `supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
    );
  }
  const name = args.positionals[1];
  const all = args.flags.has("all");
  if (name === undefined && !all) {
    throw new UsageError(
      "skill install needs a skill name or --all",
      "run `agentflow skill list` to see packaged skills",
    );
  }
  const outcome = await installer.install({
    ...(name === undefined ? {} : { name }),
    all,
    target,
    scope,
    version: options.version,
    replaceConflicts: args.flags.has("replace"),
    dryRun: args.flags.has("dry-run"),
    ...(root ? { root } : {}),
  });
  return {
    ok:
      outcome.status === "dry-run" ||
      (outcome.status === "applied" &&
        outcome.results.every((result) => result.ok)),
    command: "install",
    selection: { scope, target, root: root ?? null },
    status: outcome.status,
    plans: outcome.plans,
    ...(outcome.status === "applied" ? { results: outcome.results } : {}),
  };
}

interface Setup {
  installer: ReturnType<typeof createSkillInstaller>;
  scope: SkillScope;
  root: string | undefined;
  target: SupportedTarget | undefined;
}

async function setup(options: SkillCommandOptions): Promise<Setup> {
  const args = options.args;
  // `list` reports every installed skill; `install` needs an explicit target.
  const requested = option(args, "target");
  const target =
    requested === undefined && args.positionals[0] === "list"
      ? undefined
      : parseTarget(requested);
  const scope = parseScope(option(args, "scope"));
  const config =
    options.config ??
    (await packagedConfig(options.moduleDirectory, options.cwd, options.env));
  return {
    installer: createSkillInstaller(config),
    scope,
    root: options.targetRoot,
    target,
  };
}

/** Installer wired to the packaged skill tree and the real agent roots. */
export async function packagedConfig(
  moduleDirectory: string | undefined,
  cwd: string | undefined,
  env: Env | undefined,
): Promise<SkillInstallerConfig> {
  const tree = await loadPackagedSkillTree(
    moduleDirectory === undefined ? {} : { moduleDirectory },
  );
  const descriptorPath = join(tree.root, DESCRIPTOR_FILE);
  return {
    descriptor: readSkillsDescriptor(
      await Bun.file(descriptorPath).json(),
      descriptorPath,
    ),
    source: createFileSkillSource({ root: tree.root }),
    targets: createTargetAdapters({
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env }),
    }),
  };
}

function parseTarget(value: string | undefined): SupportedTarget {
  if (value === undefined) {
    throw new UsageError(
      "skill needs --target codex or --target opencode",
      `supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
    );
  }
  if (!isSupportedTarget(value)) {
    throw new UsageError(
      `unknown skill target "${value}"`,
      `supported targets: ${SUPPORTED_TARGETS.join(", ")}`,
    );
  }
  return value;
}

function parseScope(value: string | undefined): SkillScope {
  if (value === undefined) return "user";
  if (value === "user" || value === "project") return value;
  throw new UsageError(`invalid skill scope "${value}"`, "use user or project");
}

function isSupportedTarget(value: string): value is SupportedTarget {
  return (SUPPORTED_TARGETS as readonly string[]).includes(value);
}
