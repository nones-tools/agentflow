import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError } from "../errors";

/**
 * Descriptor-based built-in skill installer.
 *
 * The installer is deliberately small and dependency free:
 *
 * - a descriptor lists the packaged skills and the targets each one supports;
 * - adapters resolve a target root and the source tree, so tests inject
 *   synthetic fixtures instead of touching an agent's real skill directory;
 * - the installer copies regular files only, preserves `references/`, rejects
 *   symlinks and unsafe target paths, skips identical content, protects files
 *   the user edited after installation, and records per-root hashes.
 *
 * Packaging (archive inclusion) and CLI command wiring live outside this
 * module; both are separate integration steps.
 */

export const MANIFEST_SCHEMA = "agentflow.skills.manifest/1" as const;

/** File name of the descriptor that lists packaged skills. */
export const DESCRIPTOR_FILE = "descriptor.json";

export interface SkillDescriptor {
  /** Directory name under the source tree and under each target root. */
  name: string;
  /** Targets that can install this skill. */
  targets: readonly string[];
}

/** Provenance recorded in a skill manifest: where the bytes came from. */
export interface SkillProvenance {
  package: string;
  version: string;
  digest: string;
}

export interface SkillsDescriptor {
  skills: readonly SkillDescriptor[];
  /** Optional ordered list of supported targets, for help output. */
  targets?: readonly string[];
  /** Set for the release-matched copy shipped inside the CLI package. */
  source?: SkillProvenance;
}

export type SkillScope = "user" | "project";

export interface SkillTargetContext {
  target: string;
  scope: SkillScope;
  /** Private override used by tests. When set, it wins over the default. */
  root?: string;
}

export interface SkillTargetLocation {
  /** Absolute directory that directly contains each installed skill. */
  root: string;
}

export interface SkillTargetAdapter {
  name: string;
  resolve(context: SkillTargetContext): SkillTargetLocation;
  /** Per-root manifest that tracks managed files and installed version. */
  manifestPath(root: string): string;
  /** Absolute paths the installer must never write into (home, project). */
  protectedRoots(context: SkillTargetContext): string[];
  /** Files that make a directory look like this agent's skill location. */
  discoveryMarkers?(root: string): readonly string[];
}

// ---------------------------------------------------------------------------
// Source adapter
// ---------------------------------------------------------------------------

export type SkillEntryKind = "file" | "directory";

export interface SkillSourceEntry {
  kind: SkillEntryKind;
  /** Path relative to the skill directory, always POSIX separated. */
  path: string;
}

export interface SkillSourceAdapter {
  list(): Promise<readonly SkillDescriptor[]>;
  entries(name: string): Promise<readonly SkillSourceEntry[]>;
  /** Raw bytes for a regular file; symlinks are rejected by the adapter. */
  read(name: string, entry: string): Promise<Uint8Array>;
}

export interface FileSkillSourceOptions {
  /** Absolute directory that contains the skill directories. */
  root: string;
  /** Parsed descriptor; when omitted `root/descriptor.json` is read. */
  descriptor?: SkillsDescriptor;
}

export function readSkillsDescriptor(
  value: unknown,
  source = "<descriptor>",
): SkillsDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError(`skills descriptor ${source} must be a JSON object`);
  }
  const raw = value as Record<string, unknown>;
  const rawSkills = raw.skills;
  if (!Array.isArray(rawSkills) || rawSkills.length === 0) {
    throw new CliError(
      `skills descriptor ${source}: "skills" must be a non-empty array`,
    );
  }
  const seen = new Set<string>();
  const skills: SkillDescriptor[] = [];
  for (const item of rawSkills) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CliError(
        `skills descriptor ${source}: each skill must be an object`,
      );
    }
    const entry = item as Record<string, unknown>;
    const name = entry.name;
    if (typeof name !== "string" || !isSafeSkillName(name)) {
      throw new CliError(
        `skills descriptor ${source}: invalid skill name ${JSON.stringify(name)}`,
      );
    }
    if (seen.has(name)) {
      throw new CliError(
        `skills descriptor ${source}: duplicate skill "${name}"`,
      );
    }
    seen.add(name);
    const targets = nameList(
      entry.targets,
      `skills descriptor ${source}: skill "${name}" needs a non-empty "targets" array`,
    );
    skills.push({ name, targets });
  }
  const descriptor: SkillsDescriptor = { skills };
  if (raw.targets !== undefined) {
    descriptor.targets = nameList(
      raw.targets,
      `skills descriptor ${source}: "targets" must be a non-empty array`,
    );
  }
  if (raw.source !== undefined) {
    descriptor.source = readProvenance(raw.source, source);
  }
  return descriptor;
}

function readProvenance(value: unknown, source: string): SkillProvenance {
  const bad = (what: string) =>
    new CliError(`skills descriptor ${source}: "source" ${what}`);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw bad("must be an object");
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw bad("needs a package name");
  }
  if (
    typeof raw.version !== "string" ||
    raw.version.trim().length === 0 ||
    raw.version.length > 64
  ) {
    throw bad("needs a version");
  }
  if (
    typeof raw.digest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(raw.digest)
  ) {
    throw bad("needs a sha256 digest");
  }
  return { package: raw.package, version: raw.version, digest: raw.digest };
}

function nameList(value: unknown, message: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new CliError(message);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isSafeSkillName(item)) {
      throw new CliError(`${message.replace(/^.*?: /, "")}: invalid name`);
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * Source adapter over a plain directory tree. Used by packaged tests and by
 * any caller that has an unpacked skill tree. Symlinks anywhere in the tree
 * are rejected instead of followed.
 */
export function createFileSkillSource(
  options: FileSkillSourceOptions,
): SkillSourceAdapter {
  const root = resolve(options.root);
  const descriptor = options.descriptor;

  async function list(): Promise<readonly SkillDescriptor[]> {
    if (descriptor) return descriptor.skills;
    const path = join(root, DESCRIPTOR_FILE);
    if (!(await Bun.file(path).exists())) {
      throw new CliError(`skills source ${root} has no ${DESCRIPTOR_FILE}`, {
        hint: "packaged skills must ship a descriptor listing every skill",
      });
    }
    let parsed: unknown;
    try {
      parsed = await Bun.file(path).json();
    } catch (error) {
      throw new CliError(`invalid JSON in ${path}: ${errorMessage(error)}`);
    }
    return readSkillsDescriptor(parsed, path).skills;
  }

  return {
    list,
    async entries(name) {
      const skillDir = resolve(root, ...assertSkillName(name).split("/"));
      const stat = await lstatOrNull(skillDir);
      if (!stat || !stat.isDirectory()) {
        throw new CliError(`packaged skill not found: ${skillDir}`);
      }
      const out: SkillSourceEntry[] = [];
      await walkSource(skillDir, "", out);
      if (!out.some((entry) => entry.path === "SKILL.md")) {
        throw new CliError(`packaged skill has no SKILL.md: ${skillDir}`);
      }
      return out.sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
    },
    async read(name, entry) {
      const rel = normalizeEntryPath(entry);
      const skillDir = resolve(root, assertSkillName(name));
      const absolute = resolve(skillDir, ...rel.split("/"));
      assertWithin(skillDir, absolute, "skill source entry");
      const stat = await lstatOrNull(absolute);
      if (!stat || stat.isSymbolicLink()) {
        throw new CliError(
          `skill source entry is a symlink or missing: ${rel}`,
        );
      }
      if (!stat.isFile()) {
        throw new CliError(`skill source entry is not a regular file: ${rel}`);
      }
      // Exact bytes, without the CLI's BOM-stripping text helper.
      return new Uint8Array(await Bun.file(absolute).arrayBuffer());
    },
  };
}

async function walkSource(
  directory: string,
  prefix: string,
  out: SkillSourceEntry[],
): Promise<void> {
  const names = await Array.fromAsync(
    new Bun.Glob("*").scan({ cwd: directory, dot: true, onlyFiles: false }),
  );
  for (const name of names.sort()) {
    const absolute = join(directory, name);
    const entryPath = prefix.length === 0 ? name : `${prefix}/${name}`;
    const stat = await lstatOrNull(absolute);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new CliError(`skill source contains a symlink: ${entryPath}`, {
        hint: "packaged skills must contain regular files and directories only",
      });
    }
    if (stat.isDirectory()) {
      out.push({ kind: "directory", path: entryPath });
      await walkSource(absolute, entryPath, out);
      continue;
    }
    if (stat.isFile()) {
      out.push({ kind: "file", path: entryPath });
      continue;
    }
    throw new CliError(`skill source has an unsupported entry: ${entryPath}`);
  }
}

// ---------------------------------------------------------------------------
// Plan and result shapes
// ---------------------------------------------------------------------------

export type SkillFileAction = "install" | "unchanged" | "skip-conflict";

export interface SkillFilePlan {
  entry: string;
  action: SkillFileAction;
  /** A backup is written before replacing this file. */
  backup: boolean;
}

export type SkillInstallState =
  "install" | "upgrade" | "unchanged" | "conflict" | "invalid-destination";

export interface SkillPlan {
  name: string;
  target: string;
  scope: SkillScope;
  destination: string;
  version: string;
  installedVersion: string | null;
  state: SkillInstallState;
  files: SkillFilePlan[];
  conflicts: string[];
  error: string | null;
}

export type SkillResultAction =
  "installed" | "upgraded" | "unchanged" | "conflict" | "rejected";

export interface SkillResult {
  ok: boolean;
  name: string;
  target: string;
  scope: SkillScope;
  destination: string;
  action: SkillResultAction;
  version: string | null;
  installedVersion: string | null;
  written: string[];
  unchanged: string[];
  conflicts: string[];
  backups: string[];
  error: string | null;
}

export interface SkillListEntry {
  name: string;
  targets: string[];
  versions: { target: string; version: string | null; installed: boolean }[];
}

export interface SkillInstallOptions {
  /** One skill name; mutually exclusive with `all`. */
  name?: string;
  all?: boolean;
  target: string;
  scope: SkillScope;
  /** Version recorded for every file written by this run. */
  version: string;
  /** Explicit replacement of locally edited files, with backups. */
  replaceConflicts?: boolean;
  dryRun?: boolean;
  /** Private override of the target root, used by tests. */
  root?: string;
}

export interface SkillInstallerConfig {
  descriptor: SkillsDescriptor;
  source: SkillSourceAdapter;
  targets: SkillTargetAdapter[];
}

export type SkillInstallOutcome =
  | { status: "planned"; plans: SkillPlan[] }
  | { status: "dry-run"; plans: SkillPlan[] }
  | { status: "applied"; plans: SkillPlan[]; results: SkillResult[] };

export interface SkillListOptions {
  scope: SkillScope;
  /** Private override of the target root, used by tests. */
  root?: string;
}

export function createSkillInstaller(config: SkillInstallerConfig) {
  const descriptor = readSkillsDescriptor(config.descriptor);
  const targets = new Map<string, SkillTargetAdapter>();
  for (const adapter of config.targets) {
    if (!isSafeSkillName(adapter.name)) {
      throw new CliError(`invalid skill target adapter name ${adapter.name}`);
    }
    if (targets.has(adapter.name)) {
      throw new CliError(`duplicate skill target adapter ${adapter.name}`);
    }
    targets.set(adapter.name, adapter);
  }

  function pickTarget(name: string): SkillTargetAdapter {
    const adapter = targets.get(name);
    if (!adapter) {
      throw new CliError(`unknown skill target "${name}"`, {
        hint: `supported targets: ${[...targets.keys()].sort().join(", ") || "<none>"}`,
      });
    }
    return adapter;
  }

  function pickSkills(options: {
    name?: string;
    all?: boolean;
  }): SkillDescriptor[] {
    if (options.name !== undefined && options.all) {
      throw new CliError("pass a skill name or --all, not both");
    }
    if (options.name !== undefined) {
      const skill = descriptor.skills.find(
        (item) => item.name === options.name,
      );
      if (!skill) {
        throw new CliError(`unknown packaged skill "${options.name}"`, {
          hint: `packaged skills: ${descriptor.skills
            .map((item) => item.name)
            .sort()
            .join(", ")}`,
        });
      }
      return [skill];
    }
    if (options.all) return [...descriptor.skills];
    throw new CliError("skill install needs a skill name or --all", {
      hint: "run `agentflow skill list` to see packaged skills",
    });
  }

  function context(
    adapter: SkillTargetAdapter,
    options: SkillInstallOptions,
  ): SkillTargetContext {
    if (
      typeof options.version !== "string" ||
      options.version.trim().length === 0
    ) {
      throw new CliError("skill install needs a version to record");
    }
    if (options.scope !== "user" && options.scope !== "project") {
      throw new CliError(`invalid skill scope "${options.scope}"`);
    }
    return { target: adapter.name, scope: options.scope, root: options.root };
  }

  function location(
    adapter: SkillTargetAdapter,
    ctx: SkillTargetContext,
  ): SkillTargetLocation {
    const resolved = adapter.resolve(ctx);
    assertAbsoluteRoot(resolved.root, "skill target root");
    if (
      ctx.root !== undefined &&
      !isWithin(ctx.root, resolved.root) &&
      resolve(ctx.root) !== resolved.root
    ) {
      throw new CliError(
        `skill target "${adapter.name}" resolved outside the requested root`,
        { hint: `root: ${resolve(ctx.root)}` },
      );
    }
    for (const protectedRoot of adapter.protectedRoots(ctx)) {
      if (samePath(protectedRoot, resolved.root)) {
        throw new CliError(
          `skill target "${adapter.name}" resolves to a protected location`,
          { hint: "pass a private root when testing the installer" },
        );
      }
    }
    return { root: resolve(resolved.root) };
  }

  async function list(
    options: SkillListOptions = { scope: "user" },
  ): Promise<SkillListEntry[]> {
    // A skill is installable when it exists in either the descriptor or the
    // adapter's own enumeration; report everything so packaging drift is
    // visible instead of failing the whole list.
    const names = new Set(descriptor.skills.map((skill) => skill.name));
    for (const skill of await config.source.list()) names.add(skill.name);
    const entries: SkillListEntry[] = [];
    for (const name of [...names].sort()) {
      const fromDescriptor = descriptor.skills.find(
        (skill) => skill.name === name,
      );
      const supported = fromDescriptor?.targets ?? [...targets.keys()];
      const versions: SkillListEntry["versions"] = [];
      for (const adapter of sortedTargets()) {
        if (!supported.includes(adapter.name)) continue;
        const resolved = adapter.resolve({
          target: adapter.name,
          scope: options.scope,
          root: options.root,
        });
        const manifest = await readManifest(
          adapter.manifestPath(resolve(resolved.root)),
        );
        const record = manifest.skills[name];
        versions.push({
          target: adapter.name,
          version: record?.version ?? null,
          installed: record !== undefined,
        });
      }
      entries.push({ name, targets: [...supported], versions });
    }
    return entries;
  }

  async function plan(options: SkillInstallOptions): Promise<SkillPlan[]> {
    const adapter = pickTarget(options.target);
    const ctx = context(adapter, options);
    const root = location(adapter, ctx).root;
    const manifest = await readManifest(adapter.manifestPath(root));
    const plans: SkillPlan[] = [];
    for (const skill of pickSkills(options)) {
      plans.push(await planSkill(skill, options, adapter, root, manifest));
    }
    return plans;
  }

  async function planSkill(
    skill: SkillDescriptor,
    options: SkillInstallOptions,
    adapter: SkillTargetAdapter,
    root: string,
    manifest: SkillManifest,
  ): Promise<SkillPlan> {
    const destination = resolve(root, skill.name);
    const record = manifest.skills[skill.name];
    const base: SkillPlan = {
      name: skill.name,
      target: adapter.name,
      scope: options.scope,
      destination,
      version: options.version,
      installedVersion: record?.version ?? null,
      state: "install",
      files: [],
      conflicts: [],
      error: null,
    };
    const reject = (message: string): SkillPlan => ({
      ...base,
      state: "invalid-destination",
      error: message,
    });

    if (!skill.targets.includes(adapter.name)) {
      return reject(
        `skill "${skill.name}" does not support target "${adapter.name}"`,
      );
    }
    if (!isWithin(root, destination)) {
      return reject("skill destination escapes the target root");
    }
    if (await hasSymlinkComponent(root, skill.name)) {
      return reject("skill destination traverses a symlink");
    }
    const destinationStat = await lstatOrNull(destination);
    if (destinationStat && !destinationStat.isDirectory()) {
      return reject("skill destination is not a directory");
    }

    const entries = await config.source.entries(skill.name);
    const managed = record?.files ?? {};
    const files: SkillFilePlan[] = [];
    for (const entry of entries) {
      if (entry.kind === "directory") {
        const rel = normalizeEntryPath(entry.path);
        const absolute = resolve(destination, ...rel.split("/"));
        if (!isWithin(destination, absolute)) {
          return reject(`directory entry ${rel} escapes the skill`);
        }
        const existing = await lstatOrNull(absolute);
        if (existing?.isSymbolicLink()) {
          return reject(
            `refusing to install through symlinked directory ${rel}`,
          );
        }
        if (existing && !existing.isDirectory()) {
          return reject(
            `directory entry ${rel} conflicts with an existing file`,
          );
        }
        continue;
      }
      const rel = normalizeEntryPath(entry.path);
      const absolute = resolve(destination, ...rel.split("/"));
      if (!isWithin(destination, absolute)) {
        return reject(`file entry ${rel} escapes the skill`);
      }
      if (await hasSymlinkComponent(destination, rel)) {
        return reject(`refusing to install through symlinked path ${rel}`);
      }
      const existing = await lstatOrNull(absolute);
      const desired = digest(await config.source.read(skill.name, rel));
      if (!existing) {
        files.push({ entry: rel, action: "install", backup: false });
        continue;
      }
      if (!existing.isFile()) {
        return reject(`unexpected filesystem entry at ${rel}`);
      }
      const actual = digest(
        new Uint8Array(await Bun.file(absolute).arrayBuffer()),
      );
      if (actual === desired) {
        files.push({ entry: rel, action: "unchanged", backup: false });
        continue;
      }
      // Content differs. A managed file that no longer matches its recorded
      // digest was edited by the user: protect it unless explicitly replaced.
      // A managed file that still matches its digest is a normal upgrade.
      const userEdited =
        managed[rel] !== undefined && managed[rel].digest !== actual;
      if (userEdited && !options.replaceConflicts) {
        base.conflicts.push(rel);
        files.push({ entry: rel, action: "skip-conflict", backup: false });
        continue;
      }
      // An unmanaged existing file whose content differs is preserved too.
      if (managed[rel] === undefined && !options.replaceConflicts) {
        base.conflicts.push(rel);
        files.push({ entry: rel, action: "skip-conflict", backup: false });
        continue;
      }
      files.push({
        entry: rel,
        action: "install",
        backup: userEdited,
      });
    }

    base.files = files;
    if (base.conflicts.length > 0) {
      base.state = "conflict";
    } else if (files.some((file) => file.action === "install")) {
      base.state = record === undefined ? "install" : "upgrade";
    } else {
      base.state = "unchanged";
    }
    return base;
  }

  async function install(
    options: SkillInstallOptions,
  ): Promise<SkillInstallOutcome> {
    const adapter = pickTarget(options.target);
    const ctx = context(adapter, options);
    const root = location(adapter, ctx).root;
    const manifest = await readManifest(adapter.manifestPath(root));
    const plans: SkillPlan[] = [];
    for (const skill of pickSkills(options)) {
      plans.push(await planSkill(skill, options, adapter, root, manifest));
    }

    if (options.dryRun) return { status: "dry-run", plans };
    if (plans.some((item) => item.state === "invalid-destination")) {
      return { status: "planned", plans };
    }
    const blocked = plans.some(
      (item) =>
        item.state === "conflict" &&
        !(options.replaceConflicts && item.conflicts.length > 0),
    );
    if (blocked) return { status: "planned", plans };

    const nextManifest: SkillManifest = {
      schema: MANIFEST_SCHEMA,
      target: adapter.name,
      scope: options.scope,
      root,
      ...(descriptor.source ? { source: descriptor.source } : {}),
      skills: { ...manifest.skills },
    };
    const results: SkillResult[] = [];

    for (const item of plans) {
      if (item.state === "invalid-destination") {
        results.push(rejected(item, options.scope));
        continue;
      }
      const previous = nextManifest.skills[item.name];
      const files: Record<string, SkillManifestFile> = {
        ...(previous?.files ?? {}),
      };
      const written: string[] = [];
      const unchanged: string[] = [];
      const conflicts: string[] = [];
      const backups: string[] = [];

      for (const file of item.files) {
        if (file.action === "unchanged") {
          unchanged.push(file.entry);
          continue;
        }
        if (file.action === "skip-conflict") {
          conflicts.push(file.entry);
          continue;
        }
        const absolute = resolve(item.destination, ...file.entry.split("/"));
        assertWithin(item.destination, absolute, "skill entry");
        const bytes = await config.source.read(item.name, file.entry);
        await mkdir(dirname(absolute), { recursive: true });
        const existing = await lstatOrNull(absolute);
        if (existing?.isSymbolicLink()) {
          throw new CliError(
            `refusing to replace symlink ${file.entry} in ${item.destination}`,
          );
        }
        if (file.backup && existing?.isFile()) {
          const backupPath = `${absolute}.agentflow-backup`;
          await Bun.write(backupPath, await Bun.file(absolute).bytes(), {
            createPath: true,
          });
          backups.push(backupPath);
        }
        await Bun.write(absolute, bytes);
        // Record what is actually on disk, so the next run can tell a managed
        // file from a user edit.
        files[file.entry] = {
          digest: digest(
            new Uint8Array(await Bun.file(absolute).arrayBuffer()),
          ),
        };
        written.push(file.entry);
      }

      if (Object.keys(files).length > 0) {
        nextManifest.skills[item.name] = { version: item.version, files };
      }
      const action: SkillResultAction =
        conflicts.length > 0
          ? "conflict"
          : written.length === 0
            ? "unchanged"
            : item.state === "upgrade"
              ? "upgraded"
              : "installed";
      results.push({
        ok: conflicts.length === 0,
        name: item.name,
        target: adapter.name,
        scope: options.scope,
        destination: item.destination,
        action,
        version: nextManifest.skills[item.name]?.version ?? null,
        installedVersion: item.installedVersion,
        written,
        unchanged,
        conflicts,
        backups,
        error:
          conflicts.length > 0
            ? "existing files were preserved; pass --replace to overwrite with a backup"
            : null,
      });
    }

    const targetManifestPath = adapter.manifestPath(root);
    await mkdir(dirname(targetManifestPath), { recursive: true });
    await Bun.write(
      targetManifestPath,
      `${JSON.stringify(nextManifest, null, 2)}\n`,
      {
        createPath: true,
      },
    );
    return { status: "applied", plans, results };
  }

  function sortedTargets(): SkillTargetAdapter[] {
    return [...targets.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  return { list, plan, install };
}

function rejected(item: SkillPlan, scope: SkillScope): SkillResult {
  return {
    ok: false,
    name: item.name,
    target: item.target,
    scope,
    destination: item.destination,
    action: "rejected",
    version: null,
    installedVersion: item.installedVersion,
    written: [],
    unchanged: [],
    conflicts: [],
    backups: [],
    error: item.error,
  };
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface SkillManifestFile {
  digest: string;
}

export interface SkillManifestSkill {
  version: string;
  files: Record<string, SkillManifestFile>;
}

export interface SkillManifest {
  schema: typeof MANIFEST_SCHEMA;
  target: string;
  scope: SkillScope;
  /** Absolute root this manifest tracks; manifests are per root. */
  root: string;
  /** Copied from the descriptor that produced this install, when present. */
  source?: SkillProvenance;
  skills: Record<string, SkillManifestSkill>;
}

export async function readManifest(path: string): Promise<SkillManifest> {
  const file = Bun.file(path);
  if (!(await file.exists())) return emptyManifest(resolve(dirname(path)));
  let parsed: unknown;
  try {
    parsed = await file.json();
  } catch (error) {
    throw new CliError(
      `invalid skill manifest ${path}: ${errorMessage(error)}`,
      {
        hint: "remove the manifest to reinstall skills from scratch",
      },
    );
  }
  return validateManifest(parsed, path);
}

export function validateManifest(
  value: unknown,
  source = "<manifest>",
): SkillManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError(`skill manifest ${source} must be a JSON object`);
  }
  const raw = value as Record<string, unknown>;
  if (raw.schema !== MANIFEST_SCHEMA) {
    throw new CliError(`skill manifest ${source} has an unsupported schema`);
  }
  if (typeof raw.target !== "string" || !isSafeSkillName(raw.target)) {
    throw new CliError(`skill manifest ${source} has an invalid target`);
  }
  if (raw.scope !== "user" && raw.scope !== "project") {
    throw new CliError(`skill manifest ${source} has an invalid scope`);
  }
  if (
    typeof raw.root !== "string" ||
    !isAbsolute(raw.root) ||
    hasDotSegment(raw.root)
  ) {
    throw new CliError(`skill manifest ${source} has an unsafe root`);
  }
  const rawSkills = raw.skills;
  if (!rawSkills || typeof rawSkills !== "object" || Array.isArray(rawSkills)) {
    throw new CliError(`skill manifest ${source} has no skills object`);
  }
  const skills: Record<string, SkillManifestSkill> = {};
  for (const [name, item] of Object.entries(
    rawSkills as Record<string, unknown>,
  )) {
    if (!isSafeSkillName(name)) {
      throw new CliError(`skill manifest ${source} has an invalid skill name`);
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CliError(`skill manifest ${source}: ${name} must be an object`);
    }
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.version !== "string" ||
      entry.version.trim().length === 0
    ) {
      throw new CliError(`skill manifest ${source}: ${name} needs a version`);
    }
    if (
      !entry.files ||
      typeof entry.files !== "object" ||
      Array.isArray(entry.files)
    ) {
      throw new CliError(`skill manifest ${source}: ${name} needs files`);
    }
    const files: Record<string, SkillManifestFile> = {};
    for (const [rel, meta] of Object.entries(
      entry.files as Record<string, unknown>,
    )) {
      let normalized: string;
      try {
        normalized = normalizeEntryPath(rel);
      } catch {
        throw new CliError(
          `skill manifest ${source}: ${name}/${rel} is unsafe`,
        );
      }
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
        throw new CliError(
          `skill manifest ${source}: ${name}/${rel} is invalid`,
        );
      }
      const value = (meta as Record<string, unknown>).digest;
      if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) {
        throw new CliError(
          `skill manifest ${source}: ${name}/${rel} has no digest`,
        );
      }
      files[normalized] = { digest: value };
    }
    skills[name] = { version: entry.version, files };
  }
  return {
    schema: MANIFEST_SCHEMA,
    target: raw.target,
    scope: raw.scope,
    root: resolve(raw.root),
    ...(raw.source !== undefined
      ? { source: readProvenance(raw.source, source) }
      : {}),
    skills,
  };
}

function emptyManifest(root: string): SkillManifest {
  return {
    schema: MANIFEST_SCHEMA,
    target: "",
    scope: "user",
    root,
    skills: {},
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function isSafeSkillName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0 || name.length > 128) {
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

function assertSkillName(name: string): string {
  if (!isSafeSkillName(name)) {
    throw new CliError(`invalid skill name ${JSON.stringify(name)}`);
  }
  return name;
}

/** Validate a POSIX relative entry path and return it unchanged. */
export function normalizeEntryPath(entry: string): string {
  if (typeof entry !== "string" || entry.length === 0) {
    throw new CliError("skill entry path must be a non-empty relative path");
  }
  if (entry.includes("\\") || entry.includes("\0")) {
    throw new CliError(`unsafe skill entry path: ${JSON.stringify(entry)}`);
  }
  if (entry.startsWith("/")) {
    throw new CliError(`skill entry path must be relative: ${entry}`);
  }
  for (const part of entry.split("/")) {
    if (part.length === 0 || part === "." || part === "..") {
      throw new CliError(`unsafe skill entry path: ${entry}`);
    }
  }
  return entry;
}

export function isWithin(base: string, target: string): boolean {
  const rel = relative(resolve(base), resolve(target));
  if (rel.length === 0) return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

function hasDotSegment(path: string): boolean {
  return path
    .split(sep)
    .filter(Boolean)
    .some((segment) => segment === "." || segment === "..");
}

function assertAbsoluteRoot(
  root: string | undefined,
  label: string,
): asserts root is string {
  if (typeof root !== "string" || root.length === 0 || !isAbsolute(root)) {
    throw new CliError(`${label} must be an absolute path`);
  }
  if (hasDotSegment(root)) {
    throw new CliError(`unsafe ${label}: ${root}`);
  }
}

function assertWithin(base: string, target: string, label: string): void {
  if (!isWithin(base, target)) {
    throw new CliError(`${label} escapes ${base}: ${target}`);
  }
}

/**
 * True when any existing path segment below `base` is a symlink. Missing
 * segments are safe: the installer creates real directories for them.
 */
async function hasSymlinkComponent(
  base: string,
  rel: string,
): Promise<boolean> {
  if (rel.length === 0) return false;
  let current = resolve(base);
  for (const segment of rel.split("/")) {
    current = resolve(current, segment);
    const stat = await lstatOrNull(current);
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
