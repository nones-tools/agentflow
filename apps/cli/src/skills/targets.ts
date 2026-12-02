import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CliError } from "../errors";
import type {
  SkillScope,
  SkillTargetAdapter,
  SkillTargetContext,
  SkillTargetLocation,
} from "./installer";

/**
 * Real target adapters for the two agents the packaged CLI supports.
 *
 * Roots follow the documented discovery locations. Every adapter accepts a
 * private `root` override and an injected `env` so tests install into temp
 * directories instead of a developer's home or project:
 *
 * - Codex user: `$CODEX_HOME/skills` when explicitly set, else `~/.agents/skills`
 * - Codex project: `<cwd>/.agents/skills`
 * - OpenCode user: `~/.config/opencode/skills`
 * - OpenCode project: `<cwd>/.opencode/skills`
 *
 * Manifests live in a per-root hidden directory owned by AgentFlow, so they
 * travel with the skills they describe and never collide with skill folders.
 */

export const SUPPORTED_TARGETS = ["codex", "opencode"] as const;
export type SupportedTarget = (typeof SUPPORTED_TARGETS)[number];

const MANIFEST_DIRECTORY = ".agentflow-skills";
const MANIFEST_FILE = "manifest.json";

export interface TargetRootOptions {
  /** Project directory for `scope: "project"`; defaults to the process cwd. */
  cwd?: string;
  /** Environment used for `$HOME`, `$CODEX_HOME` and `$XDG_CONFIG_HOME`. */
  env?: Record<string, string | undefined>;
}

/** Files the kind of directory (parent of each skill root) normally has. */
const DISCOVERY_MARKERS: Record<SupportedTarget, readonly string[]> = {
  // `~/.agents` is the AgentFlow-owned parent; `.agents/skills` is documented.
  codex: [],
  // OpenCode's config directory holds its own config and plugins.
  opencode: ["opencode.json", "opencode.jsonc"],
};

export function createTargetAdapters(
  options: TargetRootOptions = {},
): SkillTargetAdapter[] {
  return [codexTarget(options), opencodeTarget(options)];
}

export function codexTarget(
  options: TargetRootOptions = {},
): SkillTargetAdapter {
  return adapter(
    "codex",
    (context) => {
      const env = options.env ?? Bun.env;
      if (context.scope === "project") {
        return join(projectRoot(options), ".agents", "skills");
      }
      const codexHome = nonEmpty(env.CODEX_HOME);
      if (codexHome !== undefined) return join(resolve(codexHome), "skills");
      return join(home(env), ".agents", "skills");
    },
    options,
  );
}

export function opencodeTarget(
  options: TargetRootOptions = {},
): SkillTargetAdapter {
  return adapter(
    "opencode",
    (context) => {
      const env = options.env ?? Bun.env;
      if (context.scope === "project") {
        return join(projectRoot(options), ".opencode", "skills");
      }
      const configDir = nonEmpty(env.OPENCODE_CONFIG_DIR);
      if (configDir !== undefined) return join(resolve(configDir), "skills");
      const configHome =
        nonEmpty(env.XDG_CONFIG_HOME) ?? join(home(env), ".config");
      return join(resolve(configHome), "opencode", "skills");
    },
    options,
  );
}

function adapter(
  name: SupportedTarget,
  userOrProjectRoot: (context: SkillTargetContext) => string,
  options: TargetRootOptions,
): SkillTargetAdapter {
  return {
    name,
    resolve(context): SkillTargetLocation {
      // A private root wins. For project scope the documented location is
      // `<root>`, so tests and callers can place the tree exactly where the
      // agent will look.
      if (context.root !== undefined) return { root: resolve(context.root) };
      return { root: resolve(userOrProjectRoot(context)) };
    },
    manifestPath(root) {
      return join(root, MANIFEST_DIRECTORY, MANIFEST_FILE);
    },
    protectedRoots(context) {
      const roots = new Set<string>();
      if (context.scope === "project") roots.add(projectRoot(options));
      // Never write directly over a home or project root.
      roots.add(home(options.env ?? Bun.env));
      return [...roots];
    },
    discoveryMarkers(root) {
      const parent = resolve(root, "..");
      return DISCOVERY_MARKERS[name].map((marker) => join(parent, marker));
    },
  };
}

function projectRoot(options: TargetRootOptions): string {
  return resolve(options.cwd ?? process.cwd());
}

function home(env: Record<string, string | undefined>): string {
  const value = nonEmpty(env.HOME);
  if (value === undefined) return homedir();
  if (!isAbsolute(value)) {
    throw new CliError(`$HOME must be an absolute path, got "${value}"`);
  }
  return value;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}
