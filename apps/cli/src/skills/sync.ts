import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { CliError } from "../errors";
import {
  compareSkillTrees,
  describeSkillTree,
  skillTreeDigest,
} from "./package-source";

/**
 * Regenerate the release-matched skill copy shipped inside the CLI package.
 *
 * The canonical repository source is `skills/`. The published package contains
 * the same tree at `apps/cli/src/skills/skills/`, because a package must ship
 * every file it installs. Instead of maintaining two copies by hand, the copy
 * is generated here: the canonical tree is validated, both trees are compared,
 * and only the drifted files are rewritten. The copy's `descriptor.json` records
 * the canonical tree digest in `source` so the pack tests can detect a stale
 * copy without reading the repository tree.
 *
 * Usage: `bun apps/cli/src/skills/sync.ts [--check]`
 */

const moduleDirectory = import.meta.dir;
const repositoryRoot = resolve(moduleDirectory, "..", "..");
const canonicalRoot = join(repositoryRoot, "skills");
const packagedRoot = join(moduleDirectory, "skills");
const DESCRIPTOR_FILE = "descriptor.json";

export interface SyncOptions {
  canonicalRoot?: string;
  packagedRoot?: string;
  /** Provenance written into the packaged descriptor's `source`. */
  packageName?: string;
  /** Package version recorded in the provenance. */
  version?: string;
  /** Compare only; report what would change and never write. */
  check?: boolean;
}

export interface SyncResult {
  changed: string[];
  identical: boolean;
  digest: string;
}

export async function syncSkillTree(
  options: SyncOptions = {},
): Promise<SyncResult> {
  const canonical = options.canonicalRoot ?? canonicalRoot;
  const packaged = options.packagedRoot ?? packagedRoot;
  const packageName = options.packageName ?? "@nones/agentflow";
  const version = options.version ?? (await cliVersion());
  const check = options.check ?? false;

  // Validate the canonical tree first: a broken source must not be copied.
  const sourceReport = await describeSkillTree(canonical);
  const sourceIssues = [
    ...(sourceReport.missing.length > 0
      ? [`missing skills: ${sourceReport.missing.join(", ")}`]
      : []),
    ...(sourceReport.unlisted.length > 0
      ? [`undeclared directories: ${sourceReport.unlisted.join(", ")}`]
      : []),
  ];
  if (sourceIssues.length > 0) {
    throw new CliError(`canonical skills in ${canonical} are inconsistent`, {
      hint: sourceIssues.join("; "),
    });
  }
  const descriptor = (await Bun.file(
    join(canonical, DESCRIPTOR_FILE),
  ).json()) as Record<string, unknown>;
  const digest = await skillTreeDigest(canonical);

  const changed = new Set<string>();
  const expected = new Set(await listFiles(canonical));
  for (const file of expected) {
    if (file === DESCRIPTOR_FILE) continue;
    const target = join(packaged, ...file.split("/"));
    const source = await Bun.file(join(canonical, ...file.split("/"))).bytes();
    const current = (await Bun.file(target).exists())
      ? await Bun.file(target).bytes()
      : null;
    if (current !== null && Bun.deepEquals(current, source)) continue;
    changed.add(file);
    if (check) continue;
    await writeAtomic(target, source);
  }
  // Remove packaged files the canonical tree no longer has.
  for (const file of await listFiles(packaged)) {
    if (file === DESCRIPTOR_FILE) continue;
    if (expected.has(file)) continue;
    changed.add(file);
    if (!check) await rm(join(packaged, ...file.split("/")), { force: true });
  }

  const packagedDescriptor = {
    ...descriptor,
    ...(version === undefined
      ? {}
      : { source: { package: packageName, version, digest } }),
  };
  const descriptorText = JSON.stringify(packagedDescriptor, null, 2);
  const currentText = (await Bun.file(join(packaged, DESCRIPTOR_FILE)).exists())
    ? await Bun.file(join(packaged, DESCRIPTOR_FILE)).text()
    : null;
  // Compare parsed JSON, so formatting differences never count as drift.
  const unchangedText =
    currentText !== null && sameJson(currentText, descriptorText);
  if (!unchangedText) {
    changed.add(DESCRIPTOR_FILE);
    if (!check) {
      await writeAtomic(
        join(packaged, DESCRIPTOR_FILE),
        new TextEncoder().encode(`${descriptorText}\n`),
      );
    }
  }

  const sorted = [...changed].sort();
  if (!check && sorted.length > 0) {
    const drift = await compareSkillTrees(canonical, packaged);
    if (drift !== undefined) {
      throw new CliError(
        `skill sync left the packaged tree inconsistent: ${drift}`,
      );
    }
  }
  return { changed: sorted, identical: sorted.length === 0, digest };
}

/** Copy the canonical tree into the package. Returns the files rewritten. */
export async function syncPackagedSkills(): Promise<SyncResult> {
  return syncSkillTree();
}

/**
 * Fail when the packaged copy is stale. Used by pack tests and packed-consumer
 * checks so a release can never ship skills that differ from `skills/`.
 */
export async function assertPackagedSkillsMatch(
  canonical = canonicalRoot,
  packaged = packagedRoot,
): Promise<string> {
  const report = await compareSkillTrees(canonical, packaged);
  if (report !== undefined) {
    throw new CliError(`packaged skills are stale: ${report}`, {
      hint: "run `bun run scripts/sync-skills.ts` and commit the result",
    });
  }
  const expected = await skillTreeDigest(canonical);
  const descriptor = (await Bun.file(
    join(packaged, DESCRIPTOR_FILE),
  ).json()) as {
    source?: { digest?: unknown };
  };
  if (descriptor.source?.digest !== expected) {
    throw new CliError(
      "the packaged skill descriptor has a stale source digest",
      { hint: "run `bun run scripts/sync-skills.ts` and commit the result" },
    );
  }
  return expected;
}

/** True when two JSON documents are structurally equal. */
function sameJson(left: string, right: string): boolean {
  try {
    return Bun.deepEquals(JSON.parse(left), JSON.parse(right));
  } catch {
    return false;
  }
}

/** Every regular file under `root`, POSIX separated and sorted. */
async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for await (const file of new Bun.Glob("**/*").scan({
    cwd: root,
    dot: true,
  })) {
    out.push(file);
  }
  return out.sort();
}

/** Write through a sibling temp file so readers never see a partial tree. */
async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.agentflow-tmp`;
  await Bun.write(temp, bytes, { createPath: true });
  await rename(temp, path);
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const result = await syncSkillTree({ check });
  const target = relative(repositoryRoot, packagedRoot);
  if (result.identical) {
    console.log(`${target} already matches skills/ (${result.digest})`);
  } else if (check) {
    console.log(`${target} is stale:`);
    for (const file of result.changed) console.log(`  ${file}`);
    console.log("run `bun apps/cli/src/skills/sync.ts` to resynchronize");
    process.exitCode = 1;
  } else {
    console.log(`synced ${target} from skills/ (${result.digest})`);
    for (const file of result.changed) console.log(`  ${file}`);
  }
}

/** The CLI package version, read from its package manifest. */
async function cliVersion(): Promise<string> {
  const path = join(repositoryRoot, "apps", "cli", "package.json");
  try {
    const parsed: unknown = await Bun.file(path).json();
    if (parsed && typeof parsed === "object") {
      const version = (parsed as Record<string, unknown>).version;
      if (typeof version === "string" && version.length > 0) return version;
    }
  } catch {
    // Fall through: a provenance version is informational, not install input.
  }
  return "0.0.0";
}
