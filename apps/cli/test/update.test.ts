import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CliError } from "../src/errors";
import {
  CLI_PACKAGE,
  candidateAddArguments,
  candidateDirectory,
  defaultGlobalRoot,
  globalAddArguments,
  globalCommand,
  installedVersion,
  isProjectInstall,
  resolveExecutable,
  runUpdate,
  setRegistryOrigin,
  stageCandidate,
  type ProcessResult,
  type ProcessRunner,
  type UpdateDependencies,
  type UpdateResult,
} from "../src/update";

/**
 * `agentflow update --check` and `agentflow update` against a fixture registry.
 *
 * The fixture serves a two-release manifest and real gzipped tarballs built on
 * the fly, so integrity and candidate verification run for real. `run` is a
 * fixture process runner: it resolves a local candidate tarball exactly as
 * `bun add ./tarball` would (package tree plus the executable launcher), and
 * it can simulate Bun writing the global install, failing it, failing only the
 * follow-up run, and an unreachable registry. No test contacts the public
 * registry, mutates a project dependency, touches the real Bun global root, or
 * publishes anything.
 */

const tempDirs: string[] = [];
const restores: (() => void)[] = [];

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix = "agentflow-update-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileAt(
  root: string,
  rel: string,
  content: string | Uint8Array,
): string {
  const absolute = join(root, rel);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  return absolute;
}

function readFileAt(path: string): string {
  return readFileSync(path, "utf8");
}

function sha512(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

interface ReleaseSpec {
  version: string;
  /** Override the packaged `package.json` (name/version/bin) for bad fixtures. */
  manifest?: Record<string, unknown>;
  /** Omit the executable entry. */
  withoutBin?: boolean;
  /**
   * Executable body that never prints the version, so a staged candidate
   * installs but fails its smoke run.
   */
  brokenBin?: boolean;
}

/** A gzipped tarball `Bun.Archive` can read, laid out like `bun pm pack`. */
async function buildTarball(spec: ReleaseSpec): Promise<Uint8Array> {
  const dir = tempDir("agentflow-tarball-");
  const body = spec.brokenBin
    ? `#!/usr/bin/env bun\nprocess.exit(3);\n`
    : `#!/usr/bin/env bun\nconsole.log("agentflow ${spec.version}");\n`;
  const files: Record<string, string> = {
    "package/package.json": JSON.stringify({
      name: CLI_PACKAGE,
      version: spec.version,
      type: "module",
      bin: { agentflow: "./src/main.ts" },
      ...spec.manifest,
    }),
    "package/README.md": `# agentflow ${spec.version}\n`,
  };
  if (!spec.withoutBin) files["package/src/main.ts"] = body;
  for (const [rel, content] of Object.entries(files))
    writeFileAt(dir, rel, content);
  return new Uint8Array(
    await new Bun.Archive(files, { compress: "gzip" }).bytes(),
  );
}

interface FixtureRegistry {
  url: string;
  requests: string[];
  releases: Map<string, Uint8Array>;
  setRelease(version: string, bytes: Uint8Array): void;
  /** Report a wrong sha512 for every release. */
  corruptIntegrity(): void;
  dropLatest(): void;
}

async function fixtureRegistry(specs: ReleaseSpec[]): Promise<FixtureRegistry> {
  const releases = new Map<string, Uint8Array>();
  for (const spec of specs)
    releases.set(spec.version, await buildTarball(spec));
  const requests: string[] = [];
  let intact = true;
  let latestDown = false;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      requests.push(path);
      if (path.startsWith("/tar/")) {
        const version = path.slice("/tar/".length);
        const bytes = releases.get(version);
        if (!bytes) return new Response("missing", { status: 404 });
        return new Response(bytes, {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (path !== `/${CLI_PACKAGE}`)
        return new Response("unknown", { status: 404 });
      if (latestDown) return new Response("offline", { status: 503 });
      const versions: Record<string, unknown> = {};
      for (const [version, bytes] of releases) {
        versions[version] = {
          name: CLI_PACKAGE,
          version,
          dist: {
            tarball: `${server.url}tar/${version}`,
            integrity: intact ? sha512(bytes) : `sha512-${"A".repeat(86)}==`,
          },
        };
      }
      const sorted = [...releases.keys()].sort((a, b) =>
        Bun.semver.order(a, b),
      );
      return Response.json({
        name: CLI_PACKAGE,
        "dist-tags": { latest: sorted[sorted.length - 1] },
        versions,
      });
    },
  });
  restores.push(setRegistryOrigin(server.url.href));
  restores.push(() => server.stop(true));

  return {
    url: server.url.href,
    requests,
    releases,
    setRelease(version, bytes) {
      releases.set(version, bytes);
    },
    corruptIntegrity() {
      intact = false;
    },
    dropLatest() {
      latestDown = true;
    },
  };
}

// --- fixture Bun -----------------------------------------------------------

/** Extract one package from a tarball exactly as installing it would. */
async function addLocalPackage(
  tarballPath: string,
  nodeModules: string,
  binDir: string,
): Promise<void> {
  const archive = new Bun.Archive(new Uint8Array(readFileSync(tarballPath)));
  const files = await archive.files();
  for (const [member, file] of files) {
    if (!member.startsWith("package/")) continue;
    const rel = member.slice("package/".length);
    writeFileAt(nodeModules, rel, new Uint8Array(await file.arrayBuffer()));
  }
  const manifest = JSON.parse(
    readFileAt(join(nodeModules, "package.json")),
  ) as {
    bin?: Record<string, string>;
  };
  const script = manifest.bin?.agentflow;
  if (!script) return;
  const launcher = join(binDir, "agentflow");
  mkdirSync(binDir, { recursive: true });
  rmSync(launcher, { force: true });
  const executable = resolve(nodeModules, script);
  chmodSync(executable, 0o755);
  symlinkSync(executable, launcher);
}

/** The version a package tree records, or null. */
function treeVersion(nodeModules: string): string | null {
  try {
    return (
      JSON.parse(readFileAt(join(nodeModules, "package.json"))) as {
        version: string;
      }
    ).version;
  } catch {
    return null;
  }
}

interface FakeBunOptions {
  /** Global activation fails with this exit code before writing anything. */
  globalCode?: number;
  /** Global activation writes a broken install of the requested version. */
  partial?: boolean;
  /** The package version is written but the launcher is left without running. */
  brokenLauncher?: boolean;
  /**
   * The global registry is unreachable. `failActivation` makes the first
   * global attempt fail first, so a rollback then meets an offline registry.
   */
  registryOffline?: boolean;
  failActivation?: boolean;
}

interface FakeBun {
  run: ProcessRunner;
  calls: string[][];
  /** Every argv the fixture ran, including smoke and verification runs. */
  all: () => string[][];
}

/**
 * Fixture process runner. It understands only the two package installs and the
 * `--version` runs the implementation is allowed to use, and it fails loudly
 * on anything else, so a stray or interpolated command cannot pass unnoticed.
 */
function fakeBun(bunRoot: string, options: FakeBunOptions = {}): FakeBun {
  const calls: string[][] = [];
  const globalBinDir = join(bunRoot, "bin");
  const globalNodeModules = join(
    bunRoot,
    "node_modules",
    ...CLI_PACKAGE.split("/"),
  );
  let smokeVersion: string | null = null;
  let activationAttempted = false;

  const finish = (code: number, stdout = "", stderr = ""): ProcessResult => ({
    code,
    stdout,
    stderr,
  });

  const run: ProcessRunner = async (argv, { cwd }) => {
    calls.push([...argv]);
    const [command, ...rest] = argv;
    if (command === "add") {
      const spec = rest.find(
        (part) => part.endsWith(".tgz") && !part.startsWith("--"),
      );
      if (!spec || !rest.includes("--ignore-scripts")) {
        throw new Error(`fixture bun: unexpected install ${argv.join(" ")}`);
      }
      if (!rest.includes("--global")) {
        const nodeModules = join(
          cwd,
          "node_modules",
          ...CLI_PACKAGE.split("/"),
        );
        await addLocalPackage(
          spec,
          nodeModules,
          join(cwd, "node_modules", ".bin"),
        );
        smokeVersion = treeVersion(nodeModules);
        return finish(0, "installed candidate");
      }
      const first = !activationAttempted;
      activationAttempted = true;
      if (first && (options.failActivation || options.globalCode)) {
        return finish(options.globalCode ?? 1, "", "activation refused");
      }
      if (first && options.partial) {
        rmSync(globalNodeModules, { recursive: true, force: true });
        writeFileAt(
          globalNodeModules,
          "package.json",
          JSON.stringify({ name: CLI_PACKAGE, version: "1.1.0" }),
        );
        return finish(0, "partially activated");
      }
      await addLocalPackage(spec, globalNodeModules, globalBinDir);
      return finish(0, "activated");
    }
    if (rest.join(" ") === "--version" && command !== "add") {
      if (
        options.registryOffline &&
        options.partial &&
        treeVersion(globalNodeModules) === "1.0.0" &&
        (command === join(globalBinDir, "agentflow") ||
          command.includes(globalNodeModules))
      ) {
        return finish(1, "", "restored executable broken");
      }
      if (
        options.brokenLauncher &&
        (command === join(globalBinDir, "agentflow") ||
          command.includes(globalNodeModules)) &&
        treeVersion(globalNodeModules) === "1.1.0"
      ) {
        // Only the freshly activated 1.1.0 executable fails; the rollback runs
        // the restored 1.0.0 launcher for real.
        return finish(1, "", "launcher broken");
      }
      if (
        command.startsWith("/") &&
        command.endsWith("/node_modules/.bin/agentflow")
      ) {
        // Candidate smoke run: the fixture records which version it installed.
        if (smokeVersion === null)
          return finish(1, "", "no candidate installed");
        const child = Bun.spawn({
          cmd: [command, "--version"],
          cwd,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, code] = await Promise.all([
          new Response(child.stdout).text(),
          child.exited,
        ]);
        return finish(code, stdout, "");
      }
      if (command.startsWith("/")) {
        const child = Bun.spawn({
          cmd: [command, "--version"],
          cwd,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return finish(code, stdout, stderr);
      }
    }
    throw new Error(`fixture bun: unsupported command ${argv.join(" ")}`);
  };

  return { run, calls, all: () => calls.map((call) => [...call]) };
}

interface Harness {
  bunRoot: string;
  globalRoot: string;
  deps: UpdateDependencies;
  calls: string[][];
  fetches: string[];
  /** A real file owned by the global install, as passed to `entrypoint`. */
  executable: string;
  /** A project directory outside the global root; never the install owner. */
  cwd: string;
  scratchParent: string;
}

/** A global install root isolated in its own temporary `BUN_INSTALL`. */
function harness(
  options: FakeBunOptions & { global?: boolean; previous?: string } = {},
): Harness {
  const bunRoot = join(tempDir("agentflow-bun-"), "install", "global");
  mkdirSync(bunRoot, { recursive: true });
  installGlobal(bunRoot, options.previous ?? "1.0.0");
  const executable = join(
    bunRoot,
    "node_modules",
    CLI_PACKAGE,
    "bin",
    "agentflow",
  );
  const fake = fakeBun(bunRoot, options);
  const fetches: string[] = [];
  const scratchParent = tempDir("agentflow-scratch-");
  return {
    bunRoot,
    globalRoot: bunRoot,
    calls: fake.calls,
    fetches,
    executable,
    // The invocation cwd is always a project, even for a global CLI: a
    // `node_modules` in the caller's tree must not change ownership.
    cwd: tempDir("agentflow-project-"),
    scratchParent,
    deps: {
      fetch: async (url, signal) => {
        fetches.push(url);
        return fetch(url, { signal });
      },
      run: fake.run,
      resolveGlobalRoot: async () =>
        options.global === false ? null : bunRoot,
    },
  };
}

/** A usable global install of one release, as Bun would leave it. */
function installGlobal(root: string, version: string): void {
  const pkg = join(root, "node_modules", ...CLI_PACKAGE.split("/"));
  rmSync(pkg, { recursive: true, force: true });
  writeFileAt(
    pkg,
    "package.json",
    JSON.stringify({
      name: CLI_PACKAGE,
      version,
      bin: { agentflow: "./bin/agentflow" },
    }),
  );
  const bin = writeFileAt(
    pkg,
    "bin/agentflow",
    `#!/bin/sh\necho "agentflow ${version}"\n`,
  );
  chmodSync(bin, 0o755);
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const launcher = join(binDir, "agentflow");
  rmSync(launcher, { force: true });
  symlinkSync(bin, launcher);
  writeFileAt(
    root,
    "bun.lock",
    `{"lockfileVersion":1,"packages":{"${CLI_PACKAGE}":["${CLI_PACKAGE}@${version}"]}}\n`,
  );
}

function update(h: Harness, extra: Record<string, unknown> = {}) {
  return runUpdate({
    cwd: h.cwd,
    entrypoint: h.executable,
    scratchDir: h.scratchParent,
    cacheDir: join(h.globalRoot, "cache"),
    env: { ...Bun.env, BUN_INSTALL_BIN: join(h.globalRoot, "bin") },
    deps: h.deps,
    ...extra,
  });
}

function readInstalledVersion(root: string): string | undefined {
  try {
    return (
      JSON.parse(
        readFileAt(join(root, "node_modules", CLI_PACKAGE, "package.json")),
      ) as {
        version: string;
      }
    ).version;
  } catch {
    return undefined;
  }
}

function installedBin(root: string): string {
  return readFileAt(join(root, "bin", "agentflow"));
}

describe("update --check", () => {
  test("reports current and available for a newer release", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness();
    const result = await update(h, { check: true });
    expect(result.action).toBe("available");
    expect(result.current).toBe("1.0.0");
    expect(result.available).toBe("1.1.0");
    expect(result.channel).toBe("latest");
    expect(result.package).toBe(CLI_PACKAGE);
    expect(result.integrity).toMatch(/^sha512-/);
    expect(h.calls).toEqual([]);
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
  });

  test("is up-to-date when the installed version matches latest", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ previous: "1.1.0" });
    const result = await update(h, { check: true });
    expect(result.action).toBe("up-to-date");
    expect(result.available).toBe("1.1.0");
    expect(result.integrity).toBeNull();
  });

  test("picks the exact requested version", async () => {
    const registry = await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0" },
    ]);
    const h = harness();
    const result = await update(h, { check: true, version: "1.1.0" });
    expect(result.available).toBe("1.1.0");
    expect(registry.requests.some((path) => path.startsWith("/tar/"))).toBe(
      true,
    );
  });

  test("rejects an unknown explicit version", async () => {
    await fixtureRegistry([{ version: "1.0.0" }]);
    const h = harness();
    await expect(update(h, { check: true, version: "2.0.0" })).rejects.toThrow(
      /not published/,
    );
  });

  test("rejects a request that is neither version nor channel", async () => {
    await fixtureRegistry([{ version: "1.0.0" }]);
    const h = harness();
    await expect(
      update(h, { check: true, version: "1.2; rm -rf /" }),
    ).rejects.toThrow(/neither a version nor a channel/);
  });

  test("fails offline without touching the installed CLI", async () => {
    const registry = await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0" },
    ]);
    registry.dropLatest();
    const h = harness();
    await expect(update(h, { check: true })).rejects.toThrow(/503/);
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
    expect(h.calls).toEqual([]);
  });

  test("a network failure keeps the current CLI usable", async () => {
    const h = harness();
    h.deps.fetch = async () => {
      throw new Error("connection refused");
    };
    restores.push(setRegistryOrigin("https://127.0.0.1:1/"));
    await expect(update(h, { check: true })).rejects.toThrow(
      /could not reach the registry/,
    );
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
  });

  test("corrupt integrity metadata is rejected before install", async () => {
    const registry = await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0" },
    ]);
    registry.corruptIntegrity();
    const h = harness();
    await expect(update(h, { check: true })).rejects.toThrow(
      /integrity does not match/,
    );
    expect(h.calls).toEqual([]);
  });

  test("rejects a release without integrity metadata", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          name: CLI_PACKAGE,
          "dist-tags": { latest: "9.0.0" },
          versions: { "9.0.0": { dist: { tarball: "tar/9.0.0" } } },
        }),
    });
    restores.push(setRegistryOrigin(server.url.href));
    restores.push(() => server.stop(true));
    const h = harness();
    await expect(update(h, { check: true })).rejects.toThrow(
      /no usable dist.integrity/,
    );
  });

  test("rejects a tarball that is not the requested release", async () => {
    const registry = await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0" },
    ]);
    // Serve the 1.0.0 tarball for 1.1.0 with a matching digest: integrity is
    // fine, but the archive proves the wrong version.
    registry.setRelease("1.1.0", registry.releases.get("1.0.0")!);
    const h = harness();
    await expect(update(h)).rejects.toThrow(
      /not the requested agentflow version/,
    );
    expect(h.calls).toEqual([]);
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
  });

  test("rejects a manifest with the wrong package name", async () => {
    const registry = await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0" },
    ]);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path.startsWith("/tar/"))
          return new Response(
            registry.releases.get(path.slice("/tar/".length))!,
          );
        return Response.json({ name: "other-package", versions: {} });
      },
    });
    restores.push(setRegistryOrigin(server.url.href));
    restores.push(() => server.stop(true));
    const h = harness();
    await expect(update(h, { check: true })).rejects.toThrow(
      /unexpected manifest/,
    );
  });
});

describe("update", () => {
  test("smokes the verified candidate before it activates the same release", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness();
    const result = await update(h);

    expect(result.ok).toBe(true);
    expect(result.action).toBe("installed");
    expect(result.current).toBe("1.1.0");
    expect(result.command).toBe(globalAddArguments(result.tarball!).join(" "));
    expect(result.installRoot).toBe(h.globalRoot);

    // Exactly two installs: the local candidate first, then the global one.
    const installs = h.calls.filter((argv) => argv[0] === "add");
    expect(installs).toHaveLength(2);
    expect(installs[0]![1]).toBe("--ignore-scripts");
    expect(installs[0]!.at(-1)).toBe(result.tarball);
    expect(installs[0]!.at(-1)).toEndWith("/agentflow-1.1.0.tgz");
    expect(installs[1]).toEqual(
      globalAddArguments(
        join(h.globalRoot, "cache", "1.1.0", "agentflow-1.1.0.tgz"),
      ),
    );
    expect(installs[1]).toContain("--ignore-scripts");
    expect(installs[1]).toContain("--registry=https://registry.npmjs.org/");
    // The smoke run used the executable Bun installed, before activation.
    const smoke = h.calls.find((argv) => argv[1] === "--version");
    expect(smoke?.[0]).toStartWith(h.scratchParent);
    expect(smoke?.[0]).toEndWith("/node_modules/.bin/agentflow");

    // The bin that activation installed is what a user runs next.
    expect(readInstalledVersion(h.globalRoot)).toBe("1.1.0");
    expect(installedBin(h.globalRoot)).toContain("agentflow");
    expect(result.notes.join(" ")).toContain("activated executable:");
    expect(result.notes.join(" ")).toContain("activated verified tarball");
    // Private scratch bytes are gone; the global lock is released.
    expect(readdirSync(h.scratchParent)).toEqual([]);
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(false);
  });

  test("refuses a candidate that cannot run and leaves the global install intact", async () => {
    await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0", brokenBin: true },
    ]);
    const h = harness();
    const error = await update(h).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain("failed its smoke check");
    expect((error as CliError).hint).toContain("was not changed");
    // Only the local candidate install ran; no global command was attempted.
    expect(h.calls.filter((argv) => argv.includes("--global"))).toEqual([]);
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
    expect(readFileAt(join(h.globalRoot, "bun.lock"))).toContain("1.0.0");
    expect(readdirSync(h.scratchParent)).toEqual([]);
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(false);
  });

  test("restores the previous version when Bun refuses the install", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ globalCode: 1 });
    const result = await update(h);
    expect(result.ok).toBe(false);
    expect(result.action).toBe("up-to-date");
    expect(result.current).toBe("1.0.0");
    // Smoke first, refused activation, then an exact restore of 1.0.0.
    const globals = h.calls.filter((argv) => argv.includes("--global"));
    expect(globals).toEqual([
      globalAddArguments(
        join(h.globalRoot, "cache", "1.1.0", "agentflow-1.1.0.tgz"),
      ),
    ]);
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
    expect(result.command).toContain("1.0.0");
    expect(result.notes.join(" ")).toContain(
      "saved previous install was put back and runs",
    );
    expect(result.notes.join(" ")).not.toContain("was not replaced");
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(false);
  });

  test("rolls back a partial activation to the previous tested version", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ partial: true });
    const result = await update(h);
    expect(result.ok).toBe(false);
    expect(result.current).toBe("1.0.0");
    const globals = h.calls.filter((argv) => argv.includes("--global"));
    expect(globals).toEqual([
      globalAddArguments(
        join(h.globalRoot, "cache", "1.1.0", "agentflow-1.1.0.tgz"),
      ),
    ]);
    // The half-written 1.1.0 tree is replaced by a working 1.0.0 launcher.
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
    expect(installedBin(h.globalRoot)).toContain("agentflow");
    expect(
      existsSync(
        join(h.globalRoot, "node_modules", CLI_PACKAGE, "bin", "agentflow"),
      ),
    ).toBe(true);
    expect(result.notes.join(" ")).toContain("update to 1.1.0 failed");
    expect(result.notes.join(" ")).toContain(
      "saved previous install was put back and runs",
    );
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(false);
  });

  test("rolls back when the activated executable does not run", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ brokenLauncher: true });
    const result = await update(h);
    expect(result.ok).toBe(false);
    expect(result.current).toBe("1.0.0");
    const globals = h.calls.filter((argv) => argv.includes("--global"));
    expect(globals).toEqual([
      globalAddArguments(
        join(h.globalRoot, "cache", "1.1.0", "agentflow-1.1.0.tgz"),
      ),
    ]);
    expect(result.notes.join(" ")).toContain("update to 1.1.0 failed");
    expect(result.notes.join(" ")).toContain(
      "saved previous install was put back and runs",
    );
    expect(result.notes.join(" ")).not.toContain("was not replaced");
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(false);
  });

  test("falls back to saved bytes when the registry cannot restore", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ failActivation: true, registryOffline: true });
    const result = await update(h);
    expect(result.ok).toBe(false);
    // Activation failed, the registry could not restore 1.0.0, so the saved
    // previous package and bun.lock were put back and proven by running.
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
    expect(installedBin(h.globalRoot)).toContain("agentflow");
    expect(readFileAt(join(h.globalRoot, "bun.lock"))).toContain("1.0.0");
    expect(result.notes.join(" ")).toContain(
      "saved previous install was put back and runs",
    );
    expect(result.notes.join(" ")).not.toContain("was not replaced");
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(false);
  });

  test("reports a restore it cannot verify instead of claiming success", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    // A partial activation leaves a broken install, and the registry is then
    // unreachable: the saved files cannot be proven to run, so the update
    // reports that honestly and keeps the lock instead of claiming success.
    const h = harness({ partial: true, registryOffline: true });
    const error = await update(h).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain(
      "restoring the previous agentflow did not complete",
    );
    expect((error as CliError).hint).toContain(".agentflow-update.lock");
    // The tree that could not be proven keeps the lock to block a racing run.
    expect(
      existsSync(join(h.globalRoot, "cache", ".agentflow-update.lock")),
    ).toBe(true);
  });

  test("a concurrent update is refused by the install lock", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness();
    const cache = join(h.globalRoot, "cache");
    mkdirSync(cache, { mode: 0o700 });
    writeFileAt(cache, ".agentflow-update.lock", "someone-else\n");
    await expect(update(h)).rejects.toThrow(
      /another agentflow update is in progress/,
    );
    expect(h.calls).toEqual([]);
    expect(readInstalledVersion(h.globalRoot)).toBe("1.0.0");
  });

  test("never mutates a project install", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ global: false });
    const result = await update(h);
    expect(result.action).toBe("not-global");
    expect(result.installRoot).toBeNull();
    expect(h.calls).toEqual([]);
    expect(h.fetches).toEqual([]);
    expect(result.notes.join(" ")).toContain(
      "not run from the Bun global install",
    );
  });

  test("a global CLI updates from inside a project with its own node_modules", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness();
    const project = tempDir("agentflow-project-deps-");
    writeFileAt(
      project,
      `node_modules/${CLI_PACKAGE}/package.json`,
      JSON.stringify({ name: CLI_PACKAGE, version: "1.0.0" }),
    );
    const result = await runUpdate({
      check: true,
      cwd: project,
      entrypoint: h.executable,
      scratchDir: h.scratchParent,
      cacheDir: join(h.globalRoot, "cache"),
      env: { ...Bun.env, BUN_INSTALL_BIN: join(h.globalRoot, "bin") },
      deps: h.deps,
    });
    expect(result.action).toBe("available");
  });

  test("does nothing when already at the latest version", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness({ previous: "1.1.0" });
    const result: UpdateResult = await update(h);
    expect(result.action).toBe("up-to-date");
    expect(h.calls).toEqual([]);
  });

  test("fails before any request when Bun is too old", async () => {
    await fixtureRegistry([{ version: "1.0.0" }, { version: "1.1.0" }]);
    const h = harness();
    await expect(
      update(h, {
        minimumBun: "1.4.5",
        env: { AGENTFLOW_BUN_VERSION: "1.2.0" },
      }),
    ).rejects.toThrow(/older than the 1.4.5 minimum/);
    expect(h.fetches).toEqual([]);
  });
});

describe("update helpers", () => {
  test("resolves the global root from BUN_INSTALL and HOME", async () => {
    expect(await defaultGlobalRoot({ BUN_INSTALL: "/opt/bun" })).toBe(
      "/opt/bun/install/global",
    );
    expect(await defaultGlobalRoot({ HOME: "/home/me" })).toBe(
      "/home/me/.bun/install/global",
    );
    expect(await defaultGlobalRoot({})).toBeNull();
  });

  test("classifies the running executable by its real path, not the cwd", () => {
    const root = join(tempDir("agentflow-global-"), "install", "global");
    const installed = writeFileAt(
      root,
      join("node_modules", CLI_PACKAGE, "bin", "agentflow"),
      "#!/usr/bin/env bun\n",
    );
    const project = writeFileAt(
      tempDir("agentflow-project-"),
      join("node_modules", CLI_PACKAGE, "bin", "agentflow"),
      "#!/usr/bin/env bun\n",
    );
    expect(isProjectInstall(root, resolveExecutable(installed))).toBe(false);
    expect(isProjectInstall(root, resolveExecutable(project))).toBe(true);
    expect(
      isProjectInstall(root, resolveExecutable(join(project, "missing"))),
    ).toBe(true);
    expect(isProjectInstall(null, resolveExecutable(installed))).toBe(true);
    expect(isProjectInstall(root, null)).toBe(true);
  });

  test("install arguments are exact, script-free and pinned to the public registry", () => {
    expect(globalAddArguments("/tmp/candidate.tgz")).toEqual([
      "add",
      "--global",
      "--exact",
      "--ignore-scripts",
      "/tmp/candidate.tgz",
      "--registry=https://registry.npmjs.org/",
    ]);
    expect(candidateAddArguments("/tmp/x/candidate.tgz")).toEqual([
      "add",
      "--ignore-scripts",
      "/tmp/x/candidate.tgz",
    ]);
    expect(() => globalAddArguments("1.2.3; rm -rf /")).toThrow(CliError);
  });

  test("candidate directories are version-scoped and validated", () => {
    expect(candidateDirectory("/g", "1.2.3")).toBe("/g/1.2.3");
    expect(() => candidateDirectory("/g", "../../etc")).toThrow(CliError);
  });

  test("reports the installed version or null", async () => {
    const root = tempDir("agentflow-installed-");
    expect(await installedVersion(root)).toBeNull();
    writeFileAt(
      root,
      `node_modules/${CLI_PACKAGE}/package.json`,
      JSON.stringify({ name: CLI_PACKAGE, version: "2.3.4" }),
    );
    expect(await installedVersion(root)).toBe("2.3.4");
    writeFileAt(
      root,
      `node_modules/${CLI_PACKAGE}/package.json`,
      JSON.stringify({ name: "other", version: "2.3.4" }),
    );
    expect(await installedVersion(root)).toBeNull();
    writeFileAt(root, `node_modules/${CLI_PACKAGE}/package.json`, "{not json");
    expect(await installedVersion(root)).toBeNull();
  });

  test("kept candidate bytes still verify", async () => {
    const registry = await fixtureRegistry([
      { version: "1.0.0" },
      { version: "1.1.0" },
    ]);
    const kept = new Uint8Array(registry.releases.get("1.1.0")!);
    await stageCandidate(
      kept,
      "1.1.0",
      join(tempDir("agentflow-replay-"), "candidate"),
    );
    await expect(
      stageCandidate(
        kept,
        "2.0.0",
        join(tempDir("agentflow-replay-"), "candidate"),
      ),
    ).rejects.toThrow(/not the requested agentflow version/);
  });
});
