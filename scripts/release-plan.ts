/**
 * Decide whether a `push` to the canonical `main` should publish the lockstep
 * set, and turn a manual `workflow_dispatch` into the same plan.
 *
 * The plan is the only place a push can start a release. It reads the
 * canonical root and workspace manifests at the pushed commit and at the
 * previous commit, so ordinary pushes that keep the version skip packing,
 * npm and GitHub entirely. Version decreases and skew fail before anything
 * is built.
 *
 * Usage (stdout is key=value for `$GITHUB_OUTPUT`; diagnostics go to stderr):
 * `bun scripts/release-plan.ts`
 *
 * Inputs come from the workflow as environment variables: `EVENT_NAME`,
 * `REPOSITORY`, `REF`, `PUSH_BEFORE`, `PUSH_AFTER` (or `SHA`), and, for
 * `workflow_dispatch`, `DISPATCH_NPM`, `DISPATCH_GITHUB_RELEASE` and
 * `DISPATCH_VERSION`.
 */

import { workspaceDirectories } from "./packages";

export const canonicalRepository = "nones-tools/agentflow";
export const canonicalRef = "refs/heads/main";
export const npmActions = ["none", "stage", "publish"] as const;
export type NpmAction = (typeof npmActions)[number];

/**
 * The root manifest and every workspace that moves in lockstep. The workspace
 * paths come from `packages.ts`, so the guard and the release pack the same
 * set. The plan job loads only relative source and Node built-ins.
 */
export const lockstepManifests: readonly string[] = [
  "package.json",
  ...[...workspaceDirectories.values()].map(
    (directory) => `${directory}/package.json`,
  ),
];

export interface ManifestVersion {
  path: string;
  version: string;
}

export interface ReleasePlan {
  release: boolean;
  version: string;
  npm: NpmAction;
  githubRelease: boolean;
}

export interface PushEvent {
  repository: string;
  ref: string;
  before: string;
  after: string;
  sha: string;
}

const shaPattern = /^[0-9a-f]{40}$/u;
const versionPattern =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u;

/** One version must cover the root and all workspaces present in that release. */
export function lockstepVersion(
  manifests: readonly ManifestVersion[],
  source: string,
  expectedPaths = lockstepManifests,
) {
  if (manifests.length !== expectedPaths.length)
    throw new Error(
      `Expected ${expectedPaths.length} lockstep manifests at ${source}, found ${manifests.length}`,
    );

  const paths = new Set(manifests.map(({ path }) => path));
  for (const expected of expectedPaths) {
    if (!paths.has(expected))
      throw new Error(`Missing lockstep manifest at ${source}: ${expected}`);
  }

  const versions = new Set<string>();
  for (const { path, version } of manifests) {
    assertVersion(version, `${source} ${path}`);
    versions.add(version);
  }

  if (versions.size !== 1) {
    const detail = manifests
      .map(({ path, version }) => `${path}=${version}`)
      .join(", ");
    throw new Error(`Lockstep version skew at ${source}: ${detail}`);
  }

  return [...versions][0] as string;
}

/** A push releases only when the lockstep version strictly increases. */
export function decidePushRelease(
  beforeVersion: string,
  afterVersion: string,
): ReleasePlan {
  assertVersion(beforeVersion, "previous push");
  assertVersion(afterVersion, "current push");

  const order = Bun.semver.order(afterVersion, beforeVersion);
  if (order < 0) {
    throw new Error(
      `Lockstep version decreased from ${beforeVersion} to ${afterVersion}; bump the version instead of lowering it`,
    );
  }
  if (order === 0) {
    return {
      release: false,
      version: afterVersion,
      npm: "none",
      githubRelease: false,
    };
  }
  return {
    release: true,
    version: afterVersion,
    npm: "publish",
    githubRelease: true,
  };
}

export function validatePushEvent(input: PushEvent) {
  if (input.repository !== canonicalRepository)
    throw new Error(
      `Automatic releases require ${canonicalRepository}, received ${input.repository}`,
    );
  if (input.ref !== canonicalRef)
    throw new Error(
      `Automatic releases require ${canonicalRef}, received ${input.ref}`,
    );
  if (!shaPattern.test(input.before))
    throw new Error(
      `Push event has no valid previous commit: ${input.before || "(empty)"}`,
    );
  if (input.before === "0".repeat(40))
    throw new Error(
      "Push event has no previous commit; push the version bump on top of main instead",
    );
  if (!shaPattern.test(input.after))
    throw new Error(`Push event has an invalid head commit: ${input.after}`);
  if (input.after !== input.sha)
    throw new Error(
      `Push head ${input.after} does not match the checked-out commit ${input.sha}`,
    );
}

export interface DispatchInput {
  npm: string;
  githubRelease: string | boolean;
  requestedVersion: string;
  currentVersion: string;
  canonical: boolean;
}

/**
 * A manual dispatch always prepares the checked-out set. Real npm or GitHub
 * actions stay restricted to the canonical repository and branch; a dry run
 * may be dispatched elsewhere for recovery or inspection.
 */
export function dispatchReleasePlan(input: DispatchInput): ReleasePlan {
  const npm = input.npm === "" ? "none" : input.npm;
  if (!npmActions.includes(npm as NpmAction))
    throw new Error(`Unsupported npm action: ${npm}`);
  const githubRelease = parseBoolean(input.githubRelease, "github_release");

  const requested = input.requestedVersion.trim();
  if (requested) {
    assertVersion(requested, "workflow_dispatch version");
    if (requested !== input.currentVersion)
      throw new Error(
        `Requested version ${requested} does not match the checked-out lockstep version ${input.currentVersion}`,
      );
  }
  const version = requested || input.currentVersion;

  if ((npm !== "none" || githubRelease) && !input.canonical)
    throw new Error(
      `A real release requires ${canonicalRepository} ${canonicalRef}; use npm=none and github_release=false to dry-run`,
    );

  return { release: true, version, npm: npm as NpmAction, githubRelease };
}

export function parseBoolean(
  value: string | boolean | undefined,
  name: string,
) {
  if (value === true || value === "true") return true;
  if (
    value === false ||
    value === "false" ||
    value === undefined ||
    value === ""
  )
    return false;
  throw new Error(`${name} must be true or false, received ${String(value)}`);
}

function assertVersion(version: string, source: string) {
  if (!versionPattern.test(version))
    throw new Error(
      `Invalid semantic version ${JSON.stringify(version)} in ${source}`,
    );
  try {
    Bun.semver.order(version, version);
  } catch {
    throw new Error(
      `Invalid semantic version ${JSON.stringify(version)} in ${source}`,
    );
  }
}

async function main() {
  const eventName = requiredEnv("EVENT_NAME");
  const repository = requiredEnv("REPOSITORY");
  const ref = requiredEnv("REF");
  const sha = requiredEnv("SHA");
  let plan: ReleasePlan;

  if (eventName === "push") {
    const before = requiredEnv("PUSH_BEFORE");
    const after = requiredEnv("PUSH_AFTER");
    validatePushEvent({ repository, ref, before, after, sha });

    const head = (await git(["rev-parse", "HEAD"])).trim();
    if (head !== after)
      throw new Error(
        `Checked-out HEAD ${head} does not match the pushed commit ${after}`,
      );

    const beforeVersion = await versionAtPushBase(before);
    const afterVersion = lockstepVersion(
      await currentVersions(),
      `push head ${after}`,
    );
    plan = decidePushRelease(beforeVersion, afterVersion);
    console.error(
      plan.release
        ? `Lockstep version increased from ${beforeVersion} to ${afterVersion}; releasing.`
        : `Lockstep version is unchanged at ${afterVersion}; skipping the release.`,
    );
  } else if (eventName === "workflow_dispatch") {
    if (repository !== canonicalRepository || ref !== canonicalRef) {
      console.error(
        `Dispatching outside ${canonicalRepository} ${canonicalRef}; only a dry run is allowed.`,
      );
    }
    const head = (await git(["rev-parse", "HEAD"])).trim();
    if (sha && head !== sha)
      throw new Error(
        `Checked-out HEAD ${head} does not match the dispatched commit ${sha}`,
      );
    const currentVersion = lockstepVersion(
      await currentVersions(),
      `dispatch head ${head}`,
    );
    plan = dispatchReleasePlan({
      npm: optionalEnv("DISPATCH_NPM"),
      githubRelease: optionalEnv("DISPATCH_GITHUB_RELEASE"),
      requestedVersion: optionalEnv("DISPATCH_VERSION"),
      currentVersion,
      canonical: repository === canonicalRepository && ref === canonicalRef,
    });
    console.error(
      `Manual dispatch: npm=${plan.npm} github_release=${plan.githubRelease} version=${plan.version}.`,
    );
  } else {
    throw new Error(
      `Unsupported event ${JSON.stringify(eventName)}; expected push or workflow_dispatch`,
    );
  }

  console.log(`release=${plan.release}`);
  console.log(`version=${plan.version}`);
  console.log(`npm=${plan.npm}`);
  console.log(`github_release=${plan.githubRelease}`);
}

async function versionAtPushBase(commit: string) {
  const addedManifests = [
    "apps/web-ui/package.json",
    "strategy/shell/package.json",
  ];
  const tree = await git([
    "ls-tree",
    "-r",
    "--name-only",
    commit,
    "--",
    ...addedManifests,
  ]);
  const existing = new Set(tree.trim().split("\n"));
  const expectedPaths = lockstepManifests.filter(
    (path) => !addedManifests.includes(path) || existing.has(path),
  );
  const manifests = await Promise.all(
    expectedPaths.map(async (path) => ({
      path,
      version: await versionAt(commit, path),
    })),
  );
  return lockstepVersion(manifests, `push base ${commit}`, expectedPaths);
}

async function currentVersions() {
  return Promise.all(
    lockstepManifests.map(async (path) => ({
      path,
      version: versionOf(await Bun.file(path).json(), path),
    })),
  );
}

async function versionAt(commit: string, path: string) {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await git(["show", `${commit}:${path}`]));
  } catch (error) {
    throw new Error(
      `Unable to read ${path} at ${commit}: ${(error as Error).message}`,
    );
  }
  return versionOf(manifest, `${path} at ${commit}`);
}

function versionOf(manifest: unknown, source: string) {
  const version = (manifest as { version?: unknown } | null)?.version;
  if (typeof version !== "string")
    throw new Error(`${source} has no string version`);
  return version;
}

function requiredEnv(name: string) {
  const value = Bun.env[name];
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optionalEnv(name: string) {
  return Bun.env[name] ?? "";
}

async function git(args: string[]) {
  const child = Bun.spawn(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(`git ${args.join(" ")} exited ${code}\n${error.trim()}`);
  return output;
}

if (import.meta.main) await main();
