export const npmRegistry = "https://registry.npmjs.org/";
export const cliPackage = "@nones/agentflow";

const workspaces = new Map([
  ["@nones/agentflow-core", "apps/core"],
  ["@nones/agentflow-opencode", "providers/opencode"],
  ["@nones/agentflow-beads", "modules/beads"],
  ["@nones/agentflow-strategy-agent", "strategy/agent"],
  ["@nones/agentflow-strategy-workflow", "strategy/workflow"],
  ["@nones/agentflow-strategy-goal", "strategy/goal"],
  [cliPackage, "apps/cli"],
]);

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
      ? configured === "workspace:^" &&
        range === `^${(await readWorkspace(name)).manifest.version}`
      : range === configured && Bun.semver.satisfies(configured, configured);
    if (!valid) {
      throw new Error(
        `${manifest.name}: invalid packed range ${name}@${range}`,
      );
    }
  }

  return { file, bytes, manifest, integrity: digest(bytes) };
}

export async function pack(names: string[], destination: string) {
  const artifacts = new Map<string, PackedPackage>();
  for (const [name, { directory, manifest }] of await dependencyClosure(
    names,
  )) {
    const filename = `${name.slice(1).replace("/", "-")}-${manifest.version}.tgz`;
    await bun(
      [
        "pm",
        "pack",
        "--ignore-scripts",
        "--quiet",
        "--destination",
        destination,
      ],
      directory,
    );
    artifacts.set(
      name,
      await readArchive(`${destination}/${filename}`, manifest),
    );
  }
  return artifacts;
}
