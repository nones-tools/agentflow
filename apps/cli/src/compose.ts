import {
  assertShortSocketPath,
  buildCoreProfiles,
  loadConfig,
  resolveDefaultProfile,
  resolveSocketPath,
  resolveStateDir,
  type CliConfig,
  type Env,
} from "./config";
import { CliError, ConfigError, ProviderError } from "./errors";
import type { AgentFlowModule } from "@nones/agentflow-core";
import type { Profile } from "./types";

export interface ComposeOptions {
  config?: CliConfig;
  configPath?: string;
  cwd?: string;
  env?: Env;
  profile?: string;
  socketPath?: string;
  stateDir?: string;
  /**
   * Trusted opt-in server modules. Omitted means no module instructions,
   * permissions, tools or prompt overhead for ordinary agents.
   */
  modules?: AgentFlowModule[];
  /** Optional lifetime module calls per agent; omitted means unlimited. */
  moduleCallLimit?: number;
}

export interface ProviderComposition {
  profiles: Record<string, Profile>;
  adapters: Map<string, Record<string, unknown>>;
  defaultProfile: string;
  config: CliConfig;
  configPath?: string;
}

export interface ServerHandle {
  socketPath: string;
  stateDir: string;
  defaultProfile: string;
  adapterIds: string[];
  /** Core's ServeHandle; the CLI owns shutdown of this handle. */
  server: unknown;
  close: () => Promise<void>;
}

export interface AdapterCompositionOptions {
  env?: Env;
}

export async function startServer(
  options: ComposeOptions = {},
): Promise<ServerHandle> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? Bun.env;
  const loaded = options.config
    ? { config: options.config, path: options.configPath }
    : await loadConfig({ cwd, env, explicitPath: options.configPath });

  const defaultProfile = resolveDefaultProfile(loaded.config, {
    flag: options.profile,
    env,
  });
  if (defaultProfile === undefined) {
    throw new ConfigError(
      "serve needs a default profile",
      "set defaultProfile, AGENTFLOW_PROFILE, or pass --profile",
    );
  }

  const profiles = buildCoreProfiles(loaded.config, env);
  const adapterIds = [
    ...new Set(Object.values(profiles).map((profile) => profile.adapter)),
  ].sort();
  if (adapterIds.length === 0) {
    throw new ConfigError("serve needs at least one configured profile");
  }

  const adapters = await createAdapters(adapterIds, { env });
  const strategies = await createStrategies();
  const core = await importCore();

  const stateDir = resolveStateDir(loaded.config, {
    cwd,
    env,
    flag: options.stateDir,
  });
  const socketPath = resolveSocketPath(loaded.config, {
    cwd,
    env,
    flag: options.socketPath,
  });
  assertShortSocketPath(socketPath);

  if (typeof core.serve !== "function") {
    throw new CliError("@nones/agentflow-core does not export serve");
  }

  // Core's serve() composes its own engine from these inputs and resolves only
  // after the Unix socket is listening. Do not construct a second engine.
  const resolvedProfiles = Object.keys(profiles)
    .sort()
    .map((id) => profiles[id] as Profile);
  const server = await core.serve({
    stateDir,
    socketPath,
    profiles: resolvedProfiles,
    defaultProfile,
    adapters: [...adapters.values()],
    strategies,
    ...(options.modules === undefined ? {} : { modules: options.modules }),
    ...(options.moduleCallLimit === undefined
      ? {}
      : { moduleCallLimit: options.moduleCallLimit }),
  });

  if (!server || typeof server !== "object") {
    throw new CliError("@nones/agentflow-core serve returned no server handle");
  }
  const handle = server as { socketPath?: unknown; close?: unknown };
  if (typeof handle.close !== "function") {
    throw new CliError(
      "@nones/agentflow-core serve handle does not expose close()",
    );
  }
  const close = handle.close as () => Promise<void>;
  return {
    socketPath:
      typeof handle.socketPath === "string" ? handle.socketPath : socketPath,
    stateDir,
    defaultProfile,
    adapterIds,
    server,
    close: () => close.call(server),
  };
}

export async function composeProviders(
  options: ComposeOptions = {},
): Promise<ProviderComposition> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? Bun.env;
  const loaded = options.config
    ? { config: options.config, path: options.configPath }
    : await loadConfig({ cwd, env, explicitPath: options.configPath });
  const defaultProfile = resolveDefaultProfile(loaded.config, {
    flag: options.profile,
    env,
  });
  const profiles = buildCoreProfiles(loaded.config, env);
  const adapterIds = [
    ...new Set(Object.values(profiles).map((profile) => profile.adapter)),
  ].sort();
  const adapters = await createAdapters(adapterIds, { env });
  return {
    profiles,
    adapters,
    defaultProfile: defaultProfile ?? "",
    config: loaded.config,
    ...(loaded.path ? { configPath: loaded.path } : {}),
  };
}

export async function createAdapters(
  adapterIds: readonly string[],
  options: AdapterCompositionOptions = {},
): Promise<Map<string, Record<string, unknown>>> {
  const unsupported = adapterIds.find((id) => id !== "opencode");
  if (unsupported !== undefined) {
    throw new ProviderError(
      `unsupported provider adapter "${unsupported}"`,
      'select the "opencode" adapter',
    );
  }
  const env = options.env ?? Bun.env;
  let provider: Record<string, unknown>;
  try {
    provider = (await import("@nones/agentflow-opencode")) as Record<
      string,
      unknown
    >;
  } catch (error) {
    throw new ProviderError(
      `@nones/agentflow-opencode is not available: ${message(error)}`,
      "install workspace packages with bun install",
    );
  }
  const createOpenCodeAdapter = provider.createOpenCodeAdapter;
  if (typeof createOpenCodeAdapter !== "function") {
    throw new ProviderError(
      "@nones/agentflow-opencode does not export createOpenCodeAdapter",
    );
  }

  const adapters = new Map<string, Record<string, unknown>>();
  for (const id of adapterIds) {
    try {
      const adapter = await createOpenCodeAdapter({
        id,
        // The provider only sees the reference. The CLI resolves explicit
        // `env:NAME`/`$NAME` references from the injected environment and
        // never prints or inventories the value. A header reference may carry
        // a complete `Basic ...` Authorization value from the environment.
        resolveCredential: (ref: unknown) =>
          resolveCredentialReference(ref, env),
      });
      if (!adapter || typeof adapter !== "object") {
        throw new Error("factory returned no adapter");
      }
      adapters.set(id, adapter as Record<string, unknown>);
    } catch (error) {
      throw new ProviderError(
        `cannot create OpenCode adapter "${id}": ${message(error)}`,
      );
    }
  }
  return adapters;
}

/**
 * Resolve only explicit environment references. Never read credential files,
 * never log the value, and never fall back to an unrelated ambient variable for
 * an arbitrary reference.
 */
export function resolveCredentialReference(
  ref: unknown,
  env: Env = Bun.env,
): string | undefined {
  if (typeof ref !== "string") return undefined;
  const value = ref.trim();
  if (value.length === 0) return undefined;
  let name: string;
  if (value.startsWith("env:")) name = value.slice(4);
  else if (value.startsWith("$") && value.length > 1) name = value.slice(1);
  else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) name = value;
  else return undefined;
  const resolved = env[name];
  return resolved !== undefined && resolved.length > 0 ? resolved : undefined;
}

export async function createStrategies(): Promise<Record<string, unknown>[]> {
  const modules = await Promise.all([
    importStrategy("@nones/agentflow-strategy-agent", "agentStrategy"),
    importStrategy("@nones/agentflow-strategy-workflow", "workflowStrategy"),
    importStrategy("@nones/agentflow-strategy-goal", "goalStrategy"),
  ]);
  return modules;
}

async function importStrategy(
  specifier: string,
  exportName: "agentStrategy" | "workflowStrategy" | "goalStrategy",
): Promise<Record<string, unknown>> {
  let module: Record<string, unknown>;
  try {
    module = (await import(specifier)) as Record<string, unknown>;
  } catch (error) {
    throw new CliError(`${specifier} is not available: ${message(error)}`, {
      code: "RUNTIME",
      hint: "install workspace packages with bun install",
    });
  }
  const strategy = module[exportName];
  if (!strategy || typeof strategy !== "object") {
    throw new CliError(`${specifier} does not export ${exportName}`, {
      code: "RUNTIME",
    });
  }
  return strategy as Record<string, unknown>;
}

export async function importCore(): Promise<Record<string, unknown>> {
  try {
    return (await import("@nones/agentflow-core")) as Record<string, unknown>;
  } catch (error) {
    throw new CliError(
      `@nones/agentflow-core is not available: ${message(error)}`,
      {
        code: "RUNTIME",
        hint: "install workspace packages with bun install",
      },
    );
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
