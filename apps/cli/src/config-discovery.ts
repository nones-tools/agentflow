import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { ConfigError } from "./errors";
import { readUtf8 } from "./text";

/**
 * Configuration discovery and precedence for the AgentFlow CLI.
 *
 * Weakest first:
 *   1. built-in defaults
 *   2. global config from `AGENTFLOW_HOME/config/` (or the former XDG JSON file)
 *   3. project config in the invocation directory (or an explicit override)
 *   4. CLI flags and environment overrides (resolved by config.ts)
 *
 * This module never executes a discovered file. It reports each loader as
 * trusted, refused or deferred so the caller decides; `loadTrustedConfigModule`
 * is the only import path and it re-verifies trust immediately before import.
 */

export type Env = Record<string, string | undefined>;

export type ConfigLayer = "global" | "project";

export type ConfigOrigin =
  | "defaults"
  | "agentflow-home"
  | "legacy-xdg"
  | "legacy-home"
  | "project"
  | "alias"
  | "explicit-flag"
  | "explicit-env";

export type ConfigFormat = "json" | "js" | "ts";

export type ConfigTrustState = "trusted" | "refused" | "deferred";

export type ConfigLoaderKind = "json" | "module";

export interface ConfigSource {
  layer: ConfigLayer;
  path: string;
  directory: string;
  origin: ConfigOrigin;
  format: ConfigFormat;
  loader: ConfigLoaderKind;
  trust: ConfigTrustState;
  /** Set when `trust` is `refused`; always user-facing, never contains file contents. */
  reason?: string;
}

export interface ConfigTrustGrant {
  path: string;
  sha256: string;
}

export interface ConfigTrustCheck {
  path: string;
  sha256: string;
  trusted: boolean;
}

export interface ConfigDiscoveryOptions {
  /** Invocation directory; the project layer is read from here only. */
  cwd?: string;
  env?: Env;
  /** `--config` value. Wins over `AGENTFLOW_CONFIG`. */
  configFlag?: string;
  /** `AGENTFLOW_CONFIG` value; replaces the project source. */
  configEnv?: string;
  /**
   * Resolve explicit `--config` paths relative to this directory instead of
   * `cwd`. Defaults to `cwd`, matching the 0.1.1 CLI.
   */
  flagBaseDir?: string;
  /** Trust grants for auto-discovered executable configs. */
  trust?: ConfigTrustCheck[];
  /**
   * Unused by discovery. Executable auto-discovered configs are always
   * `refused` without a matching grant; do not widen this for project or
   * global discovery. Kept solely so a loader can pass one shared options
   * object through to `loadTrustedConfigModule`.
   */
  allowUntrustedModules?: boolean;
}

export interface ConfigDiscoveryPrecedence {
  defaults: true;
  global?: ConfigSource;
  project?: ConfigSource;
}

export interface ConfigDiscoveryPlan {
  sources: ConfigSource[];
  /** The layer whose `loaded.path` legacy callers should observe. */
  effective?: ConfigSource;
  precedence: ConfigDiscoveryPrecedence;
  warnings: string[];
}

export interface LoadConfigModuleOptions {
  source: ConfigSource;
  /** Re-checked immediately before import; import is refused when absent. */
  trust?: ConfigTrustCheck[];
  /**
   * Bypass the grant re-check. Only for explicit `--config`/`AGENTFLOW_CONFIG`
   * selections that already authorized this file for the invocation. Never set
   * this for an auto-discovered project or global file.
   */
  allowUntrustedModules?: boolean;
  importModule?: (path: string) => Promise<unknown>;
}

export interface ConfigMergeOptions {
  /**
   * The user changed directory inside a Layer-3 invocation. Relative paths
   * from that layer are then resolved against the invocation directory rather
   * than the file directory. Explicit sources ignore this.
   */
  projectBaseDir?: string;
}

export const GLOBAL_CANONICAL_FILENAMES: readonly string[] = [
  "agentflow.json",
  "agentflow.ts",
  "agentflow.js",
];

export const PROJECT_CANONICAL_FILENAMES: readonly string[] =
  GLOBAL_CANONICAL_FILENAMES;

/** 0.1.1 alias; only used when no canonical project file exists. */
export const PROJECT_ALIAS_FILENAME = "agentflow.config.json";

/** Former default before `AGENTFLOW_HOME`; JSON only, compatibility source. */
export const LEGACY_XDG_FILENAME = "config.json";

export const DEFAULT_AGENTFLOW_HOME_SEGMENTS: readonly string[] = [
  "configs",
  "nones",
  "agentflow",
];

const MODULE_EXTENSIONS: readonly ConfigFormat[] = ["ts", "js"];

export function resolveAgentflowHome(env: Env = Bun.env): string {
  const override = nonEmpty(env.AGENTFLOW_HOME);
  const path =
    override ?? join(homeDirectory(env), ...DEFAULT_AGENTFLOW_HOME_SEGMENTS);
  const expanded = expandHome(path, env);
  return isAbsolute(expanded)
    ? resolve(expanded)
    : resolve(process.cwd(), expanded);
}

export function globalConfigDirectory(
  env: Env = Bun.env,
  home = resolveAgentflowHome(env),
): string {
  return join(home, "config");
}

/**
 * Longest socket path we will produce. Unix socket paths are limited by
 * `sun_path` (104 bytes on macOS, 108 on Linux) including the terminator.
 */
export const MAX_SOCKET_PATH_BYTES = 100;

/**
 * Short owner-private directory used when a canonical socket path would
 * exceed the platform limit: a relative file name inside a per-uid directory
 * under the temp root, which is much shorter than a typical state root.
 */
export function shortSocketDirectory(
  canonicalRoot: string,
  env: Env = Bun.env,
  base = tmpdir(),
): string {
  return join(shortComplementaryDirectory(canonicalRoot, env, base), "s");
}

/**
 * Short owner-private directory used when a canonical data root would make a
 * cache path exceed path limits. Derived from the canonical root and the
 * current uid under the temp directory, so it is stable per root.
 */
export function shortComplementaryDirectory(
  canonicalRoot: string,
  env: Env = Bun.env,
  base = tmpdir(),
): string {
  const digest = createHash("sha256")
    .update(canonicalRoot)
    .digest("hex")
    .slice(0, 16);
  const uid = uidFor(env);
  return join(base, `agentflow-${uid}-${digest}`);
}

function uidFor(env: Env): string {
  const override = nonEmpty(env.AGENTFLOW_TEST_UID);
  if (override !== undefined) return override;
  try {
    // The real uid as a decimal string; stable per user for one data root.
    return String(process.getuid?.() ?? userInfo().uid);
  } catch {
    return "nouser";
  }
}

/** True when a socket path fits the platform limit. */
export function fitsSocketPath(path: string): boolean {
  return new TextEncoder().encode(path).length <= MAX_SOCKET_PATH_BYTES;
}

export function legacyConfigPaths(env: Env = Bun.env): {
  xdg?: string;
  home: string;
} {
  const xdg = nonEmpty(env.XDG_CONFIG_HOME);
  return {
    ...(xdg !== undefined
      ? { xdg: resolve(xdg, "agentflow", LEGACY_XDG_FILENAME) }
      : {}),
    home: resolve(
      homeDirectory(env),
      ".config",
      "agentflow",
      LEGACY_XDG_FILENAME,
    ),
  };
}

/**
 * Resolve the discovery layers without evaluating any file. JSON is readable
 * as data; TS/JS is only marked trusted when a grant matches its current hash.
 *
 * `trust` entries carry the hash recorded when the grant was issued. A grant
 * is matched only when that recorded hash equals the file's current hash, so a
 * stale grant never authorizes changed contents. Grants are re-verified by
 * `loadTrustedConfigModule` immediately before import.
 */
export async function discoverConfig(
  options: ConfigDiscoveryOptions = {},
): Promise<ConfigDiscoveryPlan> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? Bun.env;
  const warnings: string[] = [];

  const global = await discoverGlobalSource(env);
  if (global.warning !== undefined) warnings.push(global.warning);
  const project = await discoverProjectSource({
    cwd,
    env,
    ...(options.configFlag !== undefined
      ? { configFlag: options.configFlag }
      : {}),
    ...(options.configEnv !== undefined
      ? { configEnv: options.configEnv }
      : {}),
    ...(options.flagBaseDir !== undefined
      ? { flagBaseDir: options.flagBaseDir }
      : {}),
  });
  if (project.warning !== undefined) warnings.push(project.warning);

  // `allowUntrustedModules` is deliberately not forwarded: discovery never
  // auto-trusts a file from a caller flag, only an explicit selection below.
  const trust = options.trust ?? [];
  const sources: ConfigSource[] = [];
  if (global.source) sources.push(await applyTrust(global.source, trust));
  if (project.source) {
    sources.push(
      await applyTrust(project.source, trust, {
        // Explicit selection authorizes exactly that file for this invocation.
        autoTrust:
          project.source.origin === "explicit-flag" ||
          project.source.origin === "explicit-env",
      }),
    );
  }

  const plan: ConfigDiscoveryPlan = {
    sources,
    precedence: { defaults: true },
    warnings,
  };
  const globalSource = sources.find((source) => source.layer === "global");
  const projectSource = sources.find((source) => source.layer === "project");
  if (globalSource) plan.precedence.global = globalSource;
  if (projectSource) plan.precedence.project = projectSource;
  // Compatibility: `LoadedConfig.path` names the highest-precedence file.
  const effective = projectSource ?? globalSource;
  if (effective) plan.effective = effective;
  return plan;
}

/** Path-only preview used for diagnostics; never executes a config. */
export async function previewConfigPaths(
  options: Omit<ConfigDiscoveryOptions, "trust"> = {},
): Promise<ConfigDiscoveryPlan> {
  return discoverConfig({
    ...options,
    trust: [],
    allowUntrustedModules: false,
  });
}

async function discoverGlobalSource(
  env: Env,
): Promise<{ source?: ConfigSource; warning?: string }> {
  const home = resolveAgentflowHome(env);
  const directory = globalConfigDirectory(env, home);
  const found = await firstExisting(
    GLOBAL_CANONICAL_FILENAMES.map((name) => join(directory, name)),
  );
  if (found !== undefined) {
    if (typeof found !== "string") {
      throw new ConfigError(
        `multiple global configs in ${directory}: ${found.candidates.join(", ")}`,
        "keep a single config/agentflow.json, .ts or .js",
      );
    }
    return { source: sourceFor("global", found, "agentflow-home") };
  }

  const explicitHome = nonEmpty(env.AGENTFLOW_HOME);
  const legacy = legacyConfigPaths(env);
  if (explicitHome !== undefined) {
    // AGENTFLOW_HOME is an isolation boundary: other homes stay out of it.
    return {};
  }
  if (legacy.xdg !== undefined && (await isFile(legacy.xdg))) {
    return {
      source: sourceFor("global", legacy.xdg, "legacy-xdg"),
      warning: `using legacy global config ${legacy.xdg}; move it to ${join(directory, "agentflow.json")}`,
    };
  }
  if (await isFile(legacy.home)) {
    return {
      source: sourceFor("global", legacy.home, "legacy-home"),
      warning: `using legacy global config ${legacy.home}; move it to ${join(directory, "agentflow.json")}`,
    };
  }
  return {};
}

async function discoverProjectSource(options: {
  cwd: string;
  env: Env;
  configFlag?: string;
  configEnv?: string;
  flagBaseDir?: string;
}): Promise<{ source?: ConfigSource; warning?: string }> {
  const { cwd, env } = options;
  // Flag wins over environment; environment wins over discovery.
  if (nonEmpty(options.configFlag) !== undefined) {
    const path = resolvePath(
      options.configFlag as string,
      options.flagBaseDir ?? cwd,
      env,
    );
    await assertExplicitFile(path);
    return { source: sourceFor("project", path, "explicit-flag") };
  }
  if (nonEmpty(options.configEnv) !== undefined) {
    const path = resolvePath(options.configEnv as string, cwd, env);
    await assertExplicitFile(path);
    return { source: sourceFor("project", path, "explicit-env") };
  }

  const canonical = await firstExisting(
    PROJECT_CANONICAL_FILENAMES.map((name) => join(cwd, name)),
  );
  if (typeof canonical === "string") {
    const source = sourceFor("project", canonical, "project");
    if (source.loader === "module") {
      return {
        source,
        warning: `${canonical} is executable; running it requires \`agentflow config trust\``,
      };
    }
    return { source };
  }
  if (canonical !== undefined && typeof canonical !== "string") {
    throw new ConfigError(
      `multiple project configs in ${cwd}: ${canonical.candidates.join(", ")}`,
      "keep a single agentflow.json, agentflow.ts or agentflow.js",
    );
  }

  const alias = join(cwd, PROJECT_ALIAS_FILENAME);
  if (await isFile(alias)) {
    return {
      source: sourceFor("project", alias, "alias", "json"),
      warning: `using legacy project config ${alias}; rename it to agentflow.json`,
    };
  }
  return {};
}

async function applyTrust(
  source: ConfigSource,
  trust: readonly ConfigTrustCheck[],
  options: { autoTrust?: boolean } = {},
): Promise<ConfigSource> {
  if (source.loader !== "module") return source;
  if (options.autoTrust) return { ...source, trust: "trusted" };
  const check = findTrust(trust, source.path);
  if (
    check !== undefined &&
    check.trusted &&
    (await grantMatches(check, source.path))
  ) {
    return { ...source, trust: "trusted" };
  }
  const explanation = await explainRefusal(source.path);
  return {
    ...source,
    trust: "refused",
    reason:
      `${source.path} is executable config; trust its current contents with ` +
      `\`agentflow config trust ${source.path}\` or pass it with --config` +
      (explanation !== undefined ? ` (${explanation})` : ""),
  };
}

/**
 * Explain why a module cannot be trusted executable config, or return
 * `undefined` when it can. Auto-discovered configs may only use static,
 * relative imports that stay inside the config directory: the grant then
 * covers the whole local graph, so an imported file cannot change
 * independently of the trusted hash.
 */
export async function explainRefusal(
  path: string,
): Promise<string | undefined> {
  const unsafe = unsafeConfigPath(path);
  if (unsafe !== undefined) return unsafe;
  try {
    await discoverConfigGraph(resolve(path));
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * A grant authorizes one exact revision: its recorded hash must equal the
 * entry's current graph hash (entry bytes plus the digests of its static local
 * imports). A changed entry or import therefore fails closed.
 */
async function grantMatches(
  check: ConfigTrustCheck,
  path: string,
): Promise<boolean> {
  try {
    return (await hashConfigGraph(path)) === check.sha256;
  } catch {
    return false;
  }
}

/** Compare a grant with the file's current hash; a change requires re-trust. */ export async function checkConfigTrust(
  path: string,
  grants: readonly ConfigTrustGrant[] = [],
): Promise<ConfigTrustCheck> {
  const resolved = resolve(path);
  const sha256 = await hashConfigGraph(resolved);
  const grant = grants.find((entry) => resolve(entry.path) === resolved);
  return {
    path: resolved,
    sha256,
    trusted: grant !== undefined && grant.sha256 === sha256,
  };
}

export async function hashFile(path: string): Promise<string> {
  const bytes = await Bun.file(path).bytes();
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Safe executable loader: the single place that dynamic-imports config code.
 * Trust is verified against the file's current bytes immediately before the
 * import so a change between discovery and load cannot be executed.
 *
 * Refused/disallowed sources never reach `import()`. Use this only with an
 * explicit `importModule` hook unless the resulting module graph is
 * known-safe: Bun cannot verify transitive imports here, so auto-discovered
 * configs are restricted by the v1 rule unless the caller owns the graph.
 */
export async function loadTrustedConfigModule(
  options: LoadConfigModuleOptions,
): Promise<unknown> {
  const { source } = options;
  if (source.loader !== "module") {
    throw new ConfigError(`config ${source.path} is not an executable module`);
  }
  if (source.trust === "refused" && options.allowUntrustedModules !== true) {
    throw new ConfigError(
      `refusing to execute untrusted config ${source.path}`,
      source.reason ?? "run `agentflow config trust` for this exact file",
    );
  }
  if (!options.allowUntrustedModules) {
    const check = findTrust(options.trust, source.path);
    if (check === undefined || !(await grantMatches(check, source.path))) {
      throw new ConfigError(
        `refusing to execute config ${source.path}: trust does not match its current contents`,
        "run `agentflow config trust` for this exact file",
      );
    }
    // A matching hash is not sufficient: the graph must also be statically
    // importable, otherwise an untracked file could change what gets executed.
    const explanation = await explainRefusal(source.path);
    if (explanation !== undefined) {
      throw new ConfigError(
        `refusing to execute config ${source.path}: ${explanation}`,
        "auto-discovered executable configs may only use static relative imports inside their own directory",
      );
    }
  }
  const importer = options.importModule ?? ((path: string) => import(path));
  try {
    return await importer(source.path);
  } catch (error) {
    throw new ConfigError(
      `cannot execute config ${source.path}: ${errorMessage(error)}`,
    );
  }
}

/** Default-exported object or `module.exports`, validated as a plain object. */
export function configValueFromModule(
  mod: unknown,
  source = "<config>",
): Record<string, unknown> {
  const candidate =
    mod &&
    typeof mod === "object" &&
    "default" in (mod as Record<string, unknown>)
      ? (mod as Record<string, unknown>).default
      : mod;
  if (
    !candidate ||
    typeof candidate !== "object" ||
    Array.isArray(candidate) ||
    typeof candidate === "function"
  ) {
    throw new ConfigError(
      `config ${source} must export a plain object`,
      "use `export default { ... }` or a JSON object",
    );
  }
  return candidate as Record<string, unknown>;
}

const PATH_FIELDS: readonly string[] = ["stateDir", "socket"];
const PROFILE_PATH_FIELDS: readonly string[] = ["workdir", "cwd"];

/**
 * Merge layers weakest first. Scalars replace, profile maps merge by ID with
 * whole-entry replacement, and relative path fields are resolved against the
 * file that supplied them.
 */
export function mergeConfigLayers(
  layers: readonly { source?: ConfigSource; value: Record<string, unknown> }[],
  options: ConfigMergeOptions = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = { profiles: {} };
  for (const layer of layers) {
    const value = resolveLayerPaths(
      layer.value,
      layerBaseDir(layer.source, options),
    );
    for (const [key, entry] of Object.entries(value)) {
      if (key !== "profiles") {
        if (key === "__proto__") continue;
        if (key === "agentDefaults") {
          merged[key] = mergeAgentDefaults(merged[key], entry);
          continue;
        }
        if (key === "subagents") {
          merged[key] = mergeSubagentPresets(merged[key], entry);
          continue;
        }
        if (key === "presentationConfiguration") {
          merged[key] = mergePresentationConfiguration(merged[key], entry);
          continue;
        }
        merged[key] = entry;
      }
    }
    const current = isPlainObject(merged.profiles) ? merged.profiles : {};
    const incoming = isPlainObject(value.profiles) ? value.profiles : {};
    merged.profiles = { ...current, ...incoming };
  }
  return merged;
}

function layerBaseDir(
  source: ConfigSource | undefined,
  options: ConfigMergeOptions,
): string | undefined {
  if (source === undefined) return undefined;
  if (source.origin === "project" || source.origin === "alias") {
    return options.projectBaseDir ?? source.directory;
  }
  return source.directory;
}

/** Relative path fields are anchored at the file that supplied the value. */
function resolveLayerPaths(
  value: Record<string, unknown>,
  baseDir: string | undefined,
): Record<string, unknown> {
  if (baseDir === undefined) return value;
  const result: Record<string, unknown> = { ...value };
  resolvePathLists(result, baseDir);
  for (const field of PATH_FIELDS) {
    const entry = result[field];
    if (typeof entry === "string" && !isEnvReference(entry)) {
      result[field] = resolveAgainst(baseDir, entry);
    }
  }
  if (isPlainObject(result.server)) {
    const server: Record<string, unknown> = { ...result.server };
    for (const field of PATH_FIELDS) {
      const entry = server[field];
      if (typeof entry === "string" && !isEnvReference(entry)) {
        server[field] = resolveAgainst(baseDir, entry);
      }
    }
    result.server = server;
  }
  if (isPlainObject(result.profiles)) {
    const profiles: Record<string, unknown> = {};
    for (const [id, raw] of Object.entries(result.profiles)) {
      if (!isPlainObject(raw)) {
        profiles[id] = raw;
        continue;
      }
      const profile: Record<string, unknown> = { ...raw };
      resolvePathLists(profile, baseDir);
      if (isPlainObject(profile.settings)) {
        const settings = { ...profile.settings };
        resolvePathLists(settings, baseDir);
        profile.settings = settings;
      }
      for (const field of PROFILE_PATH_FIELDS) {
        const entry = profile[field];
        if (typeof entry === "string" && !isEnvReference(entry)) {
          profile[field] = resolveAgainst(baseDir, entry);
        }
      }
      profiles[id] = profile;
    }
    result.profiles = profiles;
  }
  if (isPlainObject(result.agentDefaults)) {
    result.agentDefaults = resolveDefaultsPaths(result.agentDefaults, baseDir);
  }
  if (isPlainObject(result.subagents)) {
    const presets: Record<string, unknown> = {};
    for (const [name, raw] of Object.entries(result.subagents)) {
      presets[name] = isPlainObject(raw)
        ? resolveDefaultsPaths(raw, baseDir)
        : raw;
    }
    result.subagents = presets;
  }
  return result;
}

/** Agent defaults carry their own path lists, both inline and in `settings`. */
function resolveDefaultsPaths(
  defaults: Record<string, unknown>,
  baseDir: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...defaults };
  resolvePathLists(result, baseDir);
  if (isPlainObject(result.settings)) {
    const settings = { ...result.settings };
    resolvePathLists(settings, baseDir);
    result.settings = settings;
  }
  return result;
}

/**
 * Merge two `agentDefaults` values field by field; a later layer replaces only
 * the fields it sets. Settings merge recursively so a project can add one path
 * list without dropping the global one.
 */
function mergeAgentDefaults(base: unknown, incoming: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(incoming)) return incoming;
  const result: Record<string, unknown> = { ...base, ...incoming };
  if (isPlainObject(base.settings) && isPlainObject(incoming.settings)) {
    result.settings = mergeSettings(base.settings, incoming.settings);
  }
  return result;
}

/** Merge named presets by name; a later layer overrides only the fields it sets. */
function mergeSubagentPresets(base: unknown, incoming: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(incoming)) return incoming;
  const result: Record<string, unknown> = { ...base };
  for (const [name, value] of Object.entries(incoming)) {
    // A preset must never mutate the merged map's prototype.
    if (name === "__proto__") continue;
    result[name] = Object.hasOwn(result, name)
      ? mergeAgentDefaults(result[name], value)
      : value;
  }
  return result;
}

/**
 * Merge presentation metadata by strategy ID. Each strategy entry merges
 * shallowly, so a later layer replaces only the fields it sets; `sections` is
 * one field and therefore replaces the earlier array, including an empty one.
 */
function mergePresentationConfiguration(
  base: unknown,
  incoming: unknown,
): unknown {
  if (!isPlainObject(base) || !isPlainObject(incoming)) return incoming;
  const result: Record<string, unknown> = { ...base };
  for (const [strategyId, value] of Object.entries(incoming)) {
    if (strategyId === "__proto__") {
      throw new ConfigError(
        "Invalid presentationConfiguration strategy ID: __proto__",
      );
    }
    const current = result[strategyId];
    result[strategyId] =
      isPlainObject(current) && isPlainObject(value)
        ? { ...current, ...value }
        : value;
  }
  return result;
}

function mergeSettings(
  base: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    if (key === "__proto__") continue;
    const current = result[key];
    // Replace an object-form model as one value; never mix its fields.
    result[key] =
      key !== "model" && isPlainObject(current) && isPlainObject(value)
        ? mergeSettings(current, value)
        : value;
  }
  return result;
}

function resolvePathLists(
  record: Record<string, unknown>,
  baseDir: string,
): void {
  for (const key of ["skillDirectories", "contextFiles"]) {
    const values = record[key];
    if (Array.isArray(values)) {
      record[key] = values.map((value) =>
        typeof value === "string" && value.trim() !== ""
          ? resolveAgainst(baseDir, value)
          : value,
      );
    }
  }
}

function sourceFor(
  layer: ConfigLayer,
  path: string,
  origin: ConfigOrigin,
  forcedFormat?: ConfigFormat,
): ConfigSource {
  const format = forcedFormat ?? formatFor(path);
  if (format === undefined) {
    throw new ConfigError(
      `unsupported config file ${path}`,
      "use agentflow.json, agentflow.ts or agentflow.js",
    );
  }
  return {
    layer,
    path: resolve(path),
    directory: dirname(resolve(path)),
    origin,
    format,
    loader: MODULE_EXTENSIONS.includes(format) ? "module" : "json",
    trust: "deferred",
  };
}

export function formatFor(path: string): ConfigFormat | undefined {
  const ext = extname(path).toLowerCase();
  if (ext === ".json") return "json";
  if (ext === ".ts") return "ts";
  if (ext === ".js") return "js";
  return undefined;
}

function resolveAgainst(baseDir: string, value: string): string {
  const expanded = expandHome(value, {});
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

function isEnvReference(value: string): boolean {
  return value.startsWith("env:") || value.startsWith("$");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function findTrust(
  checks: readonly ConfigTrustCheck[] | undefined,
  path: string,
): ConfigTrustCheck | undefined {
  const resolved = resolve(path);
  return checks?.find((check) => resolve(check.path) === resolved);
}

async function firstExisting(
  paths: readonly string[],
): Promise<string | undefined | { candidates: string[] }> {
  const candidates: string[] = [];
  for (const path of paths) {
    if (await isFile(path)) candidates.push(path);
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  return { candidates };
}

async function assertExplicitFile(path: string): Promise<void> {
  if (!(await isFile(path))) {
    throw new ConfigError(`config file not found: ${path}`);
  }
  if (formatFor(path) === undefined) {
    throw new ConfigError(
      `unsupported config file ${path}`,
      "use a .json, .ts or .js config file",
    );
  }
}

export function expandHome(path: string, env: Env = Bun.env): string {
  const homeDir = homeDirectory(env);
  if (path === "~") return homeDir;
  if (path.startsWith("~/")) return join(homeDir, path.slice(2));
  if (path.startsWith("~")) return path;
  return path;
}

function resolvePath(path: string, base: string, env: Env): string {
  const expanded = expandHome(path, env);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
}

function homeDirectory(env: Env): string {
  return nonEmpty(env.HOME) ?? homedir();
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Kept local to avoid a config.ts <-> discovery import cycle. */
export async function readConfigText(path: string): Promise<string> {
  try {
    return await readUtf8(Bun.file(path));
  } catch (error) {
    throw new ConfigError(
      `cannot read config ${path}: ${errorMessage(error)}`,
      "pass --config with a readable file",
    );
  }
}

const MODULE_SPECIFIER =
  /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?(["'])([^"'`\n]+)\1/gu;
const BARE_IMPORT = /\bimport\s+(["'])([^"'`\n]+)\1/gu;
const DYNAMIC_IMPORT =
  /\b(?:import|require)\s*\(\s*(?!(["'`])[\w$])|\bimport\s*\(\s*`/u;
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

/**
 * Collect the static local imports of one module: relative or absolute
 * specifiers only, resolved without following symlinks out of `root`.
 * Bare package specifiers are external; dynamic/computed specifiers throw
 * because their local graph cannot be covered by a digest.
 */
export async function staticDependencies(
  path: string,
  root = dirname(resolve(path)),
): Promise<string[]> {
  const text = await readConfigText(path);
  if (DYNAMIC_IMPORT.test(text)) {
    throw new ConfigError(
      `${path}: dynamic or computed imports are not supported in executable config`,
      "use static relative imports inside the config directory",
    );
  }
  const specifiers = new Set<string>();
  for (const pattern of [MODULE_SPECIFIER, BARE_IMPORT]) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[2];
      if (specifier === undefined) continue;
      if (!specifier.startsWith(".") && !isAbsolute(specifier)) continue;
      specifiers.add(specifier);
    }
  }
  const base = dirname(resolve(path));
  const outside = (candidate: string) => {
    const fromRoot = relative(root, candidate);
    return fromRoot.startsWith("..") || fromRoot.split(sep).includes("..");
  };
  const result: string[] = [];
  for (const specifier of specifiers) {
    const resolved = resolveLocalSpecifier(base, specifier);
    if (resolved === undefined) {
      throw new ConfigError(
        `${path}: cannot resolve static import "${specifier}"`,
        "imports must point to .ts, .js, .json or a directory index file",
      );
    }
    if (outside(resolved)) {
      throw new ConfigError(
        `${path}: import "${specifier}" resolves outside ${root}`,
        "imports must stay inside the config directory",
      );
    }
    result.push(resolved);
  }
  return result.sort();
}

/** Walk the static graph; every node must be a regular file (no symlinks). */
export async function discoverConfigGraph(
  path: string,
  root = dirname(resolve(path)),
): Promise<{ entry: string; dependencies: string[] }> {
  const entry = resolve(path);
  const seen = new Set<string>();
  const queue = [entry];
  const dependencies: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    if (!isOwnedRegularFile(current)) {
      throw new ConfigError(
        `config graph node ${current} is not a regular file`,
        "managed config files must not be symlinks",
      );
    }
    if (!MODULE_FILE.test(current)) continue;
    for (const dependency of await staticDependencies(current, root)) {
      if (seen.has(dependency)) continue;
      dependencies.push(dependency);
      queue.push(dependency);
    }
  }
  return { entry, dependencies: dependencies.sort() };
}

/** SHA-256 over the entry and every statically reached local dependency. */
export async function hashConfigGraph(path: string): Promise<string> {
  const { entry, dependencies } = await discoverConfigGraph(path);
  const hash = createHash("sha256");
  for (const node of [entry, ...dependencies]) {
    hash.update(node);
    hash.update("\0");
    hash.update(await hashFile(node));
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Why a config path is unsafe to trust, or `undefined`. Trusted paths must be
 * absolute, owned by the current user, regular files that are neither
 * symlinks nor world/group writable.
 */
export function unsafeConfigPath(path: string): string | undefined {
  if (!isAbsolute(path)) return `${path} is not an absolute path`;
  if (!isOwnedRegularFile(path)) {
    return `${path} is not a regular file owned by the current user`;
  }
  const info = statSync(path);
  if ((info.mode & 0o022) !== 0) {
    return `${path} is writable by group or others`;
  }
  return undefined;
}

function isOwnedRegularFile(path: string): boolean {
  let info;
  try {
    info = statSync(path); // statSync follows symlinks; lstatSync does not.
  } catch {
    return false;
  }
  if (!info.isFile()) return false;
  let link;
  try {
    link = lstatSync(path);
  } catch {
    return false;
  }
  if (link.isSymbolicLink()) return false;
  return ownsCurrentUser(info.uid);
}

function ownsCurrentUser(uid: number): boolean {
  try {
    return uid === userInfo().uid;
  } catch {
    return false;
  }
}

function resolveLocalSpecifier(
  base: string,
  specifier: string,
): string | undefined {
  const target = resolve(base, specifier);
  const candidates = [
    target,
    ...[".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".json"].map(
      (extension) => `${target}${extension}`,
    ),
    ...["index.ts", "index.js"].map((name) => join(target, name)),
  ];
  for (const candidate of candidates) {
    try {
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/**
 * On-disk trust grants, keyed by absolute path. The file is owner-only and
 * stores only path, graph digest and timestamp: never config contents.
 */
export interface ConfigTrustStoreEntry extends ConfigTrustGrant {
  trustedAt: string;
}

export interface ProjectConfigTrustOptions {
  /**
   * Explicit `--config`/`AGENTFLOW_CONFIG` selection: authorize this file for
   * the invocation without writing a persisted grant.
   */
  explicit?: boolean;
  /** Injected grant store for tests; defaults to `trust.json`. */
  grantsPath?: string;
  /** Injected clock for deterministic timestamps. */
  now?: () => Date;
}

export type ProjectConfigTrustResult =
  | { trusted: true; path: string; sha256: string; persisted: boolean }
  | { trusted: false; path: string; reason: string };

/**
 * Authorize an executable project config after verifying it is safe to run.
 * Persisted grants require an absolute, user-owned, non-symlink file whose
 * whole static local graph stays inside its directory; every source change
 * changes the digest and therefore requires re-trusting.
 */
export async function trustProjectConfig(
  path: string,
  options: ProjectConfigTrustOptions = {},
): Promise<ProjectConfigTrustResult> {
  const resolved = resolve(path);
  if (formatFor(resolved) === undefined || !MODULE_FILE.test(resolved)) {
    return {
      trusted: false,
      path: resolved,
      reason: `${resolved} is not a .ts or .js config`,
    };
  }
  if (!(await isFile(resolved))) {
    return {
      trusted: false,
      path: resolved,
      reason: `${resolved} does not exist`,
    };
  }
  const unsafe = unsafeConfigPath(resolved);
  if (unsafe !== undefined) {
    return { trusted: false, path: resolved, reason: unsafe };
  }
  let sha256: string;
  try {
    sha256 = await hashConfigGraph(resolved);
  } catch (error) {
    return { trusted: false, path: resolved, reason: errorMessage(error) };
  }
  if (options.explicit) {
    // The flag authorizes this invocation only; nothing is stored.
    return { trusted: true, path: resolved, sha256, persisted: false };
  }
  const grantsPath = options.grantsPath ?? configTrustPath();
  const grants = await loadTrustGrants(grantsPath);
  const entry: ConfigTrustStoreEntry = {
    path: resolved,
    sha256,
    trustedAt: (options.now?.() ?? new Date()).toISOString(),
  };
  grants[resolved] = entry;
  await writeTrustGrants(grantsPath, grants);
  return { trusted: true, path: resolved, sha256, persisted: true };
}

/** Read persisted grants; a missing or malformed store is simply empty. */
export async function loadTrustGrants(
  grantsPath = configTrustPath(),
): Promise<Record<string, ConfigTrustStoreEntry>> {
  const file = Bun.file(grantsPath);
  if (!(await file.exists())) return {};
  try {
    const parsed: unknown = JSON.parse(await readUtf8(file));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, ConfigTrustStoreEntry> = {};
    for (const [key, raw] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry.sha256 !== "string") continue;
      if (!/^[0-9a-f]{64}$/u.test(entry.sha256)) continue;
      if (!isAbsolute(key)) continue;
      result[key] = {
        path: key,
        sha256: entry.sha256,
        trustedAt:
          typeof entry.trustedAt === "string"
            ? entry.trustedAt
            : new Date(0).toISOString(),
      };
    }
    return result;
  } catch {
    return {};
  }
}

/** Grants in the shape `discoverConfig` accepts. */
export async function persistedTrustChecks(
  grantsPath = configTrustPath(),
): Promise<ConfigTrustCheck[]> {
  const grants = await loadTrustGrants(grantsPath);
  return Object.values(grants).map((grant) => ({
    path: grant.path,
    sha256: grant.sha256,
    trusted: true,
  }));
}

export function configTrustPath(env: Env = Bun.env): string {
  return join(resolveAgentflowHome(env), "config", "trust.json");
}

async function writeTrustGrants(
  grantsPath: string,
  grants: Record<string, ConfigTrustStoreEntry>,
): Promise<void> {
  const directory = dirname(grantsPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Atomic replace so a concurrent reader never sees a partial store.
  const temporary = join(
    directory,
    `.trust.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  await Bun.write(temporary, `${JSON.stringify(grants, null, 2)}\n`);
  chmodSync(temporary, 0o600);
  renameSync(temporary, grantsPath);
}
