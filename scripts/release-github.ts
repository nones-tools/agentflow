const scope = "@nones/";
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

/** Independent tag per workspace, e.g. `agentflow-core-v0.1.0`. */
export function releaseTag(name: string, version: string) {
  return `${tagStem(name)}-v${releaseVersion(version)}`;
}

/** Tarball asset name in the form npm publishes, e.g. `nones-agentflow-core-0.1.0.tgz`. */
export function releaseAssetName(name: string, version: string) {
  return `${name.slice(1).replace("/", "-")}-${releaseVersion(version)}.tgz`;
}

/**
 * GitHub release flags: prereleases are explicitly marked, stable non-CLI
 * packages must not take the repository Latest badge, and stable CLI releases
 * are the only ones that may become Latest.
 */
export function githubReleaseFlags(name: string, version: string) {
  const stem = tagStem(name);
  if (releaseVersion(version).includes("-")) return ["--prerelease"];
  return stem === "agentflow" ? ["--latest=true"] : ["--latest=false"];
}

/**
 * Highest release tag below `currentTag` for the same package. Tags from other
 * packages, older tag schemes and invalid versions are ignored.
 */
export function previousReleaseTag(
  tags: string[],
  name: string,
  currentTag: string,
) {
  const prefix = `${tagStem(name)}-v`;
  if (!currentTag.startsWith(prefix))
    throw new Error(`Release tag is outside package ${name}: ${currentTag}`);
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
