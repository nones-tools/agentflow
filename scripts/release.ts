import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  digest,
  lockstepVersion,
  npmRegistry,
  pack,
  packageNames,
  readArchive,
  readWorkspace,
  releaseOrder,
  type PackedPackage,
} from "./packages";
import { installSmoke, scratch } from "./packed-consumer";
import {
  githubReleaseFlags,
  previousReleaseTag,
  releaseAssetName,
  releaseTag,
  suiteName,
} from "./release-github";

const keys = new Map([
  ["dry-run", ["--package"]],
  ["prepare", ["--commit", "--out", "--version"]],
  ["verify-artifact", ["--commit", "--out", "--sha256"]],
  ["npm-release", ["--mode", "--commit", "--out", "--sha256"]],
  ["github-release", ["--commit", "--out", "--sha256"]],
]);

const [command, ...args] = Bun.argv.slice(2);
const allowed = keys.get(command);
if (!allowed)
  throw new Error(
    "Expected dry-run, prepare, verify-artifact, npm-release, or github-release",
  );

const options = new Map<string, string>();
for (let index = 0; index < args.length; index += 2) {
  const [key, value] = args.slice(index, index + 2);
  if (
    !allowed.includes(key) ||
    options.has(key) ||
    !value ||
    value.startsWith("--")
  ) {
    throw new Error(`Unknown, repeated, or missing release option: ${key}`);
  }
  options.set(key, value);
}

interface PackageRecord {
  name: string;
  version: string;
  asset: string;
  sha256: string;
}

interface ReleaseRecord {
  suite: typeof suiteName;
  version: string;
  commit: string;
  tag: string;
  sha256: string;
  packages: PackageRecord[];
}

if (command === "dry-run") {
  const selected = options.get("--package");
  const names = selected ? [selected] : packageNames;
  if (!selected) await lockstepVersion();
  const { manifest } = await readWorkspace(names[0] as string);
  await scratch("agentflow-release", async (directory) => {
    await installSmoke(await pack(names, directory), names);
    console.log(
      selected
        ? `Release dry-run passed for ${selected}@${manifest.version}`
        : `Lockstep release dry-run passed for ${names.length} workspaces at ${manifest.version}`,
    );
  });
} else if (command === "prepare") {
  await prepare();
} else if (command === "verify-artifact") {
  const { release } = await verifyRelease(
    resolve(required("--out")),
    required("--commit"),
    required("--sha256"),
  );
  console.log(distTag(release.version));
} else if (command === "npm-release") {
  await npmRelease();
} else {
  await githubRelease();
}

async function prepare() {
  const out = resolve(required("--out"));
  const commit = required("--commit");
  assertCommit(commit);
  const version = await lockstepVersion();
  const expected = required("--version");
  if (version !== expected)
    throw new Error(
      `Lockstep version ${version} does not match expected ${expected}`,
    );

  // Pack and smoke-test the whole set in a scratch directory so a failed
  // preflight writes nothing to the release output.
  let packed = new Map<string, PackedPackage>();
  await scratch("agentflow-release", async (directory) => {
    const artifacts = await pack(packageNames, directory);
    await installSmoke(artifacts, packageNames);
    packed = artifacts;
  });

  const records: PackageRecord[] = [];
  for (const name of await releaseOrder()) {
    const artifact = packed.get(name);
    const { manifest } = await readWorkspace(name);
    if (!artifact) throw new Error(`No tarball for ${name}`);
    if (artifact.manifest.version !== version)
      throw new Error(`${name}: tarball version differs from the lockstep set`);
    if (manifest.version !== version)
      throw new Error(
        `${name}: workspace version differs from the lockstep set`,
      );
    records.push({
      name,
      version,
      asset: releaseAssetName(name, version),
      sha256: artifact.integrity,
    });
  }
  if (records.length !== packageNames.length)
    throw new Error("Release does not cover every public workspace");

  const checksums = checksumText(records);
  const existing = await readdir(out).catch(() => [] as string[]);
  if (existing.length) throw new Error("Release output already exists");
  await mkdir(out, { recursive: true });
  for (const record of records) {
    const artifact = packed.get(record.name);
    if (!artifact) throw new Error(`No tarball for ${record.name}`);
    await Bun.write(`${out}/${record.asset}`, artifact.bytes);
  }
  await Bun.write(`${out}/checksums.txt`, checksums);
  const release: ReleaseRecord = {
    suite: suiteName,
    version,
    commit,
    tag: releaseTag(version),
    sha256: digest(new TextEncoder().encode(checksums)),
    packages: records,
  };
  await Bun.write(
    `${out}/release.json`,
    `${JSON.stringify(release, null, 2)}\n`,
  );
  console.log(
    `Prepared ${release.packages.length} workspaces at ${version} for ${release.tag}`,
  );
}

async function verifyRelease(
  out: string,
  commit: string,
  expectedHash: string,
) {
  assertCommit(commit);
  const release: ReleaseRecord = await Bun.file(`${out}/release.json`).json();
  const version = await lockstepVersion();

  if (release.suite !== suiteName)
    throw new Error("Release record does not describe the AgentFlow suite");
  if (release.version !== version)
    throw new Error(
      `Release record version ${release.version} does not match the lockstep checkout ${version}`,
    );
  if (release.commit !== commit)
    throw new Error(
      "Release record commit does not match the requested commit",
    );
  if (release.tag !== releaseTag(version))
    throw new Error("Release record tag does not match the lockstep version");
  if (!Array.isArray(release.packages))
    throw new Error("Release record has no package list");

  const order = await releaseOrder();
  if (
    JSON.stringify(release.packages.map(({ name }) => name)) !==
    JSON.stringify(order)
  )
    throw new Error(
      "Release package list is incomplete or not in dependency order",
    );

  const archives = new Map<string, PackedPackage>();
  for (const record of release.packages) {
    const { manifest } = await readWorkspace(record.name);
    if (record.version !== version || record.version !== manifest.version)
      throw new Error(
        `${record.name}: release version is outside the lockstep set`,
      );
    if (record.asset !== releaseAssetName(record.name, version))
      throw new Error(`${record.name}: unexpected release asset name`);
    if (!/^[0-9a-f]{64}$/u.test(record.sha256))
      throw new Error(`${record.name}: invalid release SHA-256`);
    const archive = await readArchive(`${out}/${record.asset}`, manifest);
    if (archive.integrity !== record.sha256)
      throw new Error(`${record.name}: release asset digest does not match`);
    archives.set(record.name, archive);
  }

  const checksums = checksumText(release.packages);
  if ((await Bun.file(`${out}/checksums.txt`).text()) !== checksums)
    throw new Error("Release checksums do not match the package records");
  const suiteHash = digest(new TextEncoder().encode(checksums));
  if (release.sha256 !== suiteHash)
    throw new Error("Release suite SHA-256 does not match checksums.txt");
  if (expectedHash !== suiteHash)
    throw new Error(
      "Release suite SHA-256 does not match the prepared artifact",
    );

  return { release, archives };
}

async function npmRelease() {
  const mode = required("--mode");
  if (mode !== "stage" && mode !== "publish")
    throw new Error("Expected --mode stage or --mode publish");
  const out = resolve(required("--out"));
  const { release, archives } = await verifyRelease(
    out,
    required("--commit"),
    required("--sha256"),
  );

  const dist = distTag(release.version);
  console.log(
    `## Requested npm mode: \`${mode}\` for \`${release.tag}\` (\`${dist}\`)`,
  );

  // Preflight every registry record before the first write. A partially
  // published set is safe to rerun only when each existing tarball is
  // byte-identical to the prepared archive.
  const published = new Map<string, boolean>();
  for (const record of release.packages) {
    const archive = archives.get(record.name);
    if (!archive) throw new Error(`No archive for ${record.name}`);
    published.set(
      record.name,
      await registryMatches(record.name, record.version, archive.integrity),
    );
  }

  let written = 0;
  let existing = 0;
  for (const record of release.packages) {
    const archive = archives.get(record.name);
    if (!archive) throw new Error(`No archive for ${record.name}`);
    if (published.get(record.name)) {
      existing += 1;
      console.log(
        `- \`${record.name}@${record.version}\`: already on npm, archive verified`,
      );
      continue;
    }
    const npmArgs = [
      `${out}/${record.asset}`,
      "--registry",
      npmRegistry,
      "--access",
      "public",
      "--provenance",
      "--ignore-scripts",
      "--tag",
      dist,
    ];
    if (mode === "stage") {
      const output = await npm(["stage", "publish", ...npmArgs, "--json"]);
      const id = stageId(output, record.name);
      written += 1;
      console.log(
        `- \`${record.name}@${record.version}\`: staged ${id}, approve with \`npm stage approve ${id}\``,
      );
    } else {
      try {
        await npm(["publish", ...npmArgs]);
        written += 1;
        console.log(`- \`${record.name}@${record.version}\`: published`);
      } catch (error) {
        if (
          !(await registryMatches(
            record.name,
            record.version,
            archive.integrity,
          ))
        )
          throw error;
        existing += 1;
        console.log(
          `- \`${record.name}@${record.version}\`: already on npm, archive verified`,
        );
      }
    }
  }
  console.log(
    `Completed requested npm \`${mode}\`: ${written} ${mode === "stage" ? "staged" : "published"}, ${existing} already published and verified, ${release.packages.length} total at ${release.version}.`,
  );
}

async function githubRelease() {
  const out = resolve(required("--out"));
  const commit = required("--commit");
  const { release } = await verifyRelease(out, commit, required("--sha256"));

  const assets = [
    ...release.packages.map(({ asset }) => `${out}/${asset}`),
    `${out}/checksums.txt`,
    `${out}/release.json`,
  ];

  const tagCommit = await git(
    ["rev-parse", "--verify", "--quiet", `refs/tags/${release.tag}^{commit}`],
    true,
  );
  if (tagCommit && tagCommit.trim() !== commit)
    throw new Error(`Tag ${release.tag} already points to another commit`);

  const tags = (await git(["tag", "--list"]))
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const previous = previousReleaseTag(tags, release.tag);

  if (await releaseExists(release.tag)) {
    await gh(["release", "upload", release.tag, ...assets, "--clobber"]);
    console.log(`Updated GitHub release ${release.tag}.`);
  } else {
    const create = [
      "release",
      "create",
      release.tag,
      ...assets,
      "--target",
      commit,
      "--title",
      release.tag,
      "--generate-notes",
      ...githubReleaseFlags(release.version),
    ];
    if (previous) create.push("--notes-start-tag", previous);
    await gh(create);
    console.log(`Created GitHub release ${release.tag}.`);
  }
}

function checksumText(records: PackageRecord[]) {
  return `${records.map(({ asset, sha256 }) => `${sha256}  ${asset}`).join("\n")}\n`;
}

function distTag(version: string) {
  return version.split("+")[0]?.includes("-") ? "next" : "latest";
}

function required(flag: string) {
  const value = options.get(flag);
  if (!value) throw new Error(`Required release option: ${flag}`);
  return value;
}

function assertCommit(commit: string) {
  if (!/^[0-9a-f]{40}$/u.test(commit))
    throw new Error("Expected a full Git commit SHA");
}

interface Packument {
  versions?: Record<string, { dist?: { tarball?: string } }>;
}

async function registryMatches(pkg: string, version: string, sha256: string) {
  const response = await fetch(new URL(encodeURIComponent(pkg), npmRegistry), {
    headers: { Accept: "application/vnd.npm.install-v1+json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return false;
  if (!response.ok)
    throw new Error(
      `npm registry lookup failed for ${pkg}: HTTP ${response.status}`,
    );
  const metadata = (await response.json()) as Packument;
  const entry = metadata.versions?.[version];
  if (!entry) return false;
  const tarball = entry.dist?.tarball;
  if (!tarball)
    throw new Error(
      `${pkg}@${version} is on npm without a tarball; inspect it manually`,
    );
  const download = await fetch(tarball, {
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!download.ok)
    throw new Error(
      `npm tarball download failed for ${pkg}@${version}: HTTP ${download.status}`,
    );
  const published = new Uint8Array(await download.arrayBuffer());
  if (digest(published) !== sha256)
    throw new Error(
      `${pkg}@${version} is already published with different contents`,
    );
  return true;
}

async function npm(args: string[]) {
  const child = Bun.spawn(["npm", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(
      `npm ${args.slice(0, 2).join(" ")} exited ${code}\n${error}${output}`,
    );
  return output;
}

function stageId(output: string, name: string) {
  let payload: unknown;
  try {
    payload = JSON.parse(output);
  } catch {
    throw new Error(`npm stage publish returned no JSON for ${name}`);
  }
  const results = payload as Record<string, { stageId?: unknown }>;
  const entry =
    results[name] ?? (Object.values(results)[0] as { stageId?: unknown });
  const id = entry?.stageId;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/iu.test(id))
    throw new Error(`npm did not return a staging ID for ${name}`);
  return id;
}

async function git(args: string[], allowFailure = false) {
  const child = Bun.spawn(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    if (allowFailure) return "";
    throw new Error(`git ${args.join(" ")} exited ${code}\n${error}`);
  }
  return output;
}

async function releaseExists(tag: string) {
  const child = Bun.spawn(["gh", "release", "view", tag, "--json", "tagName"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await child.exited) === 0;
}

async function gh(args: string[]) {
  const child = Bun.spawn(["gh", ...args], {
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) throw new Error(`gh ${args.join(" ")} exited ${code}`);
}
