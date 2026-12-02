import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureSession } from "../src/session-configuration";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

test("script context replaces config and preserves module instructions and permissions", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "agentflow-context-"));
  roots.push(cwd);
  await mkdir(join(cwd, "skills"));
  await Bun.write(join(cwd, "default.md"), "default-context");
  await Bun.write(join(cwd, "script.md"), "script-context");
  const agent = { id: "worker", prompt: "run", cwd };
  const profile = {
    id: "local",
    adapter: "test",
    settings: {
      contextFiles: ["default.md"],
      skillDirectories: ["skills"],
    },
  };
  const session = {
    instructions: "module-context",
    permissions: [
      { action: "read", resource: "file", effect: "allow" as const },
    ],
  };
  const configured = await configureSession(agent, profile, session);
  expect(configured?.instructions).toContain("default-context");
  expect(configured?.instructions).toContain(join(cwd, "skills"));
  const override = await configureSession(
    {
      ...agent,
      settings: { contextFiles: ["script.md"], skillDirectories: [] },
    },
    profile,
    session,
  );
  expect(override?.instructions).toContain("script-context");
  expect(override?.instructions).toContain("module-context");
  expect(override?.instructions).not.toContain("default-context");
  expect(override?.instructions).not.toContain("Additional skill directories");
  expect(override?.permissions).toEqual(session.permissions);
  await Bun.write(join(cwd, "large.md"), "x".repeat(65_537));
  await expect(
    configureSession(
      { ...agent, settings: { contextFiles: ["large.md"] } },
      profile,
    ),
  ).rejects.toThrow("64 KiB");
});
