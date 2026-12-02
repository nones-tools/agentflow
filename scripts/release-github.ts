const scope = "@nones/";
export const suiteName = "agentflow";
const versionPattern =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** Package name without the npm scope, e.g. `agentflow-core`. */
function tagStem(name: string) {
  if (!name.startsWith(scope) || name.length === scope.length)
    throw new Error(`Package is outside the ${scope} scope: ${name}`);
  return name.slice(scope.length);
}

/** Release versions drop SemVer build metadata, which is not ordered or tagged. */
function releaseVersion(version: string) {
  return version.split("+")[0] ?? version;
}

/** One suite tag for the whole lockstep set, e.g. `agentflow-v0.6.0`. */
export function releaseTag(version: string) {
  return `${suiteName}-v${releaseVersion(version)}`;
}

/** Tarball asset name in the form npm publishes, e.g. `nones-agentflow-core-0.6.0.tgz`. */
export function releaseAssetName(name: string, version: string) {
  return `${name.slice(1).replace("/", "-")}-${releaseVersion(version)}.tgz`;
}

/**
 * GitHub release flags: prereleases are explicitly marked, and the stable
 * suite release carries the repository Latest badge because it includes the CLI.
 */
export function githubReleaseFlags(version: string) {
  if (releaseVersion(version).includes("-")) return ["--prerelease"];
  return ["--latest=true"];
}

/**
 * Highest suite tag below `currentTag`. Older per-package tags and invalid
 * versions are ignored, so `agentflow-v0.6.0` follows `agentflow-v0.5.0`.
 */
export function previousReleaseTag(tags: string[], currentTag: string) {
  const prefix = `${suiteName}-v`;
  if (!currentTag.startsWith(prefix))
    throw new Error(`Release tag is outside the suite: ${currentTag}`);
  const currentVersion = currentTag.slice(prefix.length);
  let previous: { tag: string; version: string } | undefined;

  for (const tag of tags) {
    if (tag === currentTag || !tag.startsWith(prefix)) continue;
    const version = tag.slice(prefix.length);
    if (!versionPattern.test(version)) continue;
    const order = compareVersions(version, currentVersion);
    if (order === undefined || order >= 0) continue;
    if (previous) {
      const newer = compareVersions(version, previous.version);
      if (newer === undefined || newer <= 0) continue;
    }
    previous = { tag, version };
  }

  return previous?.tag;
}

function compareVersions(left: string, right: string) {
  try {
    return Bun.semver.order(left, right);
  } catch {
    return undefined;
  }
}
