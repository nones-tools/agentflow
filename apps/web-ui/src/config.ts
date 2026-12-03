import { join, resolve } from "node:path";
import {
  ConfigError,
  loadConfig as loadCliConfig,
  resolveSocketPath,
  resolveStateDir,
  type CliConfig,
  type Env,
  type LoadedConfig,
} from "@nones/agentflow";
import type { PresentationSection } from "@nones/agentflow-core";
import { sanitizeConfiguration } from "./presentation";
import type { LoadConfigLike, WebUiModule } from "./types";

export interface WebUiConfig {
  config: CliConfig;
  loaded: LoadedConfig;
  projectDir: string;
  stateDir: string;
  socketPath?: string;
  databasePath: string;
  modules: readonly WebUiModule[];
}

export interface LoadWebUiConfigOptions {
  projectDir?: string;
  cwd?: string;
  configPath?: string;
  env?: Env;
  loadConfig?: LoadConfigLike;
}

/**
 * Load the same trusted AgentFlow configuration the CLI and daemon use. JSON is
 * read as data; TS/JS executes only through the CLI trust loader. No browser
 * request participates in this path.
 */
export async function loadWebUiConfig(
  options: LoadWebUiConfigOptions = {},
): Promise<WebUiConfig> {
  const projectDir = resolve(
    options.projectDir ?? options.cwd ?? process.cwd(),
  );
  const env = options.env ?? Bun.env;
  const loader: LoadConfigLike = options.loadConfig ?? loadCliConfig;
  const loaded = await loader({
    cwd: projectDir,
    env,
    ...(options.configPath === undefined || options.configPath === ""
      ? {}
      : { explicitPath: options.configPath }),
  });
  const stateDir = resolveStateDir(loaded.config, { cwd: projectDir, env });
  let socketPath: string | undefined;
  try {
    socketPath = resolveSocketPath(loaded.config, { cwd: projectDir, env });
  } catch {
    // A too-long socket path only disables the optional daemon liveness probe.
    socketPath = undefined;
  }
  return {
    config: loaded.config,
    loaded,
    projectDir,
    stateDir,
    ...(socketPath === undefined ? {} : { socketPath }),
    databasePath: join(stateDir, "state.db"),
    modules: extractWebUiModules(loaded.config),
  };
}

/**
 * Read `ui.modules` from an already trusted configuration. Values are live
 * objects supplied by that config; this package never imports a module from a
 * path or URL selected at request time.
 */
export function extractWebUiModules(config: CliConfig): readonly WebUiModule[] {
  const ui = (config as Record<string, unknown>).ui;
  if (ui === undefined) return [];
  if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
    throw new ConfigError('config "ui" must be an object');
  }
  const modules = (ui as Record<string, unknown>).modules;
  if (modules === undefined) return [];
  if (!Array.isArray(modules)) {
    throw new ConfigError('config "ui.modules" must be an array');
  }

  const result: WebUiModule[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of modules.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ConfigError(`config "ui.modules[${index}]" must be an object`);
    }
    const raw = entry as Record<string, unknown>;
    if (typeof raw.id !== "string" || raw.id.trim() === "") {
      throw new ConfigError(
        `config "ui.modules[${index}].id" must be a non-empty string`,
      );
    }
    const id = raw.id.trim();
    if (id.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      throw new ConfigError(
        `config "ui.modules[${index}].id" must use letters, digits, dot, underscore or dash`,
      );
    }
    if (ids.has(id)) {
      throw new ConfigError(`config "ui.modules" declares duplicate id ${id}`);
    }
    if (typeof raw.title !== "string" || raw.title.trim() === "") {
      throw new ConfigError(
        `config "ui.modules[${index}].title" must be a non-empty string`,
      );
    }
    if (typeof raw.load !== "function") {
      throw new ConfigError(
        `config "ui.modules[${index}].load" must be a function`,
      );
    }
    const section = sanitizeSection(raw.section, index);
    ids.add(id);
    result.push({
      id,
      title: raw.title.trim().slice(0, 120),
      ...(section === undefined ? {} : { section }),
      load: raw.load as WebUiModule["load"],
    });
  }
  return result;
}

function sanitizeSection(
  value: unknown,
  index: number,
): PresentationSection | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      `config "ui.modules[${index}].section" must be an object`,
    );
  }
  const sanitized = sanitizeConfiguration({ sections: [value] });
  const section = sanitized?.sections?.[0];
  if (section === undefined) {
    throw new ConfigError(
      `config "ui.modules[${index}].section" must declare id, title and a supported kind`,
    );
  }
  return section;
}
