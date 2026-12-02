import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentflowHome } from "./config-discovery";
import { CliError } from "./errors";

/**
 * Explicit `agentflow update` and its read-only `agentflow update --check`.
 *
 * Every side effect is injected so tests run fully offline:
 *
 * - `fetch` serves registry JSON and tarballs (a fixture registry in tests);
 * - `run` executes Bun with an exact argv array (a fake runner in tests);
 * - `resolveGlobalRoot` reports the real Bun global install root;
 * - `entrypoint` is the running CLI's file, passed in by the central CLI.
 *   Ownership comes from its real path, never from the shell's cwd, so a
 *   global install updates from any project while a checkout or a project
 *   dependency is reported and left untouched.
 *
 * Guarantees: the registry value is never interpolated into a shell command,
 * a project dependency is never mutated, content is verified against
 * `dist.integrity` before use, the verified bytes are written to a private
 * per-version cache, installed and smoke-tested from there by absolute path
 * before any global state changes, and only then does the same verified
 * tarball activate the global install. A failed activation is restored to the
 * tested previous version; a failure that damages the restore is reported as
 * such instead of claiming the previous install was untouched.
 */

export const CLI_PACKAGE = "@nones/agentflow";
export const REGISTRY_ORIGIN = "https://registry.npmjs.org/";
export const DEFAULT_CHANNEL = "latest";
/**
 * Global install location written by `bun add --global` on every platform:
 * the executable directory is `<root>/bin`, and packages live in
 * `<root>/install/global/node_modules`. The default root is `$BUN_INSTALL`
 * (or `~/.bun`). Injected into `runUpdate` so tests use a temp root.
 */
export const BUN_GLOBAL_INSTALL_ROOT = "install/global";
/**
 * Where the global executable lives. `bun add --global` provisions it in
 * `$BUN_INSTALL_BIN` when set, else `$BUN_INSTALL/bin`, else `~/.bun/bin`.
 */
export const BUN_INSTALL_BIN = "BUN_INSTALL_BIN";
const GLOBAL_BIN = "agentflow";
const SCOPE = CLI_PACKAGE.slice(0, CLI_PACKAGE.indexOf("/"));

/**
 * Registry origin used for every request. Tests point it at a local fixture
 * registry; production always uses the public npm registry, which is also the
 * only origin the tarball URL may share.
 */
export let registryOrigin = REGISTRY_ORIGIN;

/**
 * Point registry requests at a fixture server. Returns a restore function, so
 * a test leaves the process-wide default exactly as it found it.
 */
export function setRegistryOrigin(origin: string): () => void {
  const previous = registryOrigin;
  const url = new URL(origin);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError(`registry origin must be http(s), got ${origin}`);
  }
  registryOrigin = url.href;
  return () => {
    registryOrigin = previous;
  };
}

/** Default resolver; kept free of `~` interpolation and shell use. */
export async function defaultGlobalRoot(
  env: UpdateEnv = Bun.env,
): Promise<string | null> {
  if (env.BUN_INSTALL_GLOBAL_DIR) return resolve(env.BUN_INSTALL_GLOBAL_DIR);
  const base = env.BUN_INSTALL ?? (env.HOME ? join(env.HOME, ".bun") : null);
  return base ? join(resolve(base), BUN_GLOBAL_INSTALL_ROOT) : null;
}

/**
 * Directory where `bun add --global` writes the `agentflow` executable:
 * `$BUN_INSTALL_BIN`, then `$BUN_INSTALL/bin`, then `~/.bun/bin`.
 */
export function defaultGlobalBin(env: UpdateEnv = Bun.env): string | null {
  if (env.BUN_INSTALL_BIN) return resolve(env.BUN_INSTALL_BIN);
  const base = env.BUN_INSTALL ?? (env.HOME ? join(env.HOME, ".bun") : null);
  return base ? join(resolve(base), "bin") : null;
}

/**
 * Private, persistent cache of integrity-verified candidate tarballs.
 *
 * The verified bytes are kept by version, so the global `package.json`
 * dependency written by `bun add --global <tarball>` keeps resolving after the
 * update exits. The default lives under the agentflow state home
 * (`$AGENTFLOW_HOME`, else `~/.agentflow`), never a temp directory and never
 * inside the Bun global root.
 */
export async function defaultCacheDirectory(
  env: UpdateEnv = Bun.env,
): Promise<string | null> {
  return join(resolveAgentflowHome(env), "cache", "update");
}

/** The real `bun` executable that owns a resolved global install. */
export function resolveBunExecutable(): string {
  // `process.execPath` is the Bun binary running this CLI; a global install
  // made by the same binary is the intended target.
  const exec = process.execPath;
  if (/(^|[\\/])bun(\.exe)?$/i.test(exec)) return exec;
  return process.platform === "win32" ? "bun.exe" : "bun";
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const MAX_LOG_CHARS = 2000;
const REQUEST_TIMEOUT_MS = 15_000;
const SMOKE_TIMEOUT_MS = 30_000;
const VERSION_OUTPUT = /(^|[^\d.])v?(\d+\.\d+\.\d+)(?=$|[^\d.])/m;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const SHELL_SAFE = /^[A-Za-z0-9_.:/@+=-]+$/;
const LOCK_NAME = ".agentflow-update.lock";

export type UpdateEnv = Record<string, string | undefined>;

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ProcessRunner = (
  argv: readonly string[],
  options: { cwd: string; env: UpdateEnv },
) => Promise<ProcessResult>;

export interface UpdateDependencies {
  /** Registry JSON and tarball bytes. Receives an abort signal with a timeout. */
  fetch(url: string, signal: AbortSignal): Promise<Response>;
  /** Run Bun with an exact argv array, never a shell string. */
  run: ProcessRunner;
  /** Absolute Bun global install root, or `null` outside a global install. */
  resolveGlobalRoot(): Promise<string | null>;
}

export interface UpdateOptions {
  /** Dist-tag (`latest`) or an exact version; defaults to `latest`. */
  version?: string;
  /** Report only; never installs. */
  check?: boolean;
  /** Minimum Bun version; fails before any network request when older. */
  minimumBun?: string;
  /** Working directory of the Bun global operation; defaults to the process cwd. */
  cwd?: string;
  env?: UpdateEnv;
  /**
   * `import.meta.url` of the running CLI entry point. Ownership of the global
   * install is decided from this file's real path, never the invocation cwd,
   * so a globally installed CLI updates from any project. Tests inject it.
   */
  entrypoint?: string | URL;
  /**
   * Parent of the private, persistent cache that holds the integrity-verified
   * tarball by version. The global `package.json` references the tarball in
   * this cache, so it is never removed after an update. Defaults to
   * `defaultCacheDirectory`; tests inject a temp parent.
   */
  cacheDir?: string;
  /**
   * Parent for the private scratch directory used for the candidate smoke
   * install. Fresh UUID child per run, removed afterwards.
   */
  scratchDir?: string;
  deps: UpdateDependencies;
}

export type UpdateAction =
  "up-to-date" | "available" | "installed" | "not-global";

export interface UpdateResult {
  ok: boolean;
  action: UpdateAction;
  package: string;
  channel: string;
  /** Resolved version on the channel, or the requested exact version. */
  available: string | null;
  /** Version the global install actually holds when this result is produced. */
  current: string | null;
  installRoot: string | null;
  /** Directory holding the `agentflow` executable, or `null` when unknown. */
  binDir: string | null;
  integrity: string | null;
  /** Verified tarball the global install references, when one was used. */
  tarball: string | null;
  /** Bun command used (or that would be used), for copy-paste diagnostics. */
  command: string;
  notes: string[];
}

/**
 * True when the running CLI is not the Bun global installation's own copy.
 *
 * Ownership is decided from the executable's real path, never the invocation
 * cwd: a global install owns the executable its `bin/agentflow` launcher
 * resolves into, under `<globalRoot>/node_modules/<package>`. A checkout or a
 * project dependency resolves elsewhere and is never mutated.
 */
export function isProjectInstall(
  globalRoot: string | null,
  executable: string | null,
  binDir: string | null = null,
): boolean {
  if (globalRoot === null || executable === null) return true;
  const packageRoot = realpathOrNull(globalPackageDirectory(globalRoot));
  const installed = resolveExecutable(executable);
  return (
    packageRoot === null ||
    installed === null ||
    !isWithin(packageRoot, installed)
  );
}

/** `<globalRoot>/node_modules/@scope/name` for this CLI package. */
export function globalPackageDirectory(globalRoot: string): string {
  return join(resolve(globalRoot), "node_modules", ...CLI_PACKAGE.split("/"));
}

/** `<binDir>/agentflow`, the launcher `bun add --global` provisions. */
export function globalBinPath(binDir: string): string {
  return join(resolve(binDir), GLOBAL_BIN);
}

/** Resolve an entry point to an absolute, symlink-free path, or `null`. */
export function resolveExecutable(
  entrypoint: string | URL | null = defaultEntrypoint(),
): string | null {
  try {
    const path =
      entrypoint instanceof URL ? fileURLToPath(entrypoint) : entrypoint;
    if (path === null || path.length === 0 || !isAbsolute(path)) return null;
    return realpathSync(path);
  } catch {
    return null;
  }
}

function defaultEntrypoint(): string | null {
  return process.argv[1] ?? import.meta.url;
}

/** Resolve a path through symlinks (including dangling ones), or `null`. */
function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

export async function runUpdate(options: UpdateOptions): Promise<UpdateResult> {
  const env = options.env ?? Bun.env;
  // Activation runs where the user invoked it; ownership never depends on it.
  const cwd = resolve(options.cwd ?? process.cwd());
  const executable = resolveExecutable(options.entrypoint ?? null);
  const channel = parseChannel(options.version);
  const notes: string[] = [];

  const runtimeVersion = env.AGENTFLOW_BUN_VERSION ?? Bun.version;
  if (
    options.minimumBun &&
    compareVersions(runtimeVersion, options.minimumBun) < 0
  ) {
    throw new CliError(
      `Bun ${runtimeVersion} is older than the ${options.minimumBun} minimum`,
      { hint: "upgrade Bun first; the current agentflow stays usable" },
    );
  }

  const globalRoot = await options.deps.resolveGlobalRoot();
  const current = await installedVersion(globalRoot);
  const binDir = defaultGlobalBin(env);

  // A non-global install must not touch project dependencies, so it never
  // needs the registry: report the exact action instead of failing offline.
  if (isProjectInstall(globalRoot, executable, binDir)) {
    return {
      ok: true,
      action: "not-global",
      package: CLI_PACKAGE,
      channel: channel.label,
      available: channel.exact ?? null,
      current,
      installRoot: null,
      binDir,
      integrity: null,
      tarball: null,
      command: channel.exact
        ? globalCommand(channel.exact)
        : globalCommand("<version>"),
      notes: [
        "this agentflow does not run from the Bun global install",
        "update that copy with its own package manager, or install globally",
        `global install: ${globalCommand(channel.exact ?? "<version>")}`,
      ],
    };
  }
  if (globalRoot === null) {
    throw new CliError("cannot locate the Bun global install root", {
      hint: `install globally first: ${globalCommand(channel.exact ?? "<version>")}`,
    });
  }
  if (binDir === null) {
    throw new CliError("cannot locate the Bun global bin directory", {
      hint: "set BUN_INSTALL_BIN, BUN_INSTALL or HOME so the executable has a home",
    });
  }

  const manifest = await fetchManifest(options.deps);

  const available = channel.exact ?? pickStable(manifest);
  if (available === null) {
    throw new CliError(
      `no ${channel.label} version of ${CLI_PACKAGE} is published`,
      {
        hint: "pass --version <exact> to install a specific release",
      },
    );
  }
  if (!SEMVER.test(available)) {
    // Every later use (paths, argv, diagnostics) needs a validated version.
    throw new CliError(
      `registry returned an unsafe version ${JSON.stringify(available)}`,
      {
        hint: "the current agentflow stays usable",
      },
    );
  }
  const release = manifest.versions[available];
  if (!release) {
    throw new CliError(`${CLI_PACKAGE}@${available} is not published`, {
      hint: `latest is ${String(manifest["dist-tags"]?.latest ?? "unknown")}`,
    });
  }
  const dist = release.dist;

  const base: UpdateResult = {
    ok: true,
    action: "up-to-date",
    package: CLI_PACKAGE,
    channel: channel.label,
    available,
    current,
    installRoot: globalRoot,
    binDir,
    integrity: null,
    tarball: null,
    command: globalCommand(available),
    notes,
  };
  const order = current === null ? 1 : compareVersions(available, current);
  if (order <= 0) {
    return {
      ...base,
      notes:
        order === 0
          ? notes
          : [
              ...notes,
              `installed ${current} is newer than published ${available}`,
            ],
    };
  }

  const integrity = dist.integrity;
  if (typeof integrity !== "string" || !INTEGRITY.test(integrity)) {
    throw new CliError(
      `${CLI_PACKAGE}@${available} has no usable dist.integrity`,
      {
        hint: "refusing to install unverified content; the current agentflow stays usable",
      },
    );
  }
  const tarballUrl = registryTarball(dist.tarball);
  const bytes = await fetchVerifiedTarball(options.deps, tarballUrl, integrity);
  const ready: UpdateResult = { ...base, action: "available", integrity };
  if (options.check) return ready;

  const cacheRoot =
    options.cacheDir !== undefined
      ? resolve(options.cacheDir)
      : await defaultCacheDirectory(env);
  if (cacheRoot === null) {
    throw new CliError(
      "cannot locate a private cache for the verified tarball",
      {
        hint: "set AGENTFLOW_HOME or HOME and run the update again",
      },
    );
  }

  return activate(options.deps, {
    cwd,
    env,
    root: globalRoot,
    binDir,
    version: available,
    integrity,
    tarball: bytes,
    result: ready,
    cache: cacheRoot,
    scratch: scratchDirectory(options.scratchDir),
  });
}

/** Exact Bun command for a global install; the version is validated semver. */
export function globalCommand(version: string): string {
  return `bun add --global --exact ${CLI_PACKAGE}@${version}`;
}

/**
 * Fixed public npm registry for package-manager traffic: the flag is constant,
 * so neither a fixture registry nor local configuration can redirect the
 * installer. Never a shell string.
 */
const NPMJS_REGISTRY = "https://registry.npmjs.org/";
const REGISTRY_FLAG = `--registry=${NPMJS_REGISTRY}`;

/**
 * Global activation arguments: the integrity-verified candidate tarball by
 * absolute path, exact, no install scripts, the fixed public registry. Bun
 * accepts a local `.tgz` here (proven on Bun 1.4.5), provisions the
 * executable, and records the absolute path as the global dependency, so the
 * tarball must stay in the persistent cache.
 */
export function globalAddArguments(tarballPath: string): string[] {
  const absolute = resolve(tarballPath);
  if (!absolute.endsWith(".tgz")) {
    throw new CliError(
      `unsafe candidate tarball path ${JSON.stringify(tarballPath)}`,
    );
  }
  return [
    "add",
    "--global",
    "--exact",
    "--ignore-scripts",
    absolute,
    REGISTRY_FLAG,
  ];
}

/** Local candidate arguments: an exact tarball path, no install scripts. */
export function candidateAddArguments(tarballPath: string): string[] {
  return ["add", "--ignore-scripts", resolve(tarballPath)];
}

interface Manifest {
  name?: unknown;
  "dist-tags"?: Record<string, unknown>;
  versions: Record<string, { dist: Record<string, unknown> }>;
}

async function fetchManifest(deps: UpdateDependencies): Promise<Manifest> {
  const endpoint = `${registryOrigin}${CLI_PACKAGE}`;
  const response = await request(deps, endpoint);
  if (!response.ok) {
    throw new CliError(
      `registry responded ${response.status} for ${CLI_PACKAGE}`,
      {
        hint: "check network access; the current agentflow stays usable",
      },
    );
  }
  const body = await readBoundedJson(response, MAX_JSON_BYTES);
  if (!isRecord(body) || body.name !== CLI_PACKAGE) {
    throw new CliError(
      `registry returned an unexpected manifest for ${CLI_PACKAGE}`,
    );
  }
  // Rebuild every field we read instead of asserting the registry shape.
  const versions: Manifest["versions"] = {};
  if (isRecord(body.versions)) {
    for (const [version, release] of Object.entries(body.versions)) {
      if (!SEMVER.test(version) || !isRecord(release)) continue;
      const dist = isRecord(release.dist) ? release.dist : {};
      versions[version] = { dist };
    }
  }
  const tags: Record<string, unknown> = {};
  if (isRecord(body["dist-tags"])) {
    for (const [tag, value] of Object.entries(body["dist-tags"])) {
      tags[tag] = value;
    }
  }
  return { name: CLI_PACKAGE, "dist-tags": tags, versions };
}

/** Latest stable, preferring the `latest` dist-tag, then the highest release. */
function pickStable(manifest: Manifest): string | null {
  const tagged = manifest["dist-tags"]?.latest;
  if (typeof tagged === "string" && isStable(tagged)) return tagged;
  let best: string | null = null;
  for (const version of Object.keys(manifest.versions)) {
    if (!isStable(version)) continue;
    if (best === null || compareVersions(version, best) > 0) best = version;
  }
  return best;
}

function isStable(version: string): boolean {
  return SEMVER.test(version) && !version.includes("-");
}

async function fetchVerifiedTarball(
  deps: UpdateDependencies,
  url: string,
  integrity: string,
): Promise<Uint8Array> {
  const response = await request(deps, url);
  if (!response.ok) {
    throw new CliError(`tarball download failed with ${response.status}`, {
      hint: "check network access; the current agentflow stays usable",
    });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_TARBALL_BYTES) {
    throw new CliError("tarball has an unexpected size");
  }
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (actual !== integrity) {
    throw new CliError(
      "tarball integrity does not match the registry metadata",
      {
        hint: "refusing to install unverified content; the current agentflow stays usable",
      },
    );
  }
  return bytes;
}

/** One argv as a copy-paste line; each part is quoted only when it must be. */
function describe(argv: readonly string[]): string {
  return argv
    .map((part) => (SHELL_SAFE.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

interface Activation {
  cwd: string;
  env: UpdateEnv;
  root: string;
  binDir: string;
  version: string;
  integrity: string;
  tarball: Uint8Array;
  result: UpdateResult;
  cache: string;
  scratch: string;
}

/**
 * Two-phase update under the install lock.
 *
 * 1. Prove: write the verified bytes into the persistent private cache, then
 *    install that exact absolute tarball into a scratch project with Bun (no
 *    install scripts) and run the executable Bun linked from it. A candidate
 *    that cannot run is refused here, before anything in the global root is
 *    touched; the cached bytes are removed again.
 * 2. Activate: `bun add --global --exact <cached tarball>` installs the same
 *    verified bytes into the global root, then the recorded package, the
 *    launcher in the global bin directory and the executable that actually
 *    resolves there are proven. Any activation failure restores the tested
 *    previous version and reports what is installed afterwards, never an
 *    untouched claim it cannot prove.
 */
async function activate(
  deps: UpdateDependencies,
  input: Activation,
): Promise<UpdateResult> {
  const { root, binDir, version, tarball, env, cwd, scratch } = input;
  const scratchParent = dirname(scratch);
  await mkdir(scratchParent, { recursive: true, mode: 0o700 });
  await mkdir(input.cache, { recursive: true, mode: 0o700 });
  const stat = await lstat(input.cache);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new CliError("update cache must be an owner-only directory");
  }
  const lock = join(input.cache, LOCK_NAME);
  // `wx` fails instead of truncating: a concurrent update stops here.
  try {
    await writeFile(lock, `${process.pid}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") {
      throw new CliError("another agentflow update is in progress", {
        hint: `remove ${lock} only if no update is running`,
      });
    }
    throw error;
  }

  let holdingLock = true;
  let cached: string | null = null;
  try {
    const previous = await capturePrevious(root, binDir, input.result.current);
    try {
      const stage = await proveCandidate(deps, {
        cwd,
        env,
        scratch,
        version,
        integrity: input.integrity,
        tarball,
        cache: input.cache,
      });
      cached = stage.tarball;
    } catch (error) {
      await afterProveFailure(input);
      // No Bun command has touched the global root, so it is provably intact.
      throw new CliError(
        `the verified candidate for ${CLI_PACKAGE}@${version} failed its smoke check: ${message(error)}`,
        {
          hint: `the global install at ${root} was not changed; nothing was activated`,
        },
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }

    const notes = [...input.result.notes];
    let argv: string[];
    try {
      argv = globalAddArguments(cached);
      const run = await deps.run(argv, { cwd, env });
      if (run.code !== 0) {
        throw new CliError(
          `${describe(argv)} failed (exit ${run.code})${output(run)}`,
        );
      }
      const after = await installedVersion(root);
      if (after !== version) {
        throw new CliError(
          `activation left ${String(after)} instead of ${version}`,
        );
      }
      const activated = await inspectActivated(
        deps,
        root,
        binDir,
        version,
        cwd,
        env,
      );
      notes.push(
        `activated executable: ${activated.executable}`,
        `activated verified tarball: ${cached}`,
      );
      if (activated.detail !== null) notes.push(activated.detail);
    } catch (error) {
      holdingLock = false;
      return await rollback({
        result: { ...input.result, tarball: cached },
        root,
        binDir,
        version,
        previous,
        failure: error,
        notes,
        deps,
        cwd,
        env,
        scratch: input.cache,
      });
    }
    return {
      ...input.result,
      action: "installed",
      current: version,
      binDir,
      tarball: cached,
      command: describe(argv),
      notes,
    };
  } finally {
    if (holdingLock) await removeFile(lock);
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * A candidate that never reached the global root leaves the previous tarball
 * in the cache untouched. Only bytes this run wrote are dropped again, so a
 * refused candidate never displaces a tarball the global install references.
 */
async function afterProveFailure(input: Activation): Promise<void> {
  const target = cachedTarballPath(input.cache, input.version);
  const referenced = await globalDependency(input.root);
  if (referenced !== null && existsSync(referenced)) return;
  await rm(target, { force: true });
}

interface PreviousInstall {
  version: string | null;
  /** Cached tarball the global `package.json` referenced before the update. */
  tarball: string | null;
  /** The global launcher's link target, restored verbatim. */
  binLink: string | null;
  /** Cached copy of the previous package tree for an offline restore. */
  backup: string | null;
  /** Whether a previous install existed to capture at all. */
  present: boolean;
  manifestBytes: Uint8Array | null;
  lockBytes: Uint8Array | null;
}

/** Snapshot the previous global install so a failed activation can put it back. */
async function capturePrevious(
  root: string,
  binDir: string,
  current: string | null,
): Promise<PreviousInstall> {
  const tarball = await globalDependency(root);
  const binLink = readlinkOrNullSync(globalBinPath(binDir));
  const backup = backupDirectory(root);
  // Reflink/copy of the previous package tree, hidden under the scope so the
  // global install keeps working while a failed activation is restored.
  await rm(backup, { recursive: true, force: true });
  let saved: string | null = null;
  if (current !== null && existsSync(globalPackageDirectory(root))) {
    try {
      await cp(globalPackageDirectory(root), backup, {
        recursive: true,
        force: true,
      });
      saved = backup;
    } catch {
      // No backup is not fatal: the exact tarball restore still works.
    }
  }
  return {
    version: current,
    tarball,
    binLink,
    backup: saved,
    present: current !== null,
    manifestBytes: await readBytes(join(root, "package.json")),
    lockBytes: await readBytes(join(root, "bun.lock")),
  };
}

interface Rollback {
  result: UpdateResult;
  root: string;
  binDir: string;
  version: string;
  previous: PreviousInstall;
  failure: unknown;
  notes: string[];
  deps: UpdateDependencies;
  cwd: string;
  env: UpdateEnv;
  scratch: string;
}

/**
 * Restore the tested previous release after a failed or partial activation.
 *
 * The previous version is restored from the exact integrity-verified tarball
 * the global install referenced before this run (it stays in the private
 * cache). Only when that source is missing are the saved package tree and the
 * saved launcher link put back. Afterwards the recorded version, the launcher
 * and a real run are checked. The report always states what is installed
 * afterwards; an unprovable restore keeps the lock and says so.
 */
async function rollback(input: Rollback): Promise<UpdateResult> {
  const { root, binDir, previous, failure, notes, deps, cwd, env } = input;
  const problem =
    failure instanceof CliError ? failure.message : message(failure);
  const restored = await restore(deps, root, binDir, previous, cwd, env);
  if (!restored.healthy) {
    // The tree may be partial: keep the lock so the next run cannot race it.
    throw new CliError(
      `${problem}; restoring the previous agentflow did not complete: ${restored.detail}`,
      {
        hint:
          `${restored.hint ?? `reinstall ${CLI_PACKAGE}@${previous.version ?? "<version>"}`}` +
          `; remove ${input.scratch}${sep}${LOCK_NAME} once the global install is healthy`,
      },
    );
  }
  await removeFile(join(input.scratch, LOCK_NAME));
  await rm(backupDirectory(root), { recursive: true, force: true });
  const now = await installedVersion(root);
  return {
    ...input.result,
    ok: false,
    action: "up-to-date",
    current: now,
    binDir,
    command: restored.command,
    notes: [
      ...notes,
      `update to ${input.version} failed: ${problem}`,
      restored.summary(now),
    ],
  };
}

interface Restored {
  healthy: boolean;
  /** What happened, for the user-facing notes. */
  summary(now: string | null): string;
  detail: string;
  command: string;
  hint?: string;
}

/** Restore the previous release from its verified tarball, else saved files. */
async function restore(
  deps: UpdateDependencies,
  root: string,
  binDir: string,
  previous: PreviousInstall,
  cwd: string,
  env: UpdateEnv,
): Promise<Restored> {
  if (previous.version === null) {
    const command = globalCommand("<version>");
    return {
      healthy: true,
      command,
      detail: "there was no previous version to restore",
      summary: (now) =>
        `no previous version was installed; the global install now reports ${String(now)}, ` +
        `install a release with \`${globalCommand("<version>")}\``,
    };
  }

  const cached = previous.tarball;
  if (cached !== null && existsSync(cached)) {
    const argv = globalAddArguments(cached);
    const command = describe(argv);
    const reinstall = await deps.run(argv, { cwd, env });
    if (reinstall.code === 0) {
      const proven = await prove(
        deps,
        root,
        binDir,
        previous.version,
        cwd,
        env,
      );
      return {
        healthy: proven,
        command,
        detail: proven
          ? `restored from the verified tarball`
          : `the verified-tarball restore ran but the install did not verify`,
        summary: (now) =>
          proven
            ? `the previous version ${previous.version} was restored and verified from its tarball; the global install now reports ${String(now)}`
            : `the previous version ${previous.version} was reinstalled but did not verify; the global install reports ${String(now)}`,
        ...(proven
          ? {}
          : {
              hint: `reinstall ${CLI_PACKAGE}@${previous.version} from the registry`,
            }),
      };
    }
    const restored = await putBackFiles(root, binDir, previous);
    if (restored !== null) {
      const proven = await prove(
        deps,
        root,
        binDir,
        previous.version,
        cwd,
        env,
      );
      return {
        healthy: proven,
        command,
        detail: proven
          ? `the tarball restore failed (exit ${reinstall.code}); the saved previous package, lock and launcher were put back`
          : `the tarball restore failed (exit ${reinstall.code}) and the saved previous package did not run`,
        summary: (now) =>
          proven
            ? `restoring ${previous.version} from its tarball failed; the saved previous install was put back, runs, and reports ${String(now)}`
            : `restoring ${previous.version} from its tarball failed and the saved previous install does not run; the global install reports ${String(now)}`,
        ...(proven
          ? {}
          : {
              hint: `reinstall ${CLI_PACKAGE}@${previous.version} when the registry is reachable`,
            }),
      };
    }
    return {
      healthy: false,
      command,
      detail: `${command} failed (exit ${reinstall.code}) and no saved previous install is available`,
      summary: (now) =>
        `restore failed; the global install reports ${String(now)}`,
    };
  }

  const consumed = describe([
    "bun",
    "add",
    "--global",
    "--exact",
    "--ignore-scripts",
    `<${CLI_PACKAGE}@${previous.version} verified tarball>`,
  ]);
  const restored = await putBackFiles(root, binDir, previous);
  if (restored === null) {
    return {
      healthy: false,
      command: consumed,
      detail: `the previous tarball ${String(cached)} is gone and no saved previous install is available`,
      summary: (now) =>
        `restore failed; the global install reports ${String(now)}`,
      hint: `reinstall ${CLI_PACKAGE}@${previous.version} from the registry`,
    };
  }
  const proven = await prove(deps, root, binDir, previous.version, cwd, env);
  return {
    healthy: proven,
    command: consumed,
    detail: proven
      ? `the previous tarball was gone; the saved previous package, lock and launcher were put back`
      : `the previous tarball was gone and the saved previous install does not run`,
    summary: (now) =>
      proven
        ? `the previous tarball was gone; the saved previous install was put back and runs, and the global install reports ${String(now)}`
        : `the previous tarball was gone and the saved previous install does not run; the global install reports ${String(now)}`,
    ...(proven
      ? {}
      : {
          hint: `reinstall ${CLI_PACKAGE}@${previous.version} when the registry is reachable`,
        }),
  };
}

/**
 * Put the saved package tree, lock and launcher link back. Returns the fixed
 * paths, or `null` when nothing was saved (so nothing can be restored).
 */
async function putBackFiles(
  root: string,
  binDir: string,
  previous: PreviousInstall,
): Promise<string[] | null> {
  const packageRoot = globalPackageDirectory(root);
  const launcher = globalBinPath(binDir);
  let restoredSomething = false;
  if (previous.backup !== null && existsSync(previous.backup)) {
    await rm(packageRoot, { recursive: true, force: true });
    try {
      await cp(previous.backup, packageRoot, { recursive: true, force: true });
      restoredSomething = true;
    } catch {
      return null;
    }
  }
  for (const [file, bytes] of [
    ["package.json", previous.manifestBytes],
    ["bun.lock", previous.lockBytes],
  ] as const) {
    const target = join(root, file);
    try {
      if (bytes === null) await rm(target, { force: true });
      else await writeBytes(target, bytes, "previous global install metadata");
    } catch {
      return null;
    }
  }
  if (previous.binLink !== null) {
    try {
      await rm(launcher, { force: true });
      await mkdir(dirname(launcher), { recursive: true });
      await symlink(previous.binLink, launcher);
      restoredSomething = true;
    } catch {
      return null;
    }
  }
  return restoredSomething ? [packageRoot, launcher] : null;
}

/** The restored install records the previous version, and its bin runs. */
async function prove(
  deps: UpdateDependencies,
  root: string,
  binDir: string,
  version: string,
  cwd: string,
  env: UpdateEnv,
): Promise<boolean> {
  if ((await installedVersion(root)) !== version) return false;
  const launcher = globalBinPath(binDir);
  const executable = resolveExecutable(launcher);
  const allowed = realpathOrNull(globalPackageDirectory(root));
  if (executable === null) return false;
  if (allowed !== null && !isWithin(allowed, executable)) return false;
  const ran = await deps.run([launcher, "--version"], { cwd, env });
  return ran.code === 0 && versionIn(ran) === version;
}

interface Prove {
  cwd: string;
  env: UpdateEnv;
  scratch: string;
  version: string;
  integrity: string;
  tarball: Uint8Array;
  cache: string;
}

interface Proven {
  /** Absolute path of the cached, integrity-verified tarball. */
  tarball: string;
}

/**
 * Place the verified bytes in the persistent private cache, install that
 * absolute tarball into a scratch project and smoke-test what Bun linked.
 * The global root is never involved.
 */
async function proveCandidate(
  deps: UpdateDependencies,
  input: Prove,
): Promise<Proven> {
  const { scratch } = input;
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  const tarballPath = await installIntoCache(input);
  await verifyCandidate(
    input.tarball,
    input.version,
    join(scratch, "unpacked"),
  );

  const cwd = join(scratch, "project");
  await mkdir(cwd, { recursive: true });
  await writeBytes(
    join(cwd, "package.json"),
    `{"name":"agentflow-update-smoke","private":true,"type":"module"}\n`,
    "smoke package.json",
  );
  const argv = candidateAddArguments(tarballPath);
  const install = await deps.run(argv, { cwd, env: input.env });
  if (install.code !== 0) {
    throw new CliError(
      `installing the candidate failed (exit ${install.code})${output(install)}`,
    );
  }

  const installed = join(cwd, "node_modules", ...CLI_PACKAGE.split("/"));
  const manifest = await readJsonFile(join(installed, "package.json"));
  if (
    !isRecord(manifest) ||
    manifest.name !== CLI_PACKAGE ||
    manifest.version !== input.version
  ) {
    throw new CliError("the installed candidate is not the requested release");
  }
  const script = executableScript(manifest);
  if (script === null)
    throw new CliError("the installed candidate has no executable");
  const scriptPath = join(installed, script);
  if (!isWithin(installed, scriptPath)) {
    throw new CliError("the installed candidate has an unsafe executable path");
  }
  if (!(await Bun.file(scriptPath).exists())) {
    throw new CliError("the installed candidate has no executable file");
  }

  // Run the executable Bun linked for the candidate: exactly what a consumer
  // of this package invokes. A link that escapes the installed package fails.
  const linked = join(cwd, "node_modules", ".bin", GLOBAL_BIN);
  const linkTarget = await readlinkOrNull(linked);
  if (
    linkTarget !== null &&
    !isWithin(installed, resolve(dirname(linked), linkTarget))
  ) {
    throw new CliError(
      `the installed executable resolves outside the candidate: ${linkTarget}`,
    );
  }
  const launched = linkTarget === null ? scriptPath : linked;
  const smoke = await deps.run([launched, "--version"], {
    cwd,
    env: input.env,
  });
  if (smoke.code !== 0) {
    throw new CliError(
      `the candidate executable exited ${smoke.code}${output(smoke)}`,
    );
  }
  if (versionIn(smoke) !== input.version) {
    throw new CliError(
      `the candidate executable did not report version ${input.version}${output(smoke)}`,
    );
  }
  return { tarball: tarballPath };
}

/**
 * Write the verified bytes to `<cache>/<version>/agentflow-<version>.tgz`,
 * reusing an existing file only when it hashes to the same integrity. The file
 * name is stable, so a repeated update for one version reuses one path.
 */
async function installIntoCache(input: Prove): Promise<string> {
  const target = cachedTarballPath(input.cache, input.version);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const directory = await lstat(dirname(target));
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) {
    throw new CliError("update version cache must be an owner-only directory");
  }
  try {
    await writeFile(target, input.tarball, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
    const existing = await lstat(target);
    if (!existing.isFile() || (existing.mode & 0o077) !== 0) {
      throw new CliError("the cached tarball is not a private regular file");
    }
  }
  const written = await readBytes(target);
  if (written === null || sha512(written) !== input.integrity) {
    throw new CliError(
      "the cached candidate tarball does not match its integrity",
    );
  }
  return target;
}

interface Activated {
  executable: string;
  /** null when the executable reported the expected release. */
  detail: string | null;
}

/**
 * Prove the executable that resolves from the global install is this
 * release, then run it. A launcher pointing outside the package, or a missing
 * entry point, fails activation so rollback runs; an executable that runs but
 * prints no version is reported rather than hidden.
 */
async function inspectActivated(
  deps: UpdateDependencies,
  root: string,
  binDir: string,
  version: string,
  cwd: string,
  env: UpdateEnv,
): Promise<Activated> {
  const packageRoot = realpathOrNull(globalPackageDirectory(root));
  if (packageRoot === null)
    throw new CliError("the activated package directory is missing");
  const launcher = globalBinPath(binDir);
  const linkTarget = await readlinkOrNull(launcher);
  if (linkTarget === null) {
    throw new CliError(
      `activation did not provision the global launcher ${launcher}`,
    );
  }
  const executable = resolveExecutable(launcher);
  if (executable === null || !isWithin(packageRoot, executable)) {
    throw new CliError(
      `the activated executable resolves outside the global package: ${String(executable ?? launcher)}`,
    );
  }
  const manifest = await readJsonFile(join(packageRoot, "package.json"));
  if (!isRecord(manifest) || manifest.version !== version) {
    throw new CliError(
      `the activated executable belongs to ${String(isRecord(manifest) ? manifest.version : undefined)}`,
    );
  }
  const script = executableScript(manifest);
  if (
    script === null ||
    !(await Bun.file(join(packageRoot, script)).exists())
  ) {
    throw new CliError(
      `the activated package has no executable ${String(script)}`,
    );
  }
  const ran = await deps.run([launcher, "--version"], { cwd, env });
  if (ran.code !== 0) {
    throw new CliError(
      `the activated executable exited ${ran.code}${output(ran)}`,
    );
  }
  return versionIn(ran) === version
    ? { executable, detail: null }
    : {
        executable,
        detail: `the activated executable ran but did not report ${version}${output(ran)}`,
      };
}

/** Reported version of a process run, or `null` when none is printed. */
function versionIn(run: ProcessResult): string | null {
  return VERSION_OUTPUT.exec(run.stdout)?.[2] ?? null;
}

/** Output of a run, folded into one bounded diagnostic line. */
function output(run: ProcessResult): string {
  const text = (run.stdout.trim() || run.stderr.trim()).replace(/\s+/g, " ");
  return text.length === 0 ? "" : `: ${text.slice(0, MAX_LOG_CHARS)}`;
}

const CANDIDATE_FILE = "candidate.tgz";

/** Private per-run scratch directory; a fresh UUID child cannot collide. */
function scratchDirectory(parent?: string): string {
  const base = parent ?? Bun.env.TMPDIR ?? Bun.env.TEMP ?? "/tmp";
  return join(resolve(base), `agentflow-update-${randomUUID()}`);
}

/** Deterministic staging directory for one version, inside the private cache. */
export function candidateDirectory(root: string, version: string): string {
  if (!SEMVER.test(version)) {
    throw new CliError(`unsafe candidate version ${JSON.stringify(version)}`);
  }
  return join(resolve(root), version);
}
function cachedTarballPath(root: string, version: string): string {
  return join(candidateDirectory(root, version), `agentflow-${version}.tgz`);
}

/**
 * Verify a downloaded tarball and unpack it into a clean directory. This is
 * the content proof used by `--check` paths and tests; installation and the
 * smoke run happen in `proveCandidate`.
 */
export async function stageCandidate(
  tarball: Uint8Array,
  version: string,
  destination: string,
): Promise<void> {
  await mkdir(destination, { recursive: true });
  await writeBytes(
    join(destination, CANDIDATE_FILE),
    tarball,
    "candidate tarball",
  );
  await verifyCandidate(tarball, version, join(destination, "unpacked"));
}

/** The executable script a package manifest declares. */
function executableScript(manifest: Record<string, unknown>): string | null {
  const bin = isRecord(manifest.bin) ? manifest.bin.agentflow : undefined;
  const value =
    typeof bin === "string" && bin.length > 0
      ? bin
      : typeof manifest.main === "string"
        ? manifest.main
        : undefined;
  return value === undefined ? null : value.replace(/^\.\//, "");
}

/** Prove the candidate archive is the requested agentflow release. */
async function verifyCandidate(
  tarball: Uint8Array,
  version: string,
  unpacked: string,
): Promise<void> {
  let members: string[];
  try {
    members = [...(await new Bun.Archive(tarball).files()).keys()];
  } catch {
    throw new CliError("the downloaded tarball is not a readable archive", {
      hint: "the current agentflow stays usable",
    });
  }
  if (members.length === 0) {
    throw new CliError("the downloaded tarball is empty", {
      hint: "the current agentflow stays usable",
    });
  }
  // Reactor safety: reject absolute or escaping member paths before unpack.
  for (const member of members) {
    if (
      member.startsWith("/") ||
      member.split("/").some((part) => part === ".." || part === ".")
    ) {
      throw new CliError(
        `the downloaded tarball has an unsafe entry ${member}`,
        {
          hint: "the current agentflow stays usable",
        },
      );
    }
  }
  await rm(unpacked, { recursive: true, force: true });
  await mkdir(unpacked, { recursive: true });
  try {
    await new Bun.Archive(tarball).extract(unpacked, { glob: "package/**" });
  } catch {
    throw new CliError("the downloaded tarball could not be unpacked", {
      hint: "the current agentflow stays usable",
    });
  }
  const manifest = await readJsonFile(
    join(unpacked, "package", "package.json"),
  );
  if (
    !isRecord(manifest) ||
    manifest.name !== CLI_PACKAGE ||
    manifest.version !== version
  ) {
    throw new CliError(
      "the downloaded tarball is not the requested agentflow version",
      {
        hint: "the current agentflow stays usable",
      },
    );
  }
  const script = executableScript(manifest);
  if (script === null) {
    throw new CliError("the downloaded tarball has no agentflow executable", {
      hint: "the current agentflow stays usable",
    });
  }
  const root = join(unpacked, "package");
  const scriptPath = join(root, script);
  if (!isWithin(root, scriptPath)) {
    throw new CliError("the downloaded tarball has an unsafe executable path", {
      hint: "the current agentflow stays usable",
    });
  }
  const scriptFile = Bun.file(scriptPath);
  if (!(await scriptFile.exists())) {
    throw new CliError("the downloaded tarball has no agentflow executable", {
      hint: "the current agentflow stays usable",
    });
  }
  const source = await scriptFile.text();
  if (!/^#!|export\s|import\s|Bun\./m.test(source)) {
    throw new CliError("the packaged agentflow executable looks empty", {
      hint: "the current agentflow stays usable",
    });
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return await Bun.file(path).json();
  } catch {
    return null;
  }
}

async function readBytes(path: string): Promise<Uint8Array | null> {
  try {
    return (await Bun.file(path).exists())
      ? new Uint8Array(await Bun.file(path).bytes())
      : null;
  } catch {
    return null;
  }
}

async function readlinkOrNull(path: string): Promise<string | null> {
  try {
    return await readlink(path);
  } catch {
    return null;
  }
}

function readlinkOrNullSync(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return null;
  }
}

function sha512(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** Version recorded in the global root's installed `@nones/agentflow`. */
export async function installedVersion(
  root: string | null,
): Promise<string | null> {
  if (root === null) return null;
  const path = join(
    root,
    "node_modules",
    ...CLI_PACKAGE.split("/"),
    "package.json",
  );
  let manifest: unknown;
  try {
    manifest = await Bun.file(path).json();
  } catch {
    return null;
  }
  if (!isRecord(manifest) || manifest.name !== CLI_PACKAGE) return null;
  return typeof manifest.version === "string" && SEMVER.test(manifest.version)
    ? manifest.version
    : null;
}

/**
 * The tarball the global `package.json` records for this package, when it is
 * an absolute `.tgz` path Bun wrote for a local install; otherwise `null`.
 */
export async function globalDependency(
  root: string | null,
): Promise<string | null> {
  if (root === null) return null;
  const manifest = await readJsonFile(join(root, "package.json"));
  if (!isRecord(manifest) || !isRecord(manifest.dependencies)) return null;
  const value = manifest.dependencies[CLI_PACKAGE];
  if (typeof value !== "string" || !isAbsolute(value)) return null;
  if (!value.endsWith(".tgz")) return null;
  return resolve(value);
}

/** `<scope>/.agentflow-backup`, the saved previous tree during one update. */
function backupDirectory(root: string): string {
  return join(resolve(root), "node_modules", SCOPE, ".agentflow-backup");
}

function parseChannel(version: string | undefined): {
  label: string;
  exact?: string;
} {
  if (version === undefined) return { label: DEFAULT_CHANNEL };
  if (SEMVER.test(version)) return { label: version, exact: version };
  if (/^[a-z][a-z0-9-]*$/.test(version)) return { label: version };
  throw new CliError(`"${version}" is neither a version nor a channel`, {
    hint: "pass --version 1.2.3 or a dist-tag such as latest",
  });
}

function registryTarball(value: unknown): string {
  if (typeof value !== "string") {
    throw new CliError("registry release has no tarball URL");
  }
  let url: URL;
  try {
    url = new URL(value, registryOrigin);
  } catch {
    throw new CliError("registry returned an invalid tarball URL");
  }
  if (url.origin !== new URL(registryOrigin).origin) {
    throw new CliError(
      `tarball origin ${url.origin} is not the registry origin`,
    );
  }
  return url.href;
}

function compareVersions(left: string, right: string): number {
  const parts = (value: string) =>
    value
      .replace(/^v/, "")
      .replace(/-.*$/, "")
      .split(".")
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < 3; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isWithin(base: string, target: string): boolean {
  const root = resolve(base);
  const path = resolve(target);
  return path === root || path.startsWith(`${root}${sep}`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

/** One bounded, timeout-guarded request; network failures keep the CLI usable. */
async function request(
  deps: UpdateDependencies,
  url: string,
): Promise<Response> {
  try {
    return await deps.fetch(url, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
  } catch {
    throw new CliError(
      `could not reach the registry at ${new URL(registryOrigin).host}`,
      {
        hint: "check network access; the current agentflow stays usable",
      },
    );
  }
}

async function readBoundedJson(
  response: Response,
  limit: number,
): Promise<unknown> {
  let bytes: ArrayBuffer;
  try {
    bytes = await response.arrayBuffer();
  } catch {
    throw new CliError("registry response could not be read");
  }
  if (bytes.byteLength > limit)
    throw new CliError("registry response is too large");
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new CliError("registry returned invalid JSON");
  }
}

/** Write a file with the intent in its error, never a bare fs failure. */
async function writeBytes(
  path: string,
  bytes: Uint8Array | string,
  what: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, bytes);
  } catch {
    throw new CliError(`could not write the ${what} to ${path}`);
  }
}

async function removeFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // A leftover lock only blocks the next run; surface nothing new here.
  }
}
