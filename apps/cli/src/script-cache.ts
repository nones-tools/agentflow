import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  resolveAgentflowHome,
  shortComplementaryDirectory,
} from "./config-discovery";
import { CliError, NotFoundError, UsageError } from "./errors";

/**
 * Content-addressed script snapshots.
 *
 * `agentflow run` caches the exact entry bytes before invoking a script so a
 * retained run keeps the source it actually ran, even after an edit. Blobs live
 * once per SHA-256 under `<agentflow home>/cache/scripts/<digest>/`, so
 * identical scripts share a blob and an edit produces a new digest. Capture
 * also records a manifest of static local import digests (bounded to the
 * project), which is the provenance a replay would need.
 */

export interface ScriptCacheOptions {
  /** Invocation directory used to resolve a relative script path. */
  cwd?: string;
  /** Agentflow data root; defaults to `resolveAgentflowHome(env)`. */
  home?: string;
  /** Environment used only to locate the default home. */
  env?: Record<string, string | undefined>;
}

export interface ScriptCacheProvenance {
  /** Canonical (absolute) script path that was executed. */
  path: string;
  /** Canonical project directory: static imports must stay inside it. */
  projectDir: string;
  bunVersion: string;
  cliVersion: string;
  /**
   * True when every local import resolved statically inside the project. A
   * legacy script with dynamic, package or outside imports is cached but
   * marked incomplete and never claims replayable provenance.
   */
  complete: boolean;
  /** Why the manifest is incomplete, if it is. */
  incompleteReason?: string;
}

/** One statically discovered local import. */
export interface ScriptImportManifest {
  /** Path relative to the project directory, using `/` separators. */
  path: string;
  /** SHA-256 of the imported file at capture time. */
  digest: string;
}

export interface ScriptCacheEntry {
  /** SHA-256 of the exact entry bytes. Also the cache directory name. */
  digest: string;
  /** Size of the entry in bytes. */
  size: number;
  /** `<home>/cache/scripts/<digest>` */
  directory: string;
  /** Byte-identical copy of the executed source. */
  sourcePath: string;
  /** JSON provenance/manifest document, written before the source. */
  manifestPath: string;
  provenance: ScriptCacheProvenance;
  /** Static local imports with their digests, relative to `projectDir`. */
  imports: ScriptImportManifest[];
}

/** Bump only when the manifest layout changes; it is part of the CLI version. */
const CLI_VERSION = "0.1.1";
const MANIFEST_FILE = "manifest.json";
const SOURCE_FILE = "source";
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const LOCAL_EXTENSIONS = [
  ".ts",
  ".js",
  ".mts",
  ".mjs",
  ".cts",
  ".cjs",
  ".json",
];
const INDEX_FILES = ["index.ts", "index.js"];
/** Beyond this many cache entries we report rather than silently grow. */
export const SCRIPT_BLOB_LIMIT = 64 * 1024 * 1024;

/**
 * Snapshot the entry file and its static local graph, returning the source
 * digest. Bytes are read once and hashed from that same buffer, and the graph
 * is discovered from those very bytes, so a concurrent edit can never pair the
 * recorded digest with an import list read from different contents.
 */
export async function cacheScript(
  path: string,
  options: ScriptCacheOptions = {},
): Promise<ScriptCacheEntry> {
  const cwd = options.cwd ?? process.cwd();
  const resolved = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  const projectDir = dirname(resolved);

  let source: Uint8Array;
  try {
    source = await Bun.file(resolved).bytes();
  } catch (error) {
    if (isNotFound(error))
      throw new NotFoundError(`script not found: ${resolved}`);
    throw new CliError(
      `cannot read script ${resolved}: ${errorMessage(error)}`,
    );
  }
  if (source.byteLength === 0) {
    throw new UsageError(`script is empty: ${resolved}`);
  }
  if (source.byteLength > SCRIPT_BLOB_LIMIT) {
    throw new CliError(
      `script ${resolved} is ${source.byteLength} bytes; the snapshot limit is ${SCRIPT_BLOB_LIMIT}`,
    );
  }

  const digest = sha256(source);
  const directory = join(scriptsRoot(resolveHome(options)), digest);
  const sourcePath = join(directory, SOURCE_FILE);
  const manifestPath = join(directory, MANIFEST_FILE);

  if (await Bun.file(manifestPath).exists()) {
    // Deduplicated: identical bytes share one blob and its first provenance.
    const stored = await readManifest(manifestPath);
    return {
      digest,
      size: source.byteLength,
      directory,
      sourcePath,
      manifestPath,
      provenance: stored.provenance,
      imports: stored.imports,
    };
  }

  const discovery = discoverStaticImports(decode(source), resolved, projectDir);
  const provenance: ScriptCacheProvenance = {
    path: resolved,
    projectDir,
    bunVersion: Bun.version,
    cliVersion: CLI_VERSION,
    complete: discovery.complete,
    ...(discovery.reason !== undefined
      ? { incompleteReason: discovery.reason }
      : {}),
  };
  const entry: ScriptCacheEntry = {
    digest,
    size: source.byteLength,
    directory,
    sourcePath,
    manifestPath,
    provenance,
    imports: discovery.imports,
  };

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Manifest first, then the source: a blob directory is never left holding a
  // source without its provenance. Both writes are atomic renames.
  await writeAtomic(
    manifestPath,
    `${JSON.stringify({ digest, size: entry.size, provenance, imports: entry.imports }, null, 2)}\n`,
  );
  await writeAtomic(sourcePath, source);
  return entry;
}

/** `<home>/cache/scripts` */
export function scriptsRoot(home: string): string {
  return join(resolve(home), "cache", "scripts");
}

/**
 * Re-read a cached blob and confirm it still matches its recorded digest.
 * A corrupted or truncated blob is reported, never silently trusted.
 */
export async function verifyCachedScript(
  entry: Pick<ScriptCacheEntry, "digest" | "size" | "sourcePath">,
): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = await Bun.file(entry.sourcePath).bytes();
  } catch (error) {
    throw new CliError(
      `cached script ${entry.sourcePath} is unreadable: ${errorMessage(error)}`,
    );
  }
  if (bytes.byteLength !== entry.size) {
    throw new CliError(
      `cached script ${entry.sourcePath} is ${bytes.byteLength} bytes, expected ${entry.size}`,
    );
  }
  if (sha256(bytes) !== entry.digest) {
    throw new CliError(
      `cached script ${entry.sourcePath} does not match digest ${entry.digest}`,
    );
  }
}

/**
 * Static local imports of one script. Relative and absolute specifiers that
 * resolve inside `projectDir` are collected with their digests. Package
 * specifiers are external and dynamic/computed imports make the graph
 * unknowable, so the snapshot is marked incomplete rather than claiming
 * replayable provenance it cannot back up.
 */
export function discoverStaticImports(
  text: string,
  entry: string,
  projectDir: string,
): { imports: ScriptImportManifest[]; complete: boolean; reason?: string } {
  const imports: ScriptImportManifest[] = [];
  const externals = new Set<string>();
  const seen = new Set<string>();
  let dynamic = false;

  const queue: string[] = [entry];
  const bodies = new Map<string, string>([[entry, text]]);
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    let body = bodies.get(current);
    if (body === undefined) {
      if (!MODULE_FILE.test(current)) continue;
      try {
        body = decode(readFileSync(current));
      } catch {
        externals.add(toPosix(relative(projectDir, current)));
        continue;
      }
    }
    const stripped = stripComments(body);
    if (DYNAMIC_IMPORT.test(stripped)) dynamic = true;
    for (const specifier of staticSpecifiers(stripped)) {
      if (!specifier.startsWith(".") && !isAbsolute(specifier)) {
        externals.add(specifier);
        continue;
      }
      const target = resolveLocalSpecifier(dirname(current), specifier);
      if (target === undefined || !within(projectDir, target)) {
        externals.add(specifier);
        continue;
      }
      imports.push({
        path: toPosix(relative(projectDir, target)),
        digest: sha256(readFileSync(target)),
      });
      queue.push(target);
    }
  }

  const unique = dedupe(imports);
  if (dynamic) {
    return {
      imports: unique,
      complete: false,
      reason: "dynamic or computed imports are present",
    };
  }
  if (externals.size > 0) {
    return {
      imports: unique,
      complete: false,
      reason: `imports outside the trusted project: ${[...externals].sort().join(", ")}`,
    };
  }
  return { imports: unique, complete: true };
}

const MODULE_SPECIFIER =
  /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?(["'])([^"'`\n]+)\1/gu;
const BARE_IMPORT = /\bimport\s+(["'])([^"'`\n]+)\1/gu;
const DYNAMIC_IMPORT =
  /\b(?:import|require)\s*\(\s*(?!(["'`])[\w$])|\bimport\s*\(\s*`/u;

function staticSpecifiers(text: string): string[] {
  const result: string[] = [];
  for (const pattern of [MODULE_SPECIFIER, BARE_IMPORT]) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[2];
      if (specifier !== undefined) result.push(specifier);
    }
  }
  return result;
}

/**
 * Drop comments so a commented-out import never lands in the manifest.
 * Deliberate limitation: comment markers inside string or regex literals are
 * not distinguished (the tests document the covered cases).
 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
}

async function readManifest(path: string): Promise<{
  provenance: ScriptCacheProvenance;
  imports: ScriptImportManifest[];
}> {
  let raw: unknown;
  try {
    raw = JSON.parse(decode(await Bun.file(path).bytes()));
  } catch (error) {
    throw new CliError(
      `cached manifest ${path} is unreadable: ${errorMessage(error)}`,
    );
  }
  const parsed = raw as {
    provenance?: ScriptCacheProvenance;
    imports?: ScriptImportManifest[];
  };
  if (!parsed || typeof parsed !== "object" || !parsed.provenance) {
    throw new CliError(`cached manifest ${path} is missing provenance`);
  }
  return {
    provenance: parsed.provenance,
    imports: Array.isArray(parsed.imports) ? parsed.imports : [],
  };
}

function resolveHome(options: ScriptCacheOptions): string {
  if (options.home === undefined) return resolveAgentflowHome(options.env);
  const home = resolve(options.home);
  // Keep the blob path bounded the same way sockets are: a very long data root
  // maps to a short owner-private directory instead of an unusable path.
  const root = scriptsRoot(home);
  return new TextEncoder().encode(root).length > 180
    ? shortComplementaryDirectory(home, options.env)
    : home;
}

function resolveLocalSpecifier(
  base: string,
  specifier: string,
): string | undefined {
  const target = resolve(base, specifier);
  const candidates = [
    target,
    ...LOCAL_EXTENSIONS.map((extension) => `${target}${extension}`),
    ...INDEX_FILES.map((name) => join(target, name)),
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

function within(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot.length > 0 &&
    !fromRoot.startsWith("..") &&
    !fromRoot.split(sep).includes("..")
  );
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function dedupe(entries: ScriptImportManifest[]): ScriptImportManifest[] {
  const seen = new Set<string>();
  const result: ScriptImportManifest[] = [];
  for (const entry of entries) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    result.push(entry);
  }
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

async function writeAtomic(path: string, content: string | Uint8Array) {
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await Bun.write(temporary, content);
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
