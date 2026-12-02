import { extname, isAbsolute, resolve } from "node:path";
import { CliError, NotFoundError, UsageError } from "./errors";
import { cacheScript, type ScriptCacheEntry } from "./script-cache";
import type { FlowFacade, LoadedScript } from "./types";

const SCRIPT_EXTENSIONS = new Set([
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);

export interface LoadScriptOptions {
  /** Override the agentflow home used for the source snapshot. */
  home?: string;
  /** Environment used only to locate the default agentflow home. */
  env?: Record<string, string | undefined>;
}

/**
 * A loaded script plus the snapshot taken before it ran. The snapshot is the
 * exact source a retained run executed; `path` stays the original file because
 * execution must preserve `import.meta` and relative import semantics.
 */
export type LoadedScriptWithSnapshot = LoadedScript & {
  cache?: ScriptCacheEntry;
};

/**
 * Import a trusted script in the CLI process. There is deliberately no eval,
 * no dynamic source transport, and no server-side execution.
 *
 * The entry bytes are cached (content-addressed) before import so provenance
 * is captured even if the import then fails. Cache failures are surfaced
 * rather than silently degrading a run's provenance.
 */
export async function loadScript(
  file: string,
  cwd = process.cwd(),
  options: LoadScriptOptions = {},
): Promise<LoadedScriptWithSnapshot> {
  const path = isAbsolute(file) ? file : resolve(cwd, file);
  const extension = extname(path).toLowerCase();
  if (!SCRIPT_EXTENSIONS.has(extension)) {
    throw new UsageError(
      `unsupported script extension "${extension || "<none>"}" for ${path}`,
      "use a .ts, .js, .mjs, .cjs, .mts or .cts file",
    );
  }

  let info;
  try {
    info = await Bun.file(path).stat();
  } catch (error) {
    if (isNotFound(error)) throw new NotFoundError(`script not found: ${path}`);
    throw new CliError(`cannot stat script ${path}: ${message(error)}`);
  }
  if (!info.isFile()) {
    throw new UsageError(`script is not a regular file: ${path}`);
  }

  const cache = await cacheScript(path, {
    cwd,
    ...(options.home !== undefined ? { home: options.home } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  let module: Record<string, unknown>;
  try {
    module = (await import(Bun.pathToFileURL(path).href)) as Record<
      string,
      unknown
    >;
  } catch (error) {
    throw new CliError(`cannot load script ${path}: ${message(error)}`, {
      code: "RUNTIME",
      hint: "the script is evaluated in the CLI process; fix its import or syntax errors",
    });
  }

  const fn = module.default;
  if (typeof fn !== "function") {
    throw new UsageError(
      `script ${path} must export a default async function (flow) => { ... }`,
    );
  }

  return {
    path,
    fn: fn as (flow: FlowFacade) => unknown | Promise<unknown>,
    cache,
  };
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
