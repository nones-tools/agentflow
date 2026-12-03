import type {
  AgentDefaults,
  AgentFlowModule,
  PlanHandler,
  PresentationConfiguration,
  PresentationSection,
  ProviderAdapter,
  Strategy,
} from "@nones/agentflow-core";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  configValueFromModule,
  configTrustPath,
  discoverConfig,
  fitsSocketPath,
  loadTrustedConfigModule,
  mergeConfigLayers,
  persistedTrustChecks,
  previewConfigPaths,
  readConfigText,
  resolveAgentflowHome,
  shortComplementaryDirectory,
  shortSocketDirectory,
  trustProjectConfig as trustProjectConfigImpl,
  type ConfigDiscoveryPlan,
  type ConfigSource,
  type ConfigTrustCheck as TrustCheck,
  type ProjectConfigTrustOptions,
  type ProjectConfigTrustResult,
} from "./config-discovery";
import { ConfigError } from "./errors";
import type { Profile } from "./types";

export type {
  ConfigDiscoveryPlan,
  ConfigSource,
  ConfigTrustCheck,
  ConfigTrustState,
  ProjectConfigTrustOptions,
  ProjectConfigTrustResult,
} from "./config-discovery";
export {
  discoverConfig,
  previewConfigPaths,
  resolveAgentflowHome,
} from "./config-discovery";

export type Env = Record<string, string | undefined>;

export interface EnvReference {
  env: string;
  fallback?: string;
}

export type StringReference = string | EnvReference;

export interface ConfigProfile {
  skillDirectories?: string[];
  contextFiles?: string[];
  adapter: string;
  endpoint?: StringReference;
  /**
   * Optional non-inlined authentication reference. Passed through as
   * `settings.auth`; credential values are resolved only by the provider's
   * injected resolver, never by the CLI.
   */
  auth?: unknown;
  model?: string;
  settings?: Record<string, unknown>;
  quotaGroup?: string;
  maxConcurrent?: number;
  initialConcurrent?: number;
  startsPerSecond?: number;
  [key: string]: unknown;
}

export interface ServerConfig {
  socket?: StringReference;
  stateDir?: StringReference;
  [key: string]: unknown;
}

export type { AgentDefaults } from "@nones/agentflow-core";

export interface CliConfig {
  providers?: ProviderAdapter[];
  strategies?: Strategy[];
  modules?: AgentFlowModule[];
  handlers?: PlanHandler[];
  moduleCallLimit?: number;
  skillDirectories?: string[];
  contextFiles?: string[];
  /** Defaults applied by the server to every agent at admission. */
  agentDefaults?: AgentDefaults;
  /** Named subagent presets, selected explicitly by `preset` in a script. */
  subagents?: Record<string, AgentDefaults>;
  /**
   * Presentation metadata keyed by strategy ID. Data only; it never changes
   * compilation or execution. A higher layer overrides only the fields it sets,
   * and a `sections` array replaces the earlier array.
   */
  presentationConfiguration?: Record<string, PresentationConfiguration>;
  profiles: Record<string, ConfigProfile>;
  defaultProfile?: StringReference;
  stateDir?: StringReference;
  socket?: StringReference;
  server?: ServerConfig;
  [key: string]: unknown;
}

/**
 * Authoring shape accepted by `defineConfig`. A trusted-handler-only project
 * may omit `profiles` entirely; normalized config always carries an object.
 */
export type CliConfigInput = Omit<CliConfig, "profiles"> & {
  profiles?: Record<string, ConfigProfile>;
};

export interface LoadedConfig {
  config: CliConfig;
  path?: string;
  /** Every file that contributed, weakest first. Absent when none did. */
  sources?: ConfigSource[];
}

export interface ConfigDiscovery {
  plan: ConfigDiscoveryPlan;
  config: CliConfig;
  /** Highest-precedence contributor; equals the 0.1.1 `path` value. */
  path?: string;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: Env;
  explicitPath?: string;
}

/**
 * Extended loader options. Kept separate from `LoadConfigOptions` so existing
 * `typeof loadConfig` injections and compose.ts calls stay unchanged.
 */
export interface LoadConfigDiscoveryOptions extends LoadConfigOptions {
  /** `--config` value; overrides `explicitPath` and `AGENTFLOW_CONFIG`. */
  configFlag?: string;
  /** Trust grants for auto-discovered executable configs. */
  trust?: TrustCheck[];
  /**
   * Persisted grant store to consult (defaults to
   * `<agentflow home>/config/trust.json`). `false` skips it. Ignored when
   * `trust` is supplied explicitly.
   */
  trustStore?: string | false;
}

export interface ResolveDefaultProfileOptions {
  flag?: string;
  env?: Env;
}

export interface PathOptions {
  cwd?: string;
  env?: Env;
  flag?: string;
}

export interface ProfileSummary {
  id: string;
  adapter: string;
  model: string | null;
  endpoint: string | null;
  quotaGroup: string | null;
  maxConcurrent: number | null;
  initialConcurrent: number | null;
  startsPerSecond: number | null;
  default: boolean;
}

export async function loadConfig(
  options: LoadConfigDiscoveryOptions = {},
): Promise<LoadedConfig> {
  const { loaded } = await loadConfigWithDiscovery(options);
  return loaded;
}

/**
 * Full discovery result, including the precedence plan and every source. JSON
 * is read as data; TS/JS executes only when discovery marked it trusted.
 * Callers that need this richer shape opt in explicitly.
 */
export async function loadConfigWithDiscovery(
  options: LoadConfigDiscoveryOptions = {},
): Promise<{ loaded: LoadedConfig; discovery: ConfigDiscovery }> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? Bun.env;
  // `--config` wins; `explicitPath` then falls back to AGENTFLOW_CONFIG so the
  // 0.1.1 contract (explicit option or env) is preserved.
  const configFlag = options.configFlag;
  const configEnv =
    configFlag !== undefined && configFlag.length > 0
      ? undefined
      : (options.explicitPath ?? env.AGENTFLOW_CONFIG);

  const plan = await discoverConfig({
    cwd,
    env,
    ...(configFlag !== undefined ? { configFlag } : {}),
    ...(configEnv !== undefined ? { configEnv } : {}),
    ...(options.trust !== undefined
      ? { trust: options.trust }
      : options.trustStore === false
        ? {}
        : { trust: await persistedTrustChecks(trustStorePath(options, env)) }),
  });

  const layers: { source?: ConfigSource; value: Record<string, unknown> }[] =
    [];
  for (const source of plan.sources) {
    layers.push({ source, value: await readSourceValue(source) });
  }

  const merged = mergeConfigLayers(layers);
  const config = validateConfig(merged, describeSources(plan));
  const loaded: LoadedConfig = { config };
  if (plan.effective) loaded.path = plan.effective.path;
  if (plan.sources.length > 0) loaded.sources = [...plan.sources];
  return {
    loaded,
    discovery: { plan, config, ...(loaded.path ? { path: loaded.path } : {}) },
  };
}

function trustStorePath(options: LoadConfigDiscoveryOptions, env: Env): string {
  return typeof options.trustStore === "string"
    ? options.trustStore
    : configTrustPath(env);
}

async function readSourceValue(
  source: ConfigSource,
): Promise<Record<string, unknown>> {
  if (source.loader === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readConfigText(source.path));
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError(
        `invalid JSON in config ${source.path}: ${errorMessage(error)}`,
      );
    }
    const data = plainObject(parsed, source.path);
    for (const key of ["providers", "strategies", "modules", "handlers"]) {
      if (data[key] !== undefined)
        throw new ConfigError(
          `config ${source.path}: ${key} requires a trusted TS/JS config`,
        );
    }
    return data;
  }

  if (source.trust === "refused") {
    throw new ConfigError(
      `refusing to execute untrusted config ${source.path}`,
      source.reason ?? "run `agentflow config trust` for this exact file",
    );
  }
  // Discovery has already resolved trust: explicit selections are trusted, and
  // auto-discovered modules only when a grant matched their current hash. The
  // loader re-checks grants itself when present.
  const mod = await loadTrustedConfigModule({
    source,
    trust: [],
    allowUntrustedModules: source.trust === "trusted",
  });
  return plainObject(configValueFromModule(mod, source.path), source.path);
}

function plainObject(value: unknown, source: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`config ${source} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function describeSources(plan: ConfigDiscoveryPlan): string {
  if (plan.sources.length === 0) return "<config>";
  return plan.sources.map((source) => source.path).join(" + ");
}

export async function findConfigPath(options: {
  cwd?: string;
  env?: Env;
  explicitPath?: string;
}): Promise<string | undefined> {
  // Path-only: discovery never evaluates config files.
  const plan = await previewConfigPaths({
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? Bun.env,
    ...(options.explicitPath !== undefined
      ? { configEnv: options.explicitPath }
      : {}),
  });
  return plan.effective?.path;
}

export function defineConfig(config: CliConfigInput): CliConfig {
  return { ...config, profiles: config.profiles ?? {} };
}

function checkPathLists(record: Record<string, unknown>, source: string): void {
  for (const key of ["skillDirectories", "contextFiles"]) {
    const value = record[key];
    if (
      value !== undefined &&
      (!Array.isArray(value) ||
        value.some((entry) => typeof entry !== "string" || entry.trim() === ""))
    ) {
      throw new ConfigError(`config ${source}: ${key} must contain paths`);
    }
  }
}

function checkExtensions(
  config: Record<string, unknown>,
  source: string,
): void {
  const methods = {
    providers: ["open", "turn", "send", "cancel", "doctor"],
    strategies: ["compile"],
    modules: [],
    handlers: ["run"],
  } as const;
  for (const [kind, required] of Object.entries(methods)) {
    const entries = config[kind];
    if (entries === undefined) continue;
    if (!Array.isArray(entries))
      throw new ConfigError(`config ${source}: ${kind} must be an array`);
    for (const entry of entries) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        required.some((name) => typeof entry[name] !== "function")
      ) {
        throw new ConfigError(`config ${source}: invalid ${kind} instance`);
      }
      const id = kind === "handlers" ? entry.name : entry.id;
      if (typeof id !== "string" || id.trim() === "")
        throw new ConfigError(
          `config ${source}: missing identity for ${kind} instance`,
        );
    }
  }
  if (
    config.moduleCallLimit !== undefined &&
    (!Number.isSafeInteger(config.moduleCallLimit) ||
      Number(config.moduleCallLimit) < 1)
  ) {
    throw new ConfigError(
      `config ${source}: moduleCallLimit must be a positive integer`,
    );
  }
}

export function validateConfig(value: unknown, source = "<config>"): CliConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`config ${source} must be a JSON object`);
  }
  const input = value as Record<string, unknown>;
  checkPathLists(input, source);
  checkExtensions(input, source);
  const rawProfiles = input.profiles ?? {};
  if (
    !rawProfiles ||
    typeof rawProfiles !== "object" ||
    Array.isArray(rawProfiles)
  ) {
    throw new ConfigError(
      `config ${source}: "profiles" must be an object keyed by profile ID`,
    );
  }

  const profiles: Record<string, ConfigProfile> = {};
  for (const [id, rawProfile] of Object.entries(rawProfiles)) {
    profiles[id] = validateProfile(id, rawProfile, source);
  }

  const agentDefaults =
    input.agentDefaults === undefined
      ? undefined
      : validateAgentDefaultsValue(
          input.agentDefaults,
          "agentDefaults",
          source,
        );
  const subagents =
    input.subagents === undefined
      ? undefined
      : validateSubagents(input.subagents, source);
  const presentationConfiguration =
    input.presentationConfiguration === undefined
      ? undefined
      : validatePresentationConfiguration(
          input.presentationConfiguration,
          source,
        );

  if (
    input.defaultProfile !== undefined &&
    !isStringReference(input.defaultProfile)
  ) {
    throw new ConfigError(
      `config ${source}: "defaultProfile" must be a string or {env, fallback} reference`,
    );
  }
  if (input.stateDir !== undefined && !isStringReference(input.stateDir)) {
    throw new ConfigError(
      `config ${source}: "stateDir" must be a string or env reference`,
    );
  }
  if (input.socket !== undefined && !isStringReference(input.socket)) {
    throw new ConfigError(
      `config ${source}: "socket" must be a string or env reference`,
    );
  }

  let server: ServerConfig | undefined;
  if (input.server !== undefined) {
    if (
      !input.server ||
      typeof input.server !== "object" ||
      Array.isArray(input.server)
    ) {
      throw new ConfigError(`config ${source}: "server" must be an object`);
    }
    const rawServer = input.server as Record<string, unknown>;
    if (
      rawServer.socket !== undefined &&
      !isStringReference(rawServer.socket)
    ) {
      throw new ConfigError(
        `config ${source}: "server.socket" must be a string or env reference`,
      );
    }
    if (
      rawServer.stateDir !== undefined &&
      !isStringReference(rawServer.stateDir)
    ) {
      throw new ConfigError(
        `config ${source}: "server.stateDir" must be a string or env reference`,
      );
    }
    server = rawServer as ServerConfig;
  }

  return {
    ...(input as CliConfig),
    ...(agentDefaults === undefined ? {} : { agentDefaults }),
    ...(subagents === undefined ? {} : { subagents }),
    ...(presentationConfiguration === undefined
      ? {}
      : { presentationConfiguration }),
    profiles,
    ...(server ? { server } : {}),
  };
}

function validateProfile(
  id: string,
  value: unknown,
  source: string,
): ConfigProfile {
  if (id.trim().length === 0) {
    throw new ConfigError(`config ${source}: profile IDs must be non-empty`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      `config ${source}: profile "${id}" must be an object`,
    );
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.adapter !== "string" || raw.adapter.trim().length === 0) {
    throw new ConfigError(
      `config ${source}: profile "${id}" needs a non-empty "adapter"`,
    );
  }
  if (raw.endpoint !== undefined && !isStringReference(raw.endpoint)) {
    throw new ConfigError(
      `config ${source}: profile "${id}" endpoint must be a string or env reference`,
    );
  }
  if (raw.settings !== undefined) {
    if (
      !raw.settings ||
      typeof raw.settings !== "object" ||
      Array.isArray(raw.settings)
    ) {
      throw new ConfigError(
        `config ${source}: profile "${id}" settings must be an object`,
      );
    }
  }
  for (const field of ["maxConcurrent", "initialConcurrent"] as const) {
    const number = raw[field];
    if (
      number !== undefined &&
      (!Number.isInteger(number) || (number as number) < 1)
    ) {
      throw new ConfigError(
        `config ${source}: profile "${id}" ${field} must be an integer >= 1`,
      );
    }
  }
  if (
    raw.startsPerSecond !== undefined &&
    (typeof raw.startsPerSecond !== "number" ||
      !Number.isFinite(raw.startsPerSecond) ||
      raw.startsPerSecond <= 0)
  ) {
    throw new ConfigError(
      `config ${source}: profile "${id}" startsPerSecond must be > 0`,
    );
  }
  return raw as ConfigProfile;
}

const AGENT_DEFAULT_FIELDS: ReadonlySet<string> = new Set([
  "profile",
  "model",
  "settings",
]);

function validateAgentDefaultsValue(
  value: unknown,
  path: string,
  source: string,
): AgentDefaults {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`config ${source}: ${path} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!AGENT_DEFAULT_FIELDS.has(key)) {
      throw new ConfigError(
        `config ${source}: ${path}.${key} is not a supported agent default field`,
      );
    }
  }
  for (const field of ["profile", "model"] as const) {
    const entry = raw[field];
    if (
      entry !== undefined &&
      (typeof entry !== "string" || entry.trim() === "")
    ) {
      throw new ConfigError(
        `config ${source}: ${path}.${field} must be a non-empty string`,
      );
    }
  }
  let settings: Record<string, unknown> | undefined;
  if (raw.settings !== undefined) {
    if (
      !raw.settings ||
      typeof raw.settings !== "object" ||
      Array.isArray(raw.settings)
    ) {
      throw new ConfigError(
        `config ${source}: ${path}.settings must be an object`,
      );
    }
    settings = raw.settings as Record<string, unknown>;
    for (const key of ["skillDirectories", "contextFiles"] as const) {
      const paths = settings[key];
      if (
        paths !== undefined &&
        (!Array.isArray(paths) ||
          paths.some(
            (entry) => typeof entry !== "string" || entry.trim() === "",
          ))
      ) {
        throw new ConfigError(
          `config ${source}: ${path}.settings.${key} must contain paths`,
        );
      }
    }
  }
  return {
    ...(typeof raw.profile === "string" ? { profile: raw.profile } : {}),
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(settings === undefined ? {} : { settings }),
  };
}

function validateSubagents(
  value: unknown,
  source: string,
): Record<string, AgentDefaults> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      `config ${source}: "subagents" must be an object keyed by preset name`,
    );
  }
  const result: Record<string, AgentDefaults> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (name.trim() === "") {
      throw new ConfigError(
        `config ${source}: "subagents" preset names must be non-empty`,
      );
    }
    if (name === "__proto__") {
      throw new ConfigError(
        `config ${source}: "subagents" preset name ${name} is not valid`,
      );
    }
    result[name] = validateAgentDefaultsValue(raw, `subagents.${name}`, source);
  }
  return result;
}

const PRESENTATION_LAYOUTS: ReadonlySet<string> = new Set([
  "workflow",
  "agents",
  "goals",
]);

const PRESENTATION_SECTION_KINDS: ReadonlySet<string> = new Set([
  "overview",
  "timeline",
  "agents",
  "goals",
  "tasks",
  "activity",
  "diagnostics",
  "artifacts",
  "module",
]);

const PRESENTATION_ENTRY_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "layout",
  "sections",
]);

const PRESENTATION_SECTION_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "title",
  "kind",
  "module",
]);

/**
 * Validate the per-strategy presentation map as data. The contract is
 * intentionally small: unknown fields are rejected so a typo cannot silently
 * change what the UI resolves.
 */
function validatePresentationConfiguration(
  value: unknown,
  source: string,
): Record<string, PresentationConfiguration> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      `config ${source}: "presentationConfiguration" must be an object keyed by strategy ID`,
    );
  }
  const result: Record<string, PresentationConfiguration> = {};
  for (const [strategyId, raw] of Object.entries(value)) {
    if (strategyId.trim() === "") {
      throw new ConfigError(
        `config ${source}: "presentationConfiguration" strategy IDs must be non-empty`,
      );
    }
    if (strategyId === "__proto__") {
      throw new ConfigError(
        `config ${source}: "presentationConfiguration" strategy ID ${strategyId} is not valid`,
      );
    }
    result[strategyId] = validatePresentationEntry(
      raw,
      `presentationConfiguration.${strategyId}`,
      source,
    );
  }
  return result;
}

function validatePresentationEntry(
  value: unknown,
  path: string,
  source: string,
): PresentationConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`config ${source}: ${path} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!PRESENTATION_ENTRY_FIELDS.has(key)) {
      throw new ConfigError(
        `config ${source}: ${path}.${key} is not a supported presentation field`,
      );
    }
  }
  if (
    raw.title !== undefined &&
    (typeof raw.title !== "string" || raw.title.trim() === "")
  ) {
    throw new ConfigError(
      `config ${source}: ${path}.title must be a non-empty string`,
    );
  }
  if (
    raw.layout !== undefined &&
    (typeof raw.layout !== "string" || !PRESENTATION_LAYOUTS.has(raw.layout))
  ) {
    throw new ConfigError(
      `config ${source}: ${path}.layout must be "workflow", "agents" or "goals"`,
    );
  }
  let sections: PresentationConfiguration["sections"];
  if (raw.sections !== undefined) {
    if (!Array.isArray(raw.sections)) {
      throw new ConfigError(
        `config ${source}: ${path}.sections must be an array`,
      );
    }
    sections = raw.sections.map((section, index) =>
      validatePresentationSection(
        section,
        `${path}.sections[${index}]`,
        source,
      ),
    );
    if (new Set(sections.map(({ id }) => id)).size !== sections.length) {
      throw new ConfigError(
        `config ${source}: ${path}.sections must have unique IDs`,
      );
    }
  }
  return {
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.layout === "string"
      ? { layout: raw.layout as PresentationConfiguration["layout"] }
      : {}),
    ...(sections === undefined ? {} : { sections }),
  };
}

function validatePresentationSection(
  value: unknown,
  path: string,
  source: string,
): PresentationSection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`config ${source}: ${path} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!PRESENTATION_SECTION_FIELDS.has(key)) {
      throw new ConfigError(
        `config ${source}: ${path}.${key} is not a supported section field`,
      );
    }
  }
  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    throw new ConfigError(
      `config ${source}: ${path}.id must be a non-empty string`,
    );
  }
  if (typeof raw.title !== "string" || raw.title.trim() === "") {
    throw new ConfigError(
      `config ${source}: ${path}.title must be a non-empty string`,
    );
  }
  if (
    typeof raw.kind !== "string" ||
    !PRESENTATION_SECTION_KINDS.has(raw.kind)
  ) {
    throw new ConfigError(
      `config ${source}: ${path}.kind is not a supported section kind`,
    );
  }
  if (
    (raw.kind === "module" || raw.module !== undefined) &&
    (typeof raw.module !== "string" || raw.module.trim() === "")
  ) {
    throw new ConfigError(
      `config ${source}: ${path}.module must be a non-empty string`,
    );
  }
  return {
    id: raw.id,
    title: raw.title,
    kind: raw.kind as PresentationSection["kind"],
    ...(typeof raw.module === "string" ? { module: raw.module } : {}),
  };
}

export function resolveStringReference(
  value: StringReference | undefined,
  env: Env,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    if (value.startsWith("env:")) return nonEmpty(env[value.slice(4)]);
    if (value.startsWith("$") && value.length > 1)
      return nonEmpty(env[value.slice(1)]);
    return value;
  }
  if (value && typeof value === "object" && typeof value.env === "string") {
    return nonEmpty(env[value.env]) ?? value.fallback;
  }
  return undefined;
}

export function resolveDefaultProfile(
  config: CliConfig,
  options: ResolveDefaultProfileOptions = {},
): string | undefined {
  const env = options.env ?? Bun.env;
  const configuredIds = Object.keys(config.profiles);
  let selected: string | undefined;

  if (options.flag !== undefined) {
    selected = options.flag;
  } else if (nonEmpty(env.AGENTFLOW_PROFILE)) {
    selected = nonEmpty(env.AGENTFLOW_PROFILE);
  } else {
    selected = resolveStringReference(config.defaultProfile, env);
    if (selected === undefined && configuredIds.length === 1) {
      selected = configuredIds[0];
    }
  }

  if (
    selected !== undefined &&
    configuredIds.length > 0 &&
    !config.profiles[selected]
  ) {
    throw new ConfigError(
      `profile "${selected}" is not configured`,
      `configured profiles: ${configuredIds.slice().sort().join(", ")}`,
    );
  }
  if (selected !== undefined && configuredIds.length === 0) {
    throw new ConfigError(
      `profile "${selected}" is not configured`,
      "add a profiles entry to the config or omit --profile",
    );
  }
  return selected;
}

export function resolveStateDir(
  config: CliConfig,
  options: PathOptions = {},
): string {
  const env = options.env ?? Bun.env;
  const cwd = options.cwd ?? process.cwd();
  const fromFlag = options.flag;
  const candidate =
    fromFlag ??
    nonEmpty(env.AGENTFLOW_STATE_DIR) ??
    resolveStringReference(config.server?.stateDir, env) ??
    resolveStringReference(config.stateDir, env);
  if (candidate !== undefined) return resolvePath(candidate, cwd, env);

  // Default data root: the single global agentflow home, never XDG state.
  return resolveAgentflowHome(env);
}

export function resolveSocketPath(
  config: CliConfig,
  options: PathOptions = {},
): string {
  const env = options.env ?? Bun.env;
  const cwd = options.cwd ?? process.cwd();
  const candidate =
    options.flag ??
    nonEmpty(env.AGENTFLOW_SOCKET) ??
    resolveStringReference(config.server?.socket, env) ??
    resolveStringReference(config.socket, env);
  if (candidate !== undefined) {
    const path = resolvePath(candidate, cwd, env);
    // Precedence, not the source, decides the check: a flag may name any
    // socket, while an environment/socket option must stay usable.
    if (!isExplicitSocketOption(options.flag, env)) {
      assertShortSocketPath(path);
    }
    return path;
  }
  return defaultSocketPath(resolveStateDir(config, { cwd, env }), env);
}

/** True when the user explicitly chose a socket, bypassing the length guard. */
function isExplicitSocketOption(flag: string | undefined, env: Env): boolean {
  return flag !== undefined || nonEmpty(env.AGENTFLOW_SOCKET) !== undefined;
}

/**
 * The default socket lives inside `<state>/runtime/`. When that path is too
 * long for a Unix socket, fall back to a short directory under a temp root that
 * is derived from the state root and uid and owned by this user only. An
 * overlong fallback fails clearly and points at the explicit `--socket` flag.
 */
export function defaultSocketPath(
  stateDir: string,
  env: Env = Bun.env,
): string {
  const primary = join(resolve(stateDir), "runtime", "agentflow.sock");
  if (fitsSocketPath(primary)) return primary;
  const fallback = join(
    shortSocketDirectory(resolve(stateDir), env),
    "agentflow.sock",
  );
  if (fitsSocketPath(fallback)) return fallback;
  throw new ConfigError(
    `socket path is too long (${new TextEncoder().encode(fallback).length} bytes)`,
    "pass --socket or AGENTFLOW_SOCKET with a shorter path",
  );
}

export function assertShortSocketPath(path: string): void {
  const byteLength = new TextEncoder().encode(path).length;
  if (byteLength > 100) {
    throw new ConfigError(
      `socket path is ${byteLength} bytes; Unix sockets must be at most 100 bytes`,
      "use --socket with a shorter path",
    );
  }
}

/**
 * Authorize an executable project config (`agentflow config trust`). Persisted
 * grants live in `<agentflow home>/config/trust.json` and re-apply on later
 * runs; `explicit` authorizes only the current invocation.
 */
export async function trustProjectConfig(
  path: string,
  options: ProjectConfigTrustOptions & { env?: Env } = {},
): Promise<ProjectConfigTrustResult> {
  const { env, ...rest } = options;
  const resolved = resolvePath(path, process.cwd(), env ?? Bun.env);
  return trustProjectConfigImpl(resolved, {
    ...rest,
    grantsPath: rest.grantsPath ?? configTrustPath(env ?? Bun.env),
  });
}

export function buildCoreProfiles(
  config: CliConfig,
  env: Env = Bun.env,
): Record<string, Profile> {
  const result: Record<string, Profile> = {};
  for (const id of Object.keys(config.profiles).sort()) {
    const raw = config.profiles[id] as ConfigProfile;
    const settings: Record<string, unknown> = { ...(raw.settings ?? {}) };
    for (const key of ["skillDirectories", "contextFiles"] as const) {
      const paths = raw[key] ?? settings[key] ?? config[key];
      if (paths !== undefined) {
        checkPathLists({ [key]: paths }, `profile ${id}`);
        settings[key] = paths;
      }
    }
    const endpoint = resolveStringReference(raw.endpoint, env);
    if (endpoint !== undefined && settings.endpoint === undefined) {
      settings.endpoint = endpoint;
    }
    if (raw.auth !== undefined && settings.auth === undefined) {
      settings.auth = raw.auth;
    }

    const profile: Profile = {
      id,
      adapter: raw.adapter,
      settings,
    };
    if (raw.model !== undefined) profile.model = raw.model;
    if (raw.quotaGroup !== undefined) profile.quotaGroup = raw.quotaGroup;
    if (raw.maxConcurrent !== undefined)
      profile.maxConcurrent = raw.maxConcurrent;
    if (raw.initialConcurrent !== undefined)
      profile.initialConcurrent = raw.initialConcurrent;
    if (raw.startsPerSecond !== undefined)
      profile.startsPerSecond = raw.startsPerSecond;
    result[id] = profile;
  }
  return result;
}

export function profileSummaries(
  config: CliConfig,
  defaultProfile: string | undefined,
  env: Env = Bun.env,
): ProfileSummary[] {
  return Object.keys(config.profiles)
    .sort()
    .map((id) => {
      const profile = config.profiles[id] as ConfigProfile;
      const settings = profile.settings ?? {};
      const endpoint =
        resolveStringReference(profile.endpoint, env) ??
        asString(settings.endpoint);
      const model = profile.model ?? asString(settings.model);
      return {
        id,
        adapter: profile.adapter,
        model: model ?? null,
        endpoint: redactEndpoint(endpoint),
        quotaGroup: profile.quotaGroup ?? null,
        maxConcurrent: profile.maxConcurrent ?? null,
        initialConcurrent: profile.initialConcurrent ?? null,
        startsPerSecond: profile.startsPerSecond ?? null,
        default: id === defaultProfile,
      };
    });
}

export function redactEndpoint(endpoint: string | undefined): string | null {
  if (endpoint === undefined || endpoint.length === 0) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.origin;
    }
    // Non-HTTP URL forms (for example a local pipe/socket reference) are
    // returned only when they do not contain user info or query/fragment data.
    if (url.username || url.password || url.search || url.hash)
      return "<redacted>";
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    if (
      endpoint.includes("@") ||
      endpoint.includes("?") ||
      endpoint.includes("#")
    ) {
      return "<redacted>";
    }
    return endpoint;
  }
}

export function expandHome(path: string, env: Env = Bun.env): string {
  if (path === "~") return home(env);
  if (path.startsWith("~/")) return join(home(env), path.slice(2));
  return path;
}

function resolvePath(path: string, cwd: string, env: Env): string {
  const expanded = expandHome(path, env);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function home(env: Env): string {
  return nonEmpty(env.HOME) ?? homedir();
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isStringReference(value: unknown): value is StringReference {
  if (typeof value === "string") return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return (
    typeof raw.env === "string" &&
    (raw.fallback === undefined || typeof raw.fallback === "string")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Exposed for diagnostics/tests; never prints file contents. */
export function configBaseDirectory(
  path: string | undefined,
): string | undefined {
  return path ? dirname(path) : undefined;
}
