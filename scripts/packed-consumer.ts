import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  CANONICAL_SKILLS,
  bun,
  cliPackage,
  readWorkspace,
  type PackedPackage,
} from "./packages";

interface RegistryPackage {
  bytes: Uint8Array;
  manifest: {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
  };
}

export async function scratch<T>(
  prefix: string,
  operation: (directory: string) => Promise<T>,
) {
  const directory = await mkdtemp(`/tmp/${prefix}-`);
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function installSmoke(
  artifacts: Map<string, PackedPackage>,
  names: string[],
) {
  const packages = await scratch("agentflow-externals", (directory) =>
    registryPackages(artifacts, directory),
  );
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      const artifact = packages.get(
        decodeURIComponent(path.replace(/^\/(?:tar\/)?/, "")),
      );
      if (!artifact) return new Response("Unknown package", { status: 404 });
      if (path.startsWith("/tar/"))
        return new Response(new Uint8Array(artifact.bytes), {
          headers: { "content-type": "application/octet-stream" },
        });

      const { name, version } = artifact.manifest;
      const integrity = new Bun.CryptoHasher("sha512")
        .update(artifact.bytes)
        .digest("base64");
      return Response.json({
        name,
        "dist-tags": { latest: version },
        versions: {
          [version]: {
            ...artifact.manifest,
            dist: {
              tarball: `${server.url}tar/${encodeURIComponent(name)}`,
              integrity: `sha512-${integrity}`,
            },
          },
        },
      });
    },
  });

  try {
    await scratch("agentflow-consumer", async (directory) => {
      const home = `${directory}/home`;
      await mkdir(home);
      const env = { HOME: home, XDG_CONFIG_HOME: home, PATH: Bun.env.PATH };
      const dependencies = Object.fromEntries(
        names.map((name) => [name, selected(artifacts, name).manifest.version]),
      );
      await Bun.write(
        `${directory}/package.json`,
        JSON.stringify({
          name: "packed-consumer",
          private: true,
          type: "module",
          dependencies,
        }),
      );
      await Bun.write(
        `${directory}/bunfig.toml`,
        '[install]\nauto = "disable"\n',
      );
      await bun(
        [
          "install",
          "--no-env-file",
          "--ignore-scripts",
          "--no-cache",
          "--linker",
          "isolated",
          "--registry",
          registry.url.href,
          "--cache-dir",
          `${directory}/cache`,
        ],
        directory,
        env,
        AbortSignal.timeout(60_000),
      );

      const imports = names.flatMap((name) =>
        Object.keys(selected(artifacts, name).manifest.exports)
          .filter((entry) => entry !== "./package.json")
          .map(
            (entry) =>
              `import ${JSON.stringify(entry === "." ? name : `${name}${entry.slice(1)}`)};`,
          ),
      );
      await Bun.write(`${directory}/consumer.js`, `${imports.join("\n")}\n`);
      await Bun.write(
        `${directory}/consumer.ts`,
        `${imports.join("\n")}\nconst result: string = "loaded";\nif (result !== "loaded") throw new Error(result);\n`,
      );
      for (const script of ["consumer.js", "consumer.ts"]) {
        await bun(
          ["--no-env-file", script],
          directory,
          env,
          AbortSignal.timeout(30_000),
        );
      }

      if (names.includes("@nones/agentflow-ui")) {
        const version = selected(artifacts, "@nones/agentflow-ui").manifest
          .version;
        const binary = await bun(
          ["--no-env-file", "run", "agentflow-ui", "--version"],
          directory,
          env,
          AbortSignal.timeout(30_000),
        );
        if (binary.trim() !== `agentflow-ui ${version}`) {
          throw new Error("Packed Web UI binary did not report its version");
        }
        await Bun.write(
          `${directory}/web-ui.ts`,
          `import { serveWebUi } from "@nones/agentflow-ui";
const server = await serveWebUi({ port: 0, demo: true });
try {
  const page = await fetch(new URL("/", server.url));
  if (!page.ok || !page.headers.get("content-type")?.includes("text/html")) {
    throw new Error("Packed Web UI did not serve its browser entry");
  }
  const html = await page.text();
  const asset = html.match(/<script[^>]+src=["']([^"']+)["']/i)?.[1];
  if (!asset) throw new Error("Packed Web UI is missing its compiled entry script");
  const script = await fetch(new URL(asset, server.url));
  if (!script.ok || !script.headers.get("content-type")?.includes("javascript")) {
    throw new Error("Packed Web UI did not serve its JavaScript bundle");
  }
  const bootstrap = await fetch(new URL("/api/bootstrap", server.url));
  const result = await bootstrap.json();
  if (!bootstrap.ok || !result.ok || result.data.demo !== true) {
    throw new Error("Packed Web UI did not return demo bootstrap data");
  }
} finally {
  await server.close();
}
`,
        );
        await bun(
          ["--no-env-file", "web-ui.ts"],
          directory,
          env,
          AbortSignal.timeout(30_000),
        );
      }

      if (names.length === 1 && names[0] === "@nones/agentflow-core") {
        await Bun.write(
          `${directory}/embedded.ts`,
          Bun.file(new URL("../examples/core.ts", import.meta.url)),
        );
        const output = await bun(
          ["--no-env-file", "embedded.ts"],
          directory,
          env,
          AbortSignal.timeout(30_000),
        );
        if (output.trim() !== "Hello from core") {
          throw new Error(`Unexpected embedded core output: ${output}`);
        }
      }

      if (names.includes("@nones/agentflow-strategy-shell")) {
        for (const file of ["shell.config.ts", "dynamic-steps.ts"]) {
          await Bun.write(
            `${directory}/${file}`,
            Bun.file(new URL(`../examples/${file}`, import.meta.url)),
          );
        }
        await Bun.write(
          `${directory}/shell-workflow.ts`,
          `import { closeClient, connectClient, createFlow } from "@nones/agentflow";
import { startServer } from "@nones/agentflow/server";
import dynamicSteps from "./dynamic-steps";
import config from "./shell.config";

const cwd = import.meta.dir;
const server = await startServer({ config, cwd, stateDir: cwd + "/state" });
try {
  const client = await connectClient({ socketPath: server.socketPath });
  try {
    const result = await dynamicSteps(createFlow(client, { cwd }));
    if (result.version !== Bun.version) throw new Error("Unexpected shell step output");
  } finally {
    await closeClient(client);
  }
} finally {
  await server.close();
}
`,
        );
        await bun(
          ["--no-env-file", "shell-workflow.ts"],
          directory,
          env,
          AbortSignal.timeout(30_000),
        );
      }

      const cli = artifacts.get(cliPackage);
      if (names.includes(cliPackage) && cli) {
        const dependencies = Object.keys(
          cli.manifest.dependencies ?? {},
        ).sort();
        if (
          !Bun.deepEquals(dependencies, ["@nones/agentflow-core", "commander"])
        ) {
          throw new Error(
            `Packed CLI has unexpected dependencies: ${dependencies.join(", ")}`,
          );
        }
        await smokeCli(directory, env, cli.manifest.version, names);
        await smokeGlobalCli(
          directory,
          env,
          registry.url.href,
          cli.manifest.version,
        );
      }
      console.log(`Packed consumer installed and loaded ${names.join(", ")}`);
    });
  } finally {
    registry.stop(true);
  }
}

async function registryPackages(
  artifacts: Map<string, PackedPackage>,
  directory: string,
): Promise<Map<string, RegistryPackage>> {
  const packages = new Map<string, RegistryPackage>(artifacts);
  // Serve installed npm packages through the same loopback registry as the
  // workspace tarballs. The packed consumer does not use a public registry.
  async function addExternal(name: string, range: string, from: string) {
    if (artifacts.has(name)) return;
    const existing = packages.get(name);
    if (existing) {
      if (!Bun.semver.satisfies(existing.manifest.version, range))
        throw new Error(`Conflicting fixture versions for ${name}`);
      return;
    }

    const manifestFile = Bun.resolveSync(`${name}/package.json`, from);
    const manifest = (await Bun.file(
      manifestFile,
    ).json()) as RegistryPackage["manifest"];
    if (
      manifest.name !== name ||
      !Bun.semver.satisfies(manifest.version, range)
    )
      throw new Error(`Expected ${name}@${range} installed to pack-check`);

    const packageDir = dirname(manifestFile);
    await bun(
      ["pm", "pack", "--ignore-scripts", "--quiet", "--destination", directory],
      packageDir,
    );
    const filename = `${name.replace(/^@/, "").replace("/", "-")}-${manifest.version}.tgz`;
    const bytes = await Bun.file(`${directory}/${filename}`).bytes();
    packages.set(name, { bytes, manifest });
    for (const [dependency, version] of Object.entries(
      manifest.dependencies ?? {},
    ))
      await addExternal(dependency, version, packageDir);
  }

  for (const artifact of artifacts.values()) {
    const workspace = await readWorkspace(artifact.manifest.name);
    for (const [name, version] of Object.entries(
      artifact.manifest.dependencies ?? {},
    ))
      await addExternal(name, version, workspace.directory);
  }
  return packages;
}

function selected(artifacts: Map<string, PackedPackage>, name: string) {
  const artifact = artifacts.get(name);
  if (!artifact) throw new Error(`Missing packed package: ${name}`);
  return artifact;
}

async function smokeGlobalCli(
  directory: string,
  env: Record<string, string | undefined>,
  registry: string,
  version: string,
) {
  const binDir = `${directory}/global-bin`;
  const codex = `${directory}/codex`;
  const opencode = `${directory}/opencode`;
  const isolated = {
    ...env,
    BUN_INSTALL_GLOBAL_DIR: `${directory}/global-install`,
    BUN_INSTALL_BIN: binDir,
    CODEX_HOME: codex,
    OPENCODE_CONFIG_DIR: opencode,
  };
  await mkdir(binDir);
  await bun(
    [
      "add",
      "--global",
      "--exact",
      "--no-env-file",
      "--ignore-scripts",
      "--no-cache",
      "--registry",
      registry,
      `${cliPackage}@${version}`,
    ],
    directory,
    isolated,
    AbortSignal.timeout(60_000),
  );

  const bin = `${binDir}/agentflow`;
  const launch = async (args: string[]) => {
    const child = Bun.spawn([bin, ...args], {
      cwd: directory,
      env: isolated,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    });
    const [code, output, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0)
      throw new Error(
        `Global AgentFlow ${args[0]} failed (${code}): ${output}${error}`,
      );
    return output;
  };
  const output = await launch(["--version"]);
  if (output.trim() !== `agentflow ${version}`)
    throw new Error("Unexpected globally installed CLI version");
  const channel = [
    "connect",
    "pack-smoke",
    "--state-dir",
    `${directory}/state`,
  ];
  await launch([
    ...channel,
    "--as",
    "codex",
    "--to",
    "claude",
    "--message",
    "ready",
  ]);
  const batch = JSON.parse(
    await launch([...channel, "--as", "claude", "--receive", "--json"]),
  );
  if (batch.count !== 1 || batch.messages[0]?.message !== "ready")
    throw new Error(
      "Globally installed CLI could not deliver a channel message",
    );
  await launch(["init", "scaffold", "--format", "json"]);
  for (const file of ["agentflow.json", "AGENTS.md", ".agentflow/AGENTS.md"]) {
    if (!(await Bun.file(`${directory}/scaffold/${file}`).exists())) {
      throw new Error(`Global CLI init did not scaffold ${file}`);
    }
  }
  for (const [target, home] of [
    ["opencode", opencode],
    ["codex", codex],
  ] as const) {
    await launch([
      "skill",
      "install",
      "agentflow",
      "--target",
      target,
      "--scope",
      "user",
      "--json",
    ]);
    if (!(await Bun.file(`${home}/skills/agentflow/SKILL.md`).exists())) {
      throw new Error(
        `Global CLI did not install the ${target} workflow skill`,
      );
    }
  }
}

async function smokeCli(
  directory: string,
  env: Record<string, string | undefined>,
  version: string,
  packages: readonly string[],
) {
  const bin = `${directory}/node_modules/.bin/agentflow`;
  const child = Bun.spawn([bin, "--version"], {
    cwd: directory,
    env,
    signal: AbortSignal.timeout(30_000),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0 || output.trim() !== `agentflow ${version}`) {
    throw new Error(
      `Packed agentflow --version failed (${code}): ${output}${error}`,
    );
  }

  const skills = await Bun.spawn([bin, "skill", "list", "--json"], {
    cwd: directory,
    env,
    signal: AbortSignal.timeout(30_000),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [skillsCode, skillsOutput, skillsError] = await Promise.all([
    skills.exited,
    new Response(skills.stdout).text(),
    new Response(skills.stderr).text(),
  ]);
  if (skillsCode !== 0) {
    throw new Error(
      `Packed agentflow skill list failed (${skillsCode}): ${skillsOutput}${skillsError}`,
    );
  }
  const names = (JSON.parse(skillsOutput).skills as { name: string }[])
    .map(({ name }) => name)
    .sort();
  if (!Bun.deepEquals(names, [...CANONICAL_SKILLS])) {
    throw new Error(
      `Packed agentflow ships unexpected skills: ${names.join(", ")}`,
    );
  }

  if (
    !packages.includes("@nones/agentflow-opencode") ||
    !packages.includes("@nones/agentflow-strategy-workflow")
  ) {
    return;
  }

  const beads = packages.includes("@nones/agentflow-beads");
  await Bun.write(
    `${directory}/agentflow.ts`,
    `
import { defineConfig } from "@nones/agentflow";
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";
${beads ? 'import { createBeadsModule } from "@nones/agentflow-beads";' : ""}
export default defineConfig({
  defaultProfile: "smoke",
  profiles: { smoke: { adapter: "opencode", endpoint: "http://127.0.0.1:9" } },
  providers: [createOpenCodeAdapter()],
  strategies: [workflowStrategy],
  ${beads ? "modules: [createBeadsModule({ cwd: import.meta.dir })]," : ""}
});
`,
  );
  await bun(
    ["--no-env-file", bin, "config", "trust", "./agentflow.ts"],
    directory,
    env,
    AbortSignal.timeout(30_000),
  );
  await Bun.write(
    `${directory}/server.ts`,
    `
import { startServer } from "@nones/agentflow/server";
const handle = await startServer({
  stateDir: "./state",
  socketPath: process.cwd() + "/s.sock",
});
await handle.close();
`,
  );
  await bun(
    ["--no-env-file", "server.ts"],
    directory,
    env,
    AbortSignal.timeout(30_000),
  );
}
