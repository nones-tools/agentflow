import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { skillTreeDigest } from "../apps/cli/src/skills/package-source";
import { syncSkillTree } from "../apps/cli/src/skills/sync";

export const npmRegistry = "https://registry.npmjs.org/";
export const cliPackage = "@nones/agentflow";

/** Published workspace directories, keyed by package name in release order. */
export const workspaceDirectories = new Map([
  ["@nones/agentflow-core", "apps/core"],
  ["@nones/agentflow-opencode", "providers/opencode"],
  ["@nones/agentflow-codex", "providers/codex"],
  ["@nones/agentflow-beads", "modules/beads"],
  ["@nones/agentflow-strategy-agent", "strategy/agent"],
  ["@nones/agentflow-strategy-workflow", "strategy/workflow"],
  ["@nones/agentflow-strategy-goal", "strategy/goal"],
  ["@nones/agentflow-strategy-shell", "strategy/shell"],
  [cliPackage, "apps/cli"],
  ["@nones/agentflow-ui", "apps/web-ui"],
]);
const workspaces = workspaceDirectories;

const root = new URL("../", import.meta.url);
export const packageNames = [...workspaces.keys()];

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  dependencies?: Record<string, string>;
  exports: Record<string, string | Record<string, string>>;
  bin?: Record<string, string>;
  publishConfig?: { access: string; registry: string };
}

interface Workspace {
  directory: string;
  manifest: Manifest;
}

export interface PackedPackage {
  file: string;
  bytes: Uint8Array;
  manifest: Manifest;
  integrity: string;
}

export function digest(data: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

/**
 * The range a packed workspace dependency must advertise for a given specifier.
 * Internal dependencies are exact (`workspace:*`); caret and tilde specifiers
 * remain supported because Bun resolves each of them from the same checkout.
 */
export function publishedRange(specifier: string, version: string) {
  const prefix = "workspace:";
  if (!specifier.startsWith(prefix)) return specifier;
  const range = specifier.slice(prefix.length);
  if (range === "" || range === "*") return version;
  if (range === "^" || range === "~") return `${range}${version}`;
  return range;
}

/** The one version shared by every released workspace. */
export async function lockstepVersion() {
  const versions = new Map(
    await Promise.all(
      packageNames.map(
        async (name) =>
          [name, (await readWorkspace(name)).manifest.version] as const,
      ),
    ),
  );
  const distinct = new Set(versions.values());
  if (distinct.size !== 1) {
    const detail = [...versions]
      .map(([name, version]) => `${name}@${version}`)
      .join(", ");
    throw new Error(`Lockstep release requires one version: ${detail}`);
  }
  return versions.get(packageNames[0] as string) as string;
}

/** Every released workspace in dependency-first order. */
export async function releaseOrder() {
  return [...(await dependencyClosure(packageNames)).keys()];
}

export async function readWorkspace(name: string): Promise<Workspace> {
  const path = workspaces.get(name);
  if (!path) throw new Error(`Unknown package: ${name}`);

  const directory = new URL(`${path}/`, root);
  const manifest: Manifest = await Bun.file(
    new URL("package.json", directory),
  ).json();
  assertManifest(manifest, name);
  return { directory: Bun.fileURLToPath(directory), manifest };
}

function assertManifest(manifest: Manifest, name: string) {
  if (manifest.name !== name || manifest.private || !manifest.exports["."]) {
    throw new Error(
      `${name}: unexpected package identity or missing root export`,
    );
  }
  if (
    manifest.publishConfig?.access !== "public" ||
    manifest.publishConfig.registry !== npmRegistry
  ) {
    throw new Error(
      `${name}: publishConfig must target the public npm registry`,
    );
  }
  Bun.semver.order(manifest.version, manifest.version);
}

async function dependencyClosure(names: string[]) {
  const found = new Map<string, Workspace>();
  const visiting = new Set<string>();

  async function visit(name: string) {
    if (visiting.has(name))
      throw new Error(`Cyclic release dependency: ${name}`);
    if (found.has(name)) return;
    visiting.add(name);
    const workspace = await readWorkspace(name);
    for (const dependency of Object.keys(
      workspace.manifest.dependencies ?? {},
    )) {
      if (workspaces.has(dependency)) await visit(dependency);
    }
    visiting.delete(name);
    found.set(name, workspace);
  }

  for (const name of names) await visit(name);
  return found;
}

export async function bun(
  args: string[],
  cwd: string,
  env = Bun.env,
  signal?: AbortSignal,
) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    env,
    signal,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0)
    throw new Error(`bun ${args.join(" ")} exited ${code}\n${output}${error}`);
  return output;
}

export async function readArchive(
  file: string,
  expected: Manifest,
): Promise<PackedPackage> {
  const bytes = await Bun.file(file).bytes();
  const entries = await new Bun.Archive(bytes).files();
  const manifest: Manifest | undefined = await entries
    .get("package/package.json")
    ?.json();
  if (!manifest || manifest.version !== expected.version) {
    throw new Error(
      `${expected.name}: tarball does not contain its workspace version`,
    );
  }
  assertManifest(manifest, expected.name);

  if (!entries.get("package/README.md")?.size) {
    throw new Error(`${expected.name}: missing package README.md`);
  }
  if (manifest.license !== expected.license) {
    throw new Error(
      `${expected.name}: packed license does not match package.json`,
    );
  }
  if (
    expected.license &&
    (await entries.get("package/LICENSE")?.text()) !==
      (await Bun.file(new URL("LICENSE", root)).text())
  ) {
    throw new Error(
      `${expected.name}: package must contain the repository LICENSE`,
    );
  }

  for (const file of entries.keys()) {
    if (
      !/^package\/(?:package\.json$|(?:src|bin)\/|(?:readme|licen[cs]e|notice|changes|changelog|history)(?:\.|$))/i.test(
        file,
      ) ||
      file
        .split("/")
        .some((part) => part === "." || part === ".." || part.startsWith("."))
    ) {
      throw new Error(`${expected.name}: unexpected tarball entry ${file}`);
    }
  }

  const exports = Object.values(manifest.exports).flatMap((entry) =>
    typeof entry === "string" ? [entry] : Object.values(entry),
  );
  for (const target of [...exports, ...Object.values(manifest.bin ?? {})]) {
    if (
      !target.startsWith("./") ||
      !entries.has(`package/${target.slice(2)}`)
    ) {
      throw new Error(`${expected.name}: missing tarball entry ${target}`);
    }
  }

  if (expected.name === cliPackage) {
    auditSkillTree(
      expected.name,
      new Map([...entries.keys()].map((file) => [file, true] as const)),
    );
    const canonical = Bun.fileURLToPath(new URL("skills/", root));
    const prefix = "package/src/skills/skills/";
    const descriptor = await entries.get(`${prefix}descriptor.json`)?.json();
    const source = {
      package: expected.name,
      version: expected.version,
      digest: await skillTreeDigest(canonical),
    };
    const canonicalDescriptor = await Bun.file(
      join(canonical, "descriptor.json"),
    ).json();
    if (!Bun.deepEquals(descriptor, { ...canonicalDescriptor, source })) {
      throw new Error(
        `${expected.name}: packed skill descriptor differs from the canonical tree`,
      );
    }
    const expectedFiles = new Set([`${prefix}descriptor.json`]);
    for await (const file of new Bun.Glob("**/*").scan({ cwd: canonical })) {
      if (file === "descriptor.json") continue;
      const packed = entries.get(`${prefix}${file}`);
      const original = Bun.file(join(canonical, file));
      if (
        !packed ||
        !Bun.deepEquals(await packed.bytes(), await original.bytes())
      ) {
        throw new Error(
          `${expected.name}: packed skill file differs from source: ${file}`,
        );
      }
      expectedFiles.add(`${prefix}${file}`);
    }
    for (const file of entries.keys()) {
      if (file.startsWith(prefix) && !expectedFiles.has(file)) {
        throw new Error(
          `${expected.name}: unexpected file in packed skill tree: ${file}`,
        );
      }
    }
  }

  const workspaceDependencies = Object.keys(expected.dependencies ?? {}).sort();
  const packedDependencies = Object.keys(manifest.dependencies ?? {}).sort();
  if (
    JSON.stringify(workspaceDependencies) !== JSON.stringify(packedDependencies)
  ) {
    throw new Error(
      `${expected.name}: packed dependencies differ from its workspace manifest`,
    );
  }
  for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
    const configured = expected.dependencies?.[name] ?? "";
    const valid = workspaces.has(name)
      ? configured.startsWith("workspace:") &&
        range ===
          publishedRange(
            configured,
            (await readWorkspace(name)).manifest.version,
          )
      : range === configured && Bun.semver.satisfies(configured, configured);
    if (!valid) {
      throw new Error(
        `${manifest.name}: invalid packed range ${name}@${range}`,
      );
    }
  }

  return { file, bytes, manifest, integrity: digest(bytes) };
}

/**
 * The CLI package must ship the release-matched skill tree described by
 * `skills/descriptor.json`: every listed skill with `SKILL.md`, and every
 * other file of the canonical tree (references) at the same relative paths.
 * Runs in the pack check and the packed-consumer smoke test.
 */
export function auditSkillTree(name: string, files: Map<string, true>): void {
  const prefix = "package/src/skills/skills/";
  const descriptorFile = `${prefix}descriptor.json`;
  if (!files.has(descriptorFile)) {
    throw new Error(
      `${name}: missing packed skill descriptor ${descriptorFile}`,
    );
  }
  const shipped = [...files.keys()].filter((file) => file.startsWith(prefix));
  if (shipped.length <= 1) {
    throw new Error(`${name}: packed skill tree is empty`);
  }
  for (const file of shipped) {
    const relative = file.slice(prefix.length);
    if (
      relative.length === 0 ||
      relative.split("/").some((part) => part === "" || part.startsWith("."))
    ) {
      throw new Error(`${name}: unexpected packed skill entry ${file}`);
    }
  }
  const skills = [
    ...new Set(
      shipped
        .map((file) => file.slice(prefix.length).split("/")[0])
        .filter(
          (skill) => skill !== "descriptor.json" && skill !== "README.md",
        ),
    ),
  ].sort();
  if (JSON.stringify(skills) !== JSON.stringify(CANONICAL_SKILLS)) {
    throw new Error(
      `${name}: packed skills ${skills.join(", ")} differ from ${CANONICAL_SKILLS.join(", ")}`,
    );
  }
  for (const skill of skills) {
    if (!files.has(`${prefix}${skill}/SKILL.md`)) {
      throw new Error(`${name}: packed skill ${skill} has no SKILL.md`);
    }
  }
  if (!files.has(`${prefix}agentflow/references/authoring.md`)) {
    throw new Error(`${name}: packed skills are missing their references`);
  }
}

/** Skills every release must ship; matches `skills/descriptor.json`. */
export const CANONICAL_SKILLS = [
  "agentflow",
  "agentflow-beads",
  "agentflow-modules",
] as const;

export async function pack(names: string[], destination: string) {
  const artifacts = new Map<string, PackedPackage>();
  const workspaces = await dependencyClosure(names);
  for (const [name, { directory, manifest }] of workspaces) {
    const filename = `${name.slice(1).replace("/", "-")}-${manifest.version}.tgz`;
    const packArgs = [
      "pm",
      "pack",
      "--ignore-scripts",
      "--quiet",
      "--destination",
      destination,
    ];
    if (name === cliPackage) {
      const staging = await mkdtemp(join(destination, "cli-"));
      try {
        for (const file of ["README.md", "LICENSE"]) {
          await Bun.write(join(staging, file), Bun.file(join(directory, file)));
        }
        for await (const file of new Bun.Glob("src/**/*").scan({
          cwd: directory,
        })) {
          if (file.startsWith("src/skills/skills/")) continue;
          await Bun.write(join(staging, file), Bun.file(join(directory, file)));
        }
        const dependencies = Object.fromEntries(
          Object.entries(manifest.dependencies ?? {}).map(
            ([dependency, range]) => {
              const workspace = workspaces.get(dependency);
              return [
                dependency,
                workspace
                  ? publishedRange(range, workspace.manifest.version)
                  : range,
              ];
            },
          ),
        );
        await Bun.write(
          join(staging, "package.json"),
          JSON.stringify({ ...manifest, dependencies }),
        );
        await syncSkillTree({
          canonicalRoot: Bun.fileURLToPath(new URL("skills/", root)),
          packagedRoot: join(staging, "src", "skills", "skills"),
          version: manifest.version,
        });
        await bun(packArgs, staging);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    } else {
      await bun(packArgs, directory);
    }
    artifacts.set(
      name,
      await readArchive(`${destination}/${filename}`, manifest),
    );
  }
  return artifacts;
}
