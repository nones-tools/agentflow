import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  cliPackage,
  npmRegistry,
  pack,
  readArchive,
  readWorkspace,
} from "./packages";
import { installSmoke, scratch } from "./packed-consumer";

const keys = new Map([
  ["dry-run", ["--package"]],
  ["prepare", ["--package", "--out", "--commit"]],
  [
    "verify-artifact",
    ["--package", "--out", "--commit", "--sha256", "--check-registry"],
  ],
]);

const [command, ...args] = Bun.argv.slice(2);
const allowed = keys.get(command);
if (!allowed) throw new Error("Expected dry-run, prepare, or verify-artifact");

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

if (command === "dry-run") {
  await scratch("agentflow-release", async (directory) => {
    await installSmoke(await pack([name], directory), [name]);
    console.log(`Release dry-run passed for ${name}@${manifest.version}`);
  });
} else {
  const out = resolve(required("--out"));
  const commit = required("--commit");
  if (!/^[0-9a-f]{40}$/u.test(commit))
    throw new Error("Expected a full Git commit SHA");

  const tarball = `${out}/package.tgz`;
  const record = `${out}/release.json`;
  const identity = { name, version: manifest.version, commit };

  if (command === "prepare") {
    await mkdir(out, { recursive: true });
    if (
      (await Bun.file(tarball).exists()) ||
      (await Bun.file(record).exists())
    ) {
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
        `${JSON.stringify({ ...identity, sha256: artifact.integrity }, null, 2)}\n`,
      );
    });
  } else {
    const archive = await readArchive(tarball, manifest);
    const metadata = await Bun.file(record).json();
    const expectedHash = options.get("--sha256");
    if (
      metadata.name !== name ||
      metadata.version !== manifest.version ||
      metadata.commit !== commit ||
      metadata.sha256 !== archive.integrity ||
      (expectedHash !== undefined && expectedHash !== archive.integrity)
    ) {
      throw new Error(
        "Release artifact identity or SHA-256 does not match the verified checkout",
      );
    }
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
  }
}

function required(flag: string) {
  const value = options.get(flag);
  if (!value) throw new Error(`Required release option: ${flag}`);
  return value;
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
