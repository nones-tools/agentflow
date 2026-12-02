import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  cliPackage,
  npmRegistry,
  pack,
  readArchive,
  readWorkspace,
  type PackedPackage,
} from "./packages";
import { installSmoke, scratch } from "./packed-consumer";
import {
  githubReleaseFlags,
  previousReleaseTag,
  releaseAssetName,
  releaseTag,
} from "./release-github";

const keys = new Map([
  ["dry-run", ["--package"]],
  ["prepare", ["--package", "--out", "--commit"]],
  [
    "verify-artifact",
    ["--package", "--out", "--commit", "--sha256", "--check-registry"],
  ],
  ["github-release", ["--package", "--out", "--commit", "--sha256"]],
]);

const [command, ...args] = Bun.argv.slice(2);
const allowed = keys.get(command);
if (!allowed)
  throw new Error(
    "Expected dry-run, prepare, verify-artifact, or github-release",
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

const name =
  command === "dry-run"
    ? (options.get("--package") ?? cliPackage)
    : required("--package");
const { manifest } = await readWorkspace(name);
const tag = releaseTag(name, manifest.version);
const asset = releaseAssetName(name, manifest.version);

if (command === "dry-run") {
  await scratch("agentflow-release", async (directory) => {
    await installSmoke(await pack([name], directory), [name]);
    console.log(`Release dry-run passed for ${name}@${manifest.version}`);
  });
} else if (command === "prepare") {
  const out = resolve(required("--out"));
  const commit = required("--commit");
  assertCommit(commit);

  const tarball = `${out}/package.tgz`;
  const record = `${out}/release.json`;

  await mkdir(out, { recursive: true });
  if ((await Bun.file(tarball).exists()) || (await Bun.file(record).exists())) {
    throw new Error("Release output already exists");
  }
  await scratch("agentflow-release", async (directory) => {
    const artifacts = await pack([name], directory);
    await installSmoke(artifacts, [name]);
    const artifact = artifacts.get(name);
    if (!artifact) throw new Error(`No tarball for ${name}`);
    await Bun.write(tarball, artifact.bytes);
    await Bun.write(
      record,
      `${JSON.stringify(
        {
          name,
          version: manifest.version,
          commit,
          tag,
          asset,
          sha256: artifact.integrity,
        },
        null,
        2,
      )}\n`,
    );
  });
} else {
  const out = resolve(required("--out"));
  const commit = required("--commit");
  assertCommit(commit);
  const expectedHash = options.get("--sha256");
  if (command === "github-release" && !expectedHash)
    throw new Error("Required release option: --sha256");

  const archive = await verifyArtifact(out, commit, expectedHash);

  if (command === "verify-artifact") {
    const registryCheck = options.get("--check-registry");
    if (registryCheck !== undefined) {
      if (registryCheck !== "true")
        throw new Error("Expected --check-registry true");
      await assertAvailable(
        name,
        manifest.version,
        archive.manifest.dependencies ?? {},
      );
    }
    console.log(
      manifest.version.split("+")[0].includes("-") ? "next" : "latest",
    );
  } else {
    await publishGithubRelease(out, commit, archive);
  }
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

async function verifyArtifact(
  out: string,
  commit: string,
  expectedHash: string | undefined,
) {
  const archive = await readArchive(`${out}/package.tgz`, manifest);
  const metadata = await Bun.file(`${out}/release.json`).json();
  if (
    metadata.name !== name ||
    metadata.version !== manifest.version ||
    metadata.commit !== commit ||
    metadata.tag !== tag ||
    metadata.asset !== asset ||
    metadata.sha256 !== archive.integrity ||
    (expectedHash !== undefined && expectedHash !== archive.integrity)
  ) {
    throw new Error(
      "Release artifact identity or SHA-256 does not match the verified checkout",
    );
  }
  return archive;
}

async function publishGithubRelease(
  out: string,
  commit: string,
  archive: PackedPackage,
) {
  const destination = `${out}/${asset}`;
  if (await Bun.file(destination).exists()) {
    const existing = await readArchive(destination, manifest);
    if (existing.integrity !== archive.integrity)
      throw new Error(`Release asset ${asset} does not match package.tgz`);
  } else {
    await Bun.write(destination, archive.bytes);
  }

  const tagCommit = await git(
    ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`],
    true,
  );
  if (tagCommit && tagCommit.trim() !== commit) {
    throw new Error(`Tag ${tag} already points to another commit`);
  }

  const tags = (await git(["tag", "--list"]))
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const previous = previousReleaseTag(tags, name, tag);
  const assets = [destination, `${out}/release.json`];

  if (await releaseExists(tag)) {
    await gh(["release", "upload", tag, ...assets, "--clobber"]);
    console.log(`Updated GitHub release ${tag}.`);
  } else {
    const create = [
      "release",
      "create",
      tag,
      ...assets,
      "--target",
      commit,
      "--title",
      tag,
      "--generate-notes",
      ...githubReleaseFlags(name, manifest.version),
    ];
    if (previous) create.push("--notes-start-tag", previous);
    await gh(create);
    console.log(`Created GitHub release ${tag}.`);
  }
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

async function releaseExists(releaseTag: string) {
  const child = Bun.spawn(
    ["gh", "release", "view", releaseTag, "--json", "tagName"],
    { stdout: "ignore", stderr: "ignore" },
  );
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

async function publishedVersions(pkg: string) {
  const response = await fetch(new URL(encodeURIComponent(pkg), npmRegistry), {
    headers: { Accept: "application/vnd.npm.install-v1+json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return [];
  if (!response.ok)
    throw new Error(
      `npm registry lookup failed for ${pkg}: HTTP ${response.status}`,
    );
  const metadata = (await response.json()) as {
    versions?: Record<string, unknown>;
  };
  if (!metadata.versions || typeof metadata.versions !== "object") {
    throw new Error(`npm registry returned no version metadata for ${pkg}`);
  }
  return Object.keys(metadata.versions);
}

async function assertAvailable(
  pkg: string,
  version: string,
  dependencies: Record<string, string>,
) {
  if ((await publishedVersions(pkg)).includes(version)) {
    throw new Error(
      `${pkg}@${version} already exists on npm. Bump this workspace's version.`,
    );
  }
  await Promise.all(
    Object.entries(dependencies).map(async ([dependency, range]) => {
      if (
        !(await publishedVersions(dependency)).some((candidate) =>
          Bun.semver.satisfies(candidate, range),
        )
      ) {
        throw new Error(
          `Publish ${dependency}@${range} before ${pkg}@${version}`,
        );
      }
    }),
  );
}
