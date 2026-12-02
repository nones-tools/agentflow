import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { bun, cliPackage, type PackedPackage } from "./packages";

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
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      const artifact = artifacts.get(
        decodeURIComponent(path.replace(/^\/(?:tar\/)?/, "")),
      );
      if (!artifact) return new Response("Unknown package", { status: 404 });
      if (path.startsWith("/tar/"))
        return new Response(artifact.bytes, {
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

      const cli = artifacts.get(cliPackage);
      if (names.includes(cliPackage) && cli)
        await smokeCli(directory, env, cli.manifest.version);
      console.log(`Packed consumer installed and loaded ${names.join(", ")}`);
    });
  } finally {
    registry.stop(true);
  }
}

function selected(artifacts: Map<string, PackedPackage>, name: string) {
  const artifact = artifacts.get(name);
  if (!artifact) throw new Error(`Missing packed package: ${name}`);
  return artifact;
}

async function smokeCli(
  directory: string,
  env: Record<string, string | undefined>,
  version: string,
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

  await Bun.write(
    `${directory}/server.ts`,
    `
import { startServer } from "@nones/agentflow/server";
const handle = await startServer({
  config: {
    defaultProfile: "smoke",
    profiles: { smoke: { adapter: "opencode", endpoint: "http://127.0.0.1:9" } },
  },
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
