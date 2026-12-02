import { expect, test } from "bun:test";
import { bun, readWorkspace } from "./packages";
import { scratch } from "./packed-consumer";

const root = Bun.fileURLToPath(new URL("../", import.meta.url));
const name = "@nones/agentflow-core";
const commit = "a".repeat(40);

test("prepares one workspace tarball and validates its recorded digest and identity", async () => {
  await scratch("agentflow-release-test", async (out) => {
    const args = ["--package", name, "--commit", commit, "--out", out];
    await bun(["scripts/release.ts", "prepare", ...args], root);
    expect((await Array.fromAsync(new Bun.Glob("*").scan(out))).sort()).toEqual(
      ["package.tgz", "release.json"],
    );

    const manifest = (await readWorkspace(name)).manifest;
    const record = await Bun.file(`${out}/release.json`).json();
    expect(record).toMatchObject({
      name,
      version: manifest.version,
      commit,
      tag: `agentflow-core-v${manifest.version.split("+")[0]}`,
      asset: `nones-agentflow-core-${manifest.version.split("+")[0]}.tgz`,
    });
    const verify = ["scripts/release.ts", "verify-artifact", ...args];
    const tag = manifest.version.split("+")[0].includes("-")
      ? "next"
      : "latest";
    expect(
      (await bun([...verify, "--sha256", record.sha256], root)).trim(),
    ).toBe(tag);
    await expect(
      bun([...verify, "--sha256", "0".repeat(64)], root),
    ).rejects.toThrow("identity or SHA-256");
    await expect(
      bun(
        [
          "scripts/release.ts",
          "github-release",
          ...args,
          "--sha256",
          "0".repeat(64),
        ],
        root,
      ),
    ).rejects.toThrow("identity or SHA-256");
  });
}, 10_000);

test("rejects a package outside the release allowlist", async () => {
  await expect(
    bun(["scripts/release.ts", "dry-run", "--package", "agentflow"], root),
  ).rejects.toThrow("Unknown package: agentflow");
});
