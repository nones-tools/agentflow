import { expect, test } from "bun:test";
import {
  githubReleaseFlags,
  previousReleaseTag,
  releaseAssetName,
  releaseTag,
} from "./release-github";

test("derives one suite tag and distinct per-workspace asset names", () => {
  expect(releaseTag("0.6.0")).toBe("agentflow-v0.6.0");
  expect(releaseTag("0.6.0+build.5")).toBe("agentflow-v0.6.0");
  expect(releaseTag("0.6.0-next.1")).toBe("agentflow-v0.6.0-next.1");

  expect(releaseAssetName("@nones/agentflow-core", "0.6.0")).toBe(
    "nones-agentflow-core-0.6.0.tgz",
  );
  expect(releaseAssetName("@nones/agentflow", "0.6.0+build.5")).toBe(
    "nones-agentflow-0.6.0.tgz",
  );
});

test("marks prerelease suites and reserves GitHub Latest for stable suites", () => {
  expect(githubReleaseFlags("0.6.0")).toEqual(["--latest=true"]);
  expect(githubReleaseFlags("0.6.0+build.5")).toEqual(["--latest=true"]);
  expect(githubReleaseFlags("0.6.0-next.0")).toEqual(["--prerelease"]);
});

test("finds the previous suite tag and ignores per-package tags", () => {
  const tags = [
    "agentflow-v0.1.0",
    "agentflow-v0.5.0",
    "agentflow-v0.5.0+build.2",
    "agentflow-core-v0.1.0",
    "agentflow-beads-v9.0.0",
    "agentflow-vnot-a-version",
    "v0.6.0",
  ];

  expect(previousReleaseTag(tags, "agentflow-v0.6.0")).toBe("agentflow-v0.5.0");
  expect(previousReleaseTag(tags, "agentflow-v0.5.0")).toBe("agentflow-v0.1.0");
  expect(previousReleaseTag(tags, "agentflow-v0.1.0")).toBeUndefined();
  expect(() => previousReleaseTag(tags, "agentflow-core-v0.1.0")).toThrow(
    "outside the suite",
  );
});
