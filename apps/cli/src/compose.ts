import { join } from "node:path";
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
import type {
  AgentFlowModule,
  PlanHandler,
  ProviderAdapter,
  Strategy,
} from "@nones/agentflow-core";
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
  providers?: ProviderAdapter[];
  strategies?: Strategy[];
  handlers?: PlanHandler[];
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
  /**
   * Bounded graceful drain of the embedded core handle. Reports the same
   * drain outcome as the RPC surface; used by `restart` and by signals.
   */
  drain?: (options?: { graceMs?: number }) => Promise<unknown>;
}

/** `daemon.lock` path core writes while one daemon owns the state directory. */
export function daemonLockPath(stateDir: string): string {
  return join(stateDir, "daemon.lock");
}

/**
 * Wait until `<stateDir>/daemon.lock` is gone. A replacement generation must
 * never start while the previous daemon still owns the state directory.
 */
export async function waitForLockRelease(
  stateDir: string,
  options: { timeoutMs: number } & StabilizationRuntime,
): Promise<boolean> {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const path = daemonLockPath(stateDir);
  const deadline = now() + Math.max(0, options.timeoutMs);
  for (;;) {
    if (!(await Bun.file(path).exists())) return true;
    if (now() >= deadline) return false;
    await sleep(Math.min(50, Math.max(1, deadline - now())));
  }
}

export interface StabilizationRuntime {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface AdapterCompositionOptions {
  env?: Env;
  providers?: readonly ProviderAdapter[];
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

  const providers = [
    ...(loaded.config.providers ?? []),
    ...(options.providers ?? []),
  ];
  const adapters = await createAdapters(adapterIds, { env, providers });
  const strategies = await createStrategies([
    ...(loaded.config.strategies ?? []),
    ...(options.strategies ?? []),
  ]);
  const handlers = options.handlers ?? loaded.config.handlers;
  const modules = options.modules ?? loaded.config.modules;
  const moduleCallLimit =
    options.moduleCallLimit ?? loaded.config.moduleCallLimit;
  const agentDefaults = loaded.config.agentDefaults;
  const subagents = loaded.config.subagents;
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
    ...(handlers === undefined ? {} : { handlers }),
    ...(modules === undefined ? {} : { modules }),
    ...(moduleCallLimit === undefined ? {} : { moduleCallLimit }),
    ...(agentDefaults === undefined ? {} : { agentDefaults }),
    ...(subagents === undefined ? {} : { subagents }),
  });

  if (!server || typeof server !== "object") {
    throw new CliError("@nones/agentflow-core serve returned no server handle");
  }
  const handle = server as {
    socketPath?: unknown;
    close?: unknown;
    drain?: unknown;
  };
  if (typeof handle.close !== "function") {
    throw new CliError(
      "@nones/agentflow-core serve handle does not expose close()",
    );
  }
  const close = handle.close as () => Promise<void>;
  const drain =
    typeof handle.drain === "function"
      ? (handle.drain as (options?: { graceMs?: number }) => Promise<unknown>)
      : undefined;
  return {
    socketPath:
      typeof handle.socketPath === "string" ? handle.socketPath : socketPath,
    stateDir,
    defaultProfile,
    adapterIds,
    server,
    close: () => close.call(server),
    ...(drain === undefined
      ? {}
      : {
          drain: (options?: { graceMs?: number }) =>
            drain.call(server, options ?? {}),
        }),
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
  const providers = [
    ...(loaded.config.providers ?? []),
    ...(options.providers ?? []),
  ];
  const adapters = await createAdapters(adapterIds, { env, providers });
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
  const configured = new Map(
    (options.providers ?? []).map((adapter) => [adapter.id, adapter]),
  );
  const env = options.env ?? Bun.env;
  const adapters = new Map<string, Record<string, unknown>>();
  for (const id of adapterIds) {
    const instance = configured.get(id);
    if (instance !== undefined) {
      adapters.set(id, instance as unknown as Record<string, unknown>);
      continue;
    }
    const specifier =
      id === "opencode"
        ? "@nones/agentflow-opencode"
        : id === "codex"
          ? "@nones/agentflow-codex"
          : undefined;
    if (specifier === undefined) {
      throw new ProviderError(
        `unsupported provider adapter "${id}"`,
        "configure a provider instance or select opencode or codex",
      );
    }
    const exportName =
      id === "opencode" ? "createOpenCodeAdapter" : "createCodexAdapter";
    try {
      const provider: Record<string, unknown> = await import(specifier);
      const create = provider[exportName];
      if (typeof create !== "function")
        throw new Error(`${specifier} does not export ${exportName}`);
      const adapter = create({
        id,
        resolveCredential: (ref: unknown) =>
          resolveCredentialReference(ref, env),
      });
      if (!adapter || typeof adapter !== "object")
        throw new Error("factory returned no adapter");
      adapters.set(id, adapter as Record<string, unknown>);
    } catch (error) {
      throw new ProviderError(
        `cannot create adapter "${id}": ${message(error)}`,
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

export async function createStrategies(
  configured: readonly Strategy[] = [],
): Promise<Record<string, unknown>[]> {
  const modules = await Promise.all([
    importStrategy("@nones/agentflow-strategy-agent", "agentStrategy"),
    importStrategy("@nones/agentflow-strategy-workflow", "workflowStrategy"),
    importStrategy("@nones/agentflow-strategy-goal", "goalStrategy"),
  ]);
  const strategies = new Map(
    modules.map((strategy) => [strategy.id, strategy]),
  );
  for (const strategy of configured) {
    strategies.set(strategy.id, strategy as unknown as Record<string, unknown>);
  }
  return [...strategies.values()];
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
