import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ConfigError } from "./errors";
import { readUtf8 } from "./text";
import type { Profile } from "./types";

export type Env = Record<string, string | undefined>;

export interface EnvReference {
  env: string;
  fallback?: string;
}

export type StringReference = string | EnvReference;

export interface ConfigProfile {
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

export interface CliConfig {
  profiles: Record<string, ConfigProfile>;
  defaultProfile?: StringReference;
  stateDir?: StringReference;
  socket?: StringReference;
  server?: ServerConfig;
  [key: string]: unknown;
}

export interface LoadedConfig {
  config: CliConfig;
  path?: string;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: Env;
  explicitPath?: string;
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

const CONFIG_FILENAMES = ["agentflow.config.json", "agentflow.json"];

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? Bun.env;
  const explicit = options.explicitPath ?? env.AGENTFLOW_CONFIG;
  const path = await findConfigPath({ cwd, env, explicitPath: explicit });
  if (!path) return { config: { profiles: {} } };

  let text: string;
  try {
    text = await readUtf8(Bun.file(path));
  } catch (error) {
    throw new ConfigError(
      `cannot read config ${path}: ${errorMessage(error)}`,
      "pass --config with a readable JSON file",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(
      `invalid JSON in config ${path}: ${errorMessage(error)}`,
    );
  }
  const config = validateConfig(parsed, path);
  return { config, path };
}

export async function findConfigPath(options: {
  cwd?: string;
  env?: Env;
  explicitPath?: string;
}): Promise<string | undefined> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? Bun.env;
  const explicit = options.explicitPath;
  if (explicit !== undefined && explicit.length > 0) {
    const resolved = resolvePath(explicit, cwd, env);
    if (!(await isFile(resolved))) {
      throw new ConfigError(`config file not found: ${resolved}`);
    }
    return resolved;
  }

  for (const filename of CONFIG_FILENAMES) {
    const candidate = resolve(cwd, filename);
    if (await isFile(candidate)) return candidate;
  }

  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : join(home(env), ".config");
  const candidate = resolve(base, "agentflow", "config.json");
  if (await isFile(candidate)) return candidate;
  return undefined;
}

export function validateConfig(value: unknown, source = "<config>"): CliConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`config ${source} must be a JSON object`);
  }
  const input = value as Record<string, unknown>;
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

  const xdg = nonEmpty(env.XDG_STATE_HOME);
  const base = xdg ?? join(home(env), ".local", "state");
  return resolve(base, "agentflow");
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
  if (candidate !== undefined) return resolvePath(candidate, cwd, env);
  return join(resolveStateDir(config, { cwd, env }), "agentflow.sock");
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

export function buildCoreProfiles(
  config: CliConfig,
  env: Env = Bun.env,
): Record<string, Profile> {
  const result: Record<string, Profile> = {};
  for (const id of Object.keys(config.profiles).sort()) {
    const raw = config.profiles[id] as ConfigProfile;
    const settings: Record<string, unknown> = { ...(raw.settings ?? {}) };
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

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isFile();
  } catch {
    return false;
  }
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
