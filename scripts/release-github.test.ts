import { expect, test } from "bun:test";
import {
  githubReleaseFlags,
  previousReleaseTag,
  releaseAssetName,
  releaseTag,
} from "./release-github";

test("derives independent per-package tags and asset names", () => {
  expect(releaseTag("@nones/agentflow-core", "0.1.0")).toBe(
    "agentflow-core-v0.1.0",
  );
  expect(releaseTag("@nones/agentflow", "0.1.0")).toBe("agentflow-v0.1.0");
  expect(releaseTag("@nones/agentflow-beads", "2.3.4-next.1")).toBe(
    "agentflow-beads-v2.3.4-next.1",
  );
  expect(releaseTag("@nones/agentflow-core", "0.1.0+build.5")).toBe(
    "agentflow-core-v0.1.0",
  );

  expect(releaseAssetName("@nones/agentflow-core", "0.1.0")).toBe(
    "nones-agentflow-core-0.1.0.tgz",
  );
  expect(releaseAssetName("@nones/agentflow", "0.1.0+build.5")).toBe(
    "nones-agentflow-0.1.0.tgz",
  );

  expect(() => releaseTag("agentflow-core", "0.1.0")).toThrow(
    "outside the @nones/ scope",
  );
});

test("marks prereleases and reserves GitHub Latest for the stable CLI", () => {
  expect(githubReleaseFlags("@nones/agentflow-core", "0.1.0")).toEqual([
    "--latest=false",
  ]);
  expect(githubReleaseFlags("@nones/agentflow-beads", "0.1.0+build.5")).toEqual(
    ["--latest=false"],
  );
  expect(githubReleaseFlags("@nones/agentflow", "0.1.0")).toEqual([
    "--latest=true",
  ]);
  expect(githubReleaseFlags("@nones/agentflow", "0.1.0-next.0")).toEqual([
    "--prerelease",
  ]);
  expect(githubReleaseFlags("@nones/agentflow-core", "0.1.0-next.0")).toEqual([
    "--prerelease",
  ]);
  expect(() => githubReleaseFlags("agentflow-core", "0.1.0")).toThrow(
    "outside the @nones/ scope",
  );
});

test("finds the previous tag only within the same package", () => {
  const tags = [
    "agentflow-core-v0.0.9",
    "agentflow-core-v0.0.10",
    "agentflow-core-v0.1.0",
    "agentflow-core-v0.2.0-next.0",
    "agentflow-v9.0.0",
    "agentflow-beads-v7.0.0",
    "agentflow-core-vnot-a-version",
    "v0.5.0",
  ];

  expect(
    previousReleaseTag(tags, "@nones/agentflow-core", "agentflow-core-v0.2.0"),
  ).toBe("agentflow-core-v0.2.0-next.0");
  expect(
    previousReleaseTag(tags, "@nones/agentflow-core", "agentflow-core-v0.1.0"),
  ).toBe("agentflow-core-v0.0.10");
  expect(
    previousReleaseTag(tags, "@nones/agentflow-core", "agentflow-core-v0.0.9"),
  ).toBeUndefined();
  expect(
    previousReleaseTag(tags, "@nones/agentflow", "agentflow-v9.0.0"),
  ).toBeUndefined();
  expect(() =>
    previousReleaseTag(tags, "@nones/agentflow", "agentflow-core-v0.1.0"),
  ).toThrow("outside package");
});
