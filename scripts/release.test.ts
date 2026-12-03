import { expect, test } from "bun:test";
import {
  bun,
  packageNames,
  publishedRange,
  readWorkspace,
  releaseOrder,
} from "./packages";
import { scratch } from "./packed-consumer";

const root = Bun.fileURLToPath(new URL("../", import.meta.url));
const commit = "a".repeat(40);

test("prepares, checksums and verifies one lockstep release for every workspace", async () => {
  const { manifest } = await readWorkspace("@nones/agentflow-core");
  const version = manifest.version;

  await scratch("agentflow-release-test", async (out) => {
    const args = ["--commit", commit, "--version", version, "--out", out];
    await bun(["scripts/release.ts", "prepare", ...args], root);

    const files = (await Array.fromAsync(new Bun.Glob("*").scan(out))).sort();
    const record = await Bun.file(`${out}/release.json`).json();
    const assets = record.packages.map(({ asset }: { asset: string }) => asset);
    expect(files).toEqual(["checksums.txt", "release.json", ...assets].sort());
    expect(record).toMatchObject({
      suite: "agentflow",
      version,
      commit,
      tag: `agentflow-v${version.split("+")[0]}`,
    });
    expect(record.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(record.packages).toHaveLength(packageNames.length);
    const names = record.packages.map(({ name }: { name: string }) => name);
    expect(names).toEqual(await releaseOrder());
    expect(names[0]).toBe("@nones/agentflow-core");
    expect(names.indexOf("@nones/agentflow")).toBeLessThan(
      names.indexOf("@nones/agentflow-ui"),
    );
    expect(new Set(assets).size).toBe(packageNames.length);
    expect(
      record.packages.every(
        ({ version: entry }: { version: string }) => entry === version,
      ),
    ).toBe(true);
    expect(
      record.packages.every(({ sha256 }: { sha256: string }) =>
        /^[0-9a-f]{64}$/u.test(sha256),
      ),
    ).toBe(true);

    const checksums = await Bun.file(`${out}/checksums.txt`).text();
    expect(checksums.trimEnd().split("\n")).toHaveLength(packageNames.length);
    for (const { asset, sha256 } of record.packages)
      expect(checksums).toContain(`${sha256}  ${asset}\n`);

    const verify = [
      "scripts/release.ts",
      "verify-artifact",
      "--commit",
      commit,
      "--out",
      out,
    ];
    const tag = version.split("+")[0].includes("-") ? "next" : "latest";
    expect(
      (await bun([...verify, "--sha256", record.sha256], root)).trim(),
    ).toBe(tag);
    await expect(
      bun([...verify, "--sha256", "0".repeat(64)], root),
    ).rejects.toThrow("does not match the prepared artifact");
    await expect(
      bun(["scripts/release.ts", "prepare", ...args], root),
    ).rejects.toThrow("output already exists");
  });
}, 180_000);

test("rejects a candidate whose lockstep version differs from the request", async () => {
  const { manifest } = await readWorkspace("@nones/agentflow-core");
  const wrong = manifest.version === "0.0.0" ? "0.0.1" : "0.0.0";
  await scratch("agentflow-release-guard", async (out) => {
    await expect(
      bun(
        [
          "scripts/release.ts",
          "prepare",
          "--commit",
          commit,
          "--version",
          wrong,
          "--out",
          out,
        ],
        root,
      ),
    ).rejects.toThrow(`does not match expected ${wrong}`);
  });
}, 20_000);

test("maps workspace pins to the ranges Bun publishes", () => {
  expect(publishedRange("workspace:*", "0.6.0")).toBe("0.6.0");
  expect(publishedRange("workspace:^", "0.6.0")).toBe("^0.6.0");
  expect(publishedRange("workspace:~", "0.6.0")).toBe("~0.6.0");
  expect(publishedRange("^1.2.3", "0.6.0")).toBe("^1.2.3");
});

test("rejects a package outside the release allowlist", async () => {
  await expect(
    bun(["scripts/release.ts", "dry-run", "--package", "agentflow"], root),
  ).rejects.toThrow("Unknown package: agentflow");
});
