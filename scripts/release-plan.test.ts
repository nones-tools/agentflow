import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { packageNames } from "./packages";
import {
  canonicalRef,
  canonicalRepository,
  decidePushRelease,
  dispatchReleasePlan,
  lockstepManifests,
  lockstepVersion,
  validatePushEvent,
} from "./release-plan";

const script = Bun.fileURLToPath(new URL("./release-plan.ts", import.meta.url));
let commitSequence = 0;

function manifests(version: string) {
  return lockstepManifests.map((path) => ({ path, version }));
}

test("the plan covers the root and every published workspace manifest", () => {
  expect(lockstepManifests[0]).toBe("package.json");
  expect(lockstepManifests).toHaveLength(packageNames.length + 1);
  expect(new Set(lockstepManifests).size).toBe(lockstepManifests.length);
  for (const path of lockstepManifests)
    expect(path === "package.json" || path.endsWith("/package.json")).toBe(
      true,
    );
});

test("releases only when the lockstep version strictly increases", () => {
  expect(decidePushRelease("0.6.0", "0.7.0")).toEqual({
    release: true,
    version: "0.7.0",
    npm: "publish",
    githubRelease: true,
  });
  expect(decidePushRelease("0.6.0", "0.6.0")).toEqual({
    release: false,
    version: "0.6.0",
    npm: "none",
    githubRelease: false,
  });
  expect(decidePushRelease("0.6.0-next.1", "0.6.0-next.1")).toEqual({
    release: false,
    version: "0.6.0-next.1",
    npm: "none",
    githubRelease: false,
  });
  expect(decidePushRelease("0.6.0-next.1", "0.6.0-next.2").release).toBe(true);
  expect(() => decidePushRelease("0.7.0", "0.6.0")).toThrow(
    "Lockstep version decreased from 0.7.0 to 0.6.0",
  );
});

test("requires one version across the root and every workspace", () => {
  expect(lockstepVersion(manifests("0.7.0"), "head")).toBe("0.7.0");

  const skew = manifests("0.7.0");
  skew[0] = { path: "package.json", version: "0.8.0" };
  expect(() => lockstepVersion(skew, "head")).toThrow(
    "Lockstep version skew at head",
  );

  const missing = manifests("0.7.0").slice(1);
  expect(() => lockstepVersion(missing, "head")).toThrow(
    `Expected ${lockstepManifests.length} lockstep manifests`,
  );

  const invalid = manifests("0.7.0");
  invalid[3] = { path: invalid[3]!.path, version: "latest" };
  expect(() => lockstepVersion(invalid, "head")).toThrow(
    "Invalid semantic version",
  );
});

test("validates the push event before trusting its commits", () => {
  const event = {
    repository: canonicalRepository,
    ref: canonicalRef,
    before: "a".repeat(40),
    after: "b".repeat(40),
    sha: "b".repeat(40),
  };
  expect(() => validatePushEvent(event)).not.toThrow();

  expect(() =>
    validatePushEvent({ ...event, repository: "someone/fork" }),
  ).toThrow("Automatic releases require nones-tools/agentflow");
  expect(() =>
    validatePushEvent({ ...event, ref: "refs/heads/task/x" }),
  ).toThrow(canonicalRef);
  expect(() => validatePushEvent({ ...event, before: "" })).toThrow(
    "no valid previous commit",
  );
  expect(() => validatePushEvent({ ...event, before: "0".repeat(40) })).toThrow(
    "no previous commit",
  );
  expect(() => validatePushEvent({ ...event, after: "not-a-sha" })).toThrow(
    "invalid head commit",
  );
  expect(() => validatePushEvent({ ...event, sha: "c".repeat(40) })).toThrow(
    "does not match the checked-out commit",
  );
});

test("manual dispatch keeps dry-runs and validates release inputs", () => {
  const base = {
    npm: "none",
    githubRelease: "false",
    requestedVersion: "",
    currentVersion: "0.7.0",
    canonical: true,
  };

  expect(dispatchReleasePlan(base)).toEqual({
    release: true,
    version: "0.7.0",
    npm: "none",
    githubRelease: false,
  });
  expect(
    dispatchReleasePlan({ ...base, npm: "publish", githubRelease: "true" }),
  ).toEqual({
    release: true,
    version: "0.7.0",
    npm: "publish",
    githubRelease: true,
  });
  expect(
    dispatchReleasePlan({ ...base, requestedVersion: "0.7.0" }).version,
  ).toBe("0.7.0");
  expect(() =>
    dispatchReleasePlan({ ...base, requestedVersion: "0.6.0" }),
  ).toThrow("does not match the checked-out lockstep version");
  expect(() => dispatchReleasePlan({ ...base, npm: "release" })).toThrow(
    "Unsupported npm action",
  );
  expect(() => dispatchReleasePlan({ ...base, githubRelease: "yes" })).toThrow(
    "must be true or false",
  );
  expect(() =>
    dispatchReleasePlan({ ...base, npm: "publish", canonical: false }),
  ).toThrow("A real release requires");
  expect(dispatchReleasePlan({ ...base, canonical: false }).release).toBe(true);
});

test("a push release reads the previous and checked-out commits", async () => {
  const directory = await mkdtemp("/tmp/agentflow-release-plan-");
  try {
    await run(directory, ["git", "init", "--quiet"], true);
    await writeManifests(directory, "0.6.0", "apps/web-ui/package.json");
    const before = await commitAll(directory, "0.6.0");
    await writeManifests(directory, "0.7.0");
    const bumped = await commitAll(directory, "0.7.0");

    const increased = await plan(directory, before, bumped);
    expect(increased.release).toBe("true");
    expect(increased.version).toBe("0.7.0");
    expect(increased.npm).toBe("publish");
    expect(increased.github_release).toBe("true");

    await run(directory, ["git", "rm", "strategy/shell/package.json"], true);
    const withoutShell = await commitAll(directory, "before adding shell");
    await writeManifests(directory, "0.7.0");
    const withShell = await commitAll(directory, "add shell workspace");
    const workspaceOnly = await plan(directory, withoutShell, withShell);
    expect(workspaceOnly.release).toBe("false");

    const docs = await commitAll(directory, "0.7.0");
    const unchanged = await plan(directory, bumped, docs);
    expect(unchanged.release).toBe("false");
    expect(unchanged.npm).toBe("none");

    await writeManifests(directory, "0.6.0");
    const lowered = await commitAll(directory, "0.6.0");
    const decrease = await plan(directory, docs, lowered, false);
    expect(decrease.code).not.toBe(0);
    expect(decrease.stderr).toContain("Lockstep version decreased");

    await writeManifests(directory, "0.7.0");
    await Bun.write(
      join(directory, "apps/core/package.json"),
      JSON.stringify({ name: "@nones/agentflow-core", version: "0.8.0" }),
    );
    const skewed = await commitAll(directory, "0.8.0");
    const skew = await plan(directory, lowered, skewed, false);
    expect(skew.code).not.toBe(0);
    expect(skew.stderr).toContain("Lockstep version skew");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

async function writeManifests(
  directory: string,
  version: string,
  omit?: string,
) {
  for (const path of lockstepManifests) {
    if (path === omit) continue;
    const file = join(directory, path);
    await mkdir(dirname(file), { recursive: true });
    await Bun.write(
      file,
      `${JSON.stringify({ name: path, version }, null, 2)}\n`,
    );
  }
}

async function commitAll(directory: string, message: string) {
  commitSequence += 1;
  await Bun.write(
    join(directory, "README.md"),
    `${message} commit ${commitSequence}\n`,
  );
  await run(directory, ["git", "add", "-A"], true);
  await run(
    directory,
    [
      "git",
      "-c",
      "user.name=AgentFlow Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "-m",
      message,
    ],
    true,
  );
  return (
    await run(directory, ["git", "rev-parse", "HEAD"], true)
  ).stdout.trim();
}

async function plan(
  directory: string,
  before: string,
  after: string,
  success = true,
) {
  const result = await run(directory, ["bun", script], success, {
    EVENT_NAME: "push",
    REPOSITORY: canonicalRepository,
    REF: canonicalRef,
    PUSH_BEFORE: before,
    PUSH_AFTER: after,
    SHA: after,
  });
  const output = Object.fromEntries(
    result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=", 2)),
  );
  return { ...output, code: result.code, stderr: result.stderr };
}

async function run(
  directory: string,
  command: string[],
  success: boolean,
  extraEnv: Record<string, string> = {},
) {
  const child = Bun.spawn(command, {
    cwd: directory,
    env: { ...Bun.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (success && code !== 0)
    throw new Error(`${command.join(" ")} exited ${code}\n${stderr}${stdout}`);
  return { code, stdout, stderr };
}
