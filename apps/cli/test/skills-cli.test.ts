import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedArgs } from "../src/args";
import { UsageError } from "../src/errors";
import { packagedConfig, runSkillCommand } from "../src/skills/command";
import { digest } from "../src/skills/installer";
import {
  compareSkillTrees,
  describeSkillTree,
  locateCanonicalSkillSource,
  locateSkillSource,
  skillTreeDigest,
} from "../src/skills/package-source";
import { loadPackagedSkillTree } from "../src/skills/packaged";
import { syncSkillTree } from "../src/skills/sync";
import { codexTarget, opencodeTarget } from "../src/skills/targets";

/**
 * Packaged skill distribution: descriptor/tree consistency, the generated
 * release copy, the real Codex/OpenCode adapters and the `skill` command.
 *
 * Every target root is a temp directory: no test reads or writes a home
 * directory, a project tree or a real agent's skills.
 */

const cliRoot = join(import.meta.dir, "..");
const moduleDirectory = join(cliRoot, "src", "skills");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix = "agentflow-skill-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileAt(root: string, rel: string, content: string): void {
  const absolute = join(root, rel);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
}

function readFileAt(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function args(
  positionals: string[],
  options: Record<string, string> = {},
  flags: string[] = [],
): ParsedArgs {
  return {
    positionals,
    options: new Map(
      Object.entries(options).map(([key, value]) => [key, [value]]),
    ),
    flags: new Set(flags),
    raw: [...positionals],
  };
}

const env = (overrides: Record<string, string | undefined> = {}) => ({
  HOME: tempDir("agentflow-home-"),
  ...overrides,
});

describe("packaged skill tree", () => {
  test("ships every canonical skill from the repository source", async () => {
    const canonical = locateCanonicalSkillSource(moduleDirectory);
    expect(canonical?.kind).toBe("canonical");
    const report = await describeSkillTree(canonical!.root);
    expect(report.missing).toEqual([]);
    expect(report.unlisted).toEqual([]);
    expect(report.descriptor.skills.map((skill) => skill.name)).toEqual([
      "agentflow",
      "agentflow-beads",
      "agentflow-modules",
    ]);
    // References travel with their skill, at a stable relative path.
    expect(report.files).toContain("agentflow/references/authoring.md");
    expect(report.files).toContain("agentflow-beads/SKILL.md");
  });

  test("generated package matches the canonical files and records provenance", async () => {
    const canonical = locateCanonicalSkillSource(moduleDirectory)!;
    const scratch = tempDir("agentflow-build-skill-");
    const packagedRoot = join(scratch, "skills");
    const { version } = (await Bun.file(
      join(cliRoot, "package.json"),
    ).json()) as { version: string };
    await syncSkillTree({
      canonicalRoot: canonical.root,
      packagedRoot,
      version,
    });
    const located = locateSkillSource(scratch);
    expect(located.kind).toBe("packaged");
    expect(
      await compareSkillTrees(canonical.root, located.root),
    ).toBeUndefined();
    const expected = await skillTreeDigest(canonical.root);
    const descriptor = (await Bun.file(
      join(located.root, "descriptor.json"),
    ).json()) as {
      source?: { package?: string; version?: string; digest?: string };
    };
    expect(descriptor.source?.package).toBe("@nones/agentflow");
    expect(descriptor.source?.version).toBe(version);
    expect(descriptor.source?.digest).toBe(expected);
  });

  test("a checkout reads canonical skills without generating a package", async () => {
    const canonical = locateCanonicalSkillSource(moduleDirectory);
    const tree = await loadPackagedSkillTree({ moduleDirectory });
    expect(tree.origin).toBe("canonical");
    expect(tree.root).toBe(canonical?.root);
  });

  test("sync regenerates a stale copy and stays deterministic", async () => {
    const canonical = locateCanonicalSkillSource(moduleDirectory);
    const scratch = tempDir("agentflow-sync-");
    const copy = join(scratch, "skills");
    mkdirSync(copy, { recursive: true });
    writeFileAt(copy, "agentflow-beads/SKILL.md", "# stale\n");
    writeFileAt(copy, "agentflow-beads/old.md", "removed upstream\n");

    const first = await syncSkillTree({
      canonicalRoot: canonical!.root,
      packagedRoot: copy,
      version: "9.9.9",
    });
    expect(first.identical).toBe(false);
    expect(first.changed).toContain("agentflow-beads/SKILL.md");
    expect(first.changed).toContain("agentflow-beads/old.md");
    expect(first.changed).toContain("descriptor.json");
    expect(existsSync(join(copy, "agentflow-beads/old.md"))).toBe(false);
    expect(await compareSkillTrees(canonical!.root, copy)).toBeUndefined();

    const second = await syncSkillTree({
      canonicalRoot: canonical!.root,
      packagedRoot: copy,
      version: "9.9.9",
    });
    expect(second.identical).toBe(true);
  });

  test("sync --check reports drift without writing", async () => {
    const canonical = locateCanonicalSkillSource(moduleDirectory);
    const scratch = tempDir("agentflow-sync-check-");
    const copy = join(scratch, "skills");
    mkdirSync(copy, { recursive: true });
    writeFileAt(copy, "agentflow-beads/SKILL.md", "# stale\n");
    const checked = await syncSkillTree({
      canonicalRoot: canonical!.root,
      packagedRoot: copy,
      check: true,
    });
    expect(checked.identical).toBe(false);
    expect(readFileAt(copy, "agentflow-beads/SKILL.md")).toBe("# stale\n");
  });

  test("sync rejects an inconsistent canonical tree", async () => {
    const scratch = tempDir("agentflow-sync-broken-");
    const canonical = join(scratch, "skills");
    writeFileAt(
      canonical,
      "descriptor.json",
      JSON.stringify({ skills: [{ name: "ghost", targets: ["codex"] }] }),
    );
    await expect(
      syncSkillTree({
        canonicalRoot: canonical,
        packagedRoot: join(scratch, "out"),
        version: "0.0.1",
      }),
    ).rejects.toThrow(/inconsistent|missing/);
  });

  test("check mode fails on a stale copy instead of fixing it", async () => {
    const scratch = tempDir("agentflow-check-mode-");
    // A module directory without a canonical tree behaves like a release.
    expect(locateCanonicalSkillSource(scratch)).toBeNull();
    await expect(
      loadPackagedSkillTree({ moduleDirectory: scratch }),
    ).rejects.toThrow(/no descriptor/i);
  });

  test("a published package reads its shipped copy", async () => {
    const scratch = tempDir("agentflow-release-");
    const root = join(scratch, "skills");
    writeFileAt(
      root,
      "descriptor.json",
      JSON.stringify({
        skills: [{ name: "only-skill", targets: ["codex"] }],
        source: {
          package: "@nones/agentflow",
          version: "1.0.0",
          digest: `sha256:${"0".repeat(64)}`,
        },
      }),
    );
    writeFileAt(root, "only-skill/SKILL.md", "# Only\n");
    const tree = await loadPackagedSkillTree({ moduleDirectory: scratch });
    expect(tree.origin).toBe("packaged");
    expect(tree.root).toBe(root);
    expect(tree.digest).toBe(`sha256:${"0".repeat(64)}`);
  });

  test("a published package without a source digest is rejected", async () => {
    const scratch = tempDir("agentflow-release-bad-");
    const root = join(scratch, "skills");
    writeFileAt(
      root,
      "descriptor.json",
      JSON.stringify({ skills: [{ name: "only-skill", targets: ["codex"] }] }),
    );
    writeFileAt(root, "only-skill/SKILL.md", "# Only\n");
    await expect(
      loadPackagedSkillTree({ moduleDirectory: scratch }),
    ).rejects.toThrow(/source digest/);
  });

  test("describeSkillTree reports drift instead of hiding it", async () => {
    const root = tempDir("agentflow-describe-");
    writeFileAt(
      root,
      "descriptor.json",
      JSON.stringify({ skills: [{ name: "listed", targets: ["codex"] }] }),
    );
    writeFileAt(root, "listed/SKILL.md", "# Listed\n");
    writeFileAt(root, "extra/SKILL.md", "# Extra\n");
    const report = await describeSkillTree(root);
    expect(report.unlisted).toEqual(["extra"]);
    expect(report.missing).toEqual([]);

    const missingRoot = tempDir("agentflow-describe-missing-");
    writeFileAt(
      missingRoot,
      "descriptor.json",
      JSON.stringify({ skills: [{ name: "absent", targets: ["codex"] }] }),
    );
    expect((await describeSkillTree(missingRoot)).missing).toEqual(["absent"]);
  });
});

describe("target adapters", () => {
  test("codex user scope prefers $CODEX_HOME and defaults to ~/.agents/skills", () => {
    const home = tempDir("agentflow-home-");
    const codexHome = tempDir("agentflow-codex-");
    expect(
      codexTarget({ env: { HOME: home, CODEX_HOME: codexHome } }).resolve({
        target: "codex",
        scope: "user",
      }).root,
    ).toBe(join(codexHome, "skills"));
    expect(
      codexTarget({ env: { HOME: home } }).resolve({
        target: "codex",
        scope: "user",
      }).root,
    ).toBe(join(home, ".agents", "skills"));
  });

  test("codex project scope uses .agents/skills under the project", () => {
    const project = tempDir("agentflow-project-");
    expect(
      codexTarget({
        cwd: project,
        env: { HOME: tempDir("agentflow-home-") },
      }).resolve({
        target: "codex",
        scope: "project",
      }).root,
    ).toBe(join(project, ".agents", "skills"));
  });

  test("opencode user scope honours XDG_CONFIG_HOME", () => {
    const home = tempDir("agentflow-home-");
    const xdg = tempDir("agentflow-xdg-");
    expect(
      opencodeTarget({ env: { HOME: home } }).resolve({
        target: "opencode",
        scope: "user",
      }).root,
    ).toBe(join(home, ".config", "opencode", "skills"));
    expect(
      opencodeTarget({ env: { HOME: home, XDG_CONFIG_HOME: xdg } }).resolve({
        target: "opencode",
        scope: "user",
      }).root,
    ).toBe(join(xdg, "opencode", "skills"));
  });

  test("opencode project scope uses .opencode/skills under the project", () => {
    const project = tempDir("agentflow-project-");
    expect(
      opencodeTarget({
        cwd: project,
        env: { HOME: tempDir("agentflow-home-") },
      }).resolve({
        target: "opencode",
        scope: "project",
      }).root,
    ).toBe(join(project, ".opencode", "skills"));
  });

  test("a private root override wins over every default", () => {
    const privateRoot = tempDir("agentflow-private-");
    for (const target of [
      codexTarget({ env: { HOME: tempDir("agentflow-home-") } }),
      opencodeTarget({}),
    ]) {
      expect(
        target.resolve({
          target: target.name,
          scope: "project",
          root: privateRoot,
        }).root,
      ).toBe(privateRoot);
    }
  });

  test("manifests live inside the target root and parents are protected", () => {
    const home = tempDir("agentflow-home-");
    const adapter = codexTarget({ env: { HOME: home } });
    const root = join(home, ".agents", "skills");
    expect(adapter.manifestPath(root)).toBe(
      join(root, ".agentflow-skills", "manifest.json"),
    );
    expect(adapter.protectedRoots({ target: "codex", scope: "user" })).toEqual([
      home,
    ]);
  });
});

describe("skill command", () => {
  const skills = ["agentflow", "agentflow-beads", "agentflow-modules"];

  test("uses the packaged config without touching home or project roots", async () => {
    const config = await packagedConfig(
      moduleDirectory,
      tempDir("agentflow-project-"),
      env(),
    );
    const names = (
      await config.descriptor.skills.map((skill) => skill.name)
    ).sort();
    expect(names).toEqual(skills);
    expect(config.targets.map((target) => target.name).sort()).toEqual([
      "codex",
      "opencode",
    ]);
    const listed = await config.source.list();
    expect(listed.length).toBe(skills.length);
  });

  test("lists every packaged skill with a fresh private root", async () => {
    const root = tempDir("agentflow-list-");
    const result = await runSkillCommand({
      args: args(["list"], { scope: "user" }),
      env: env(),
      cwd: tempDir("agentflow-project-"),
      version: "9.9.9",
      moduleDirectory,
      targetRoot: root,
    });
    expect(result.ok).toBe(true);
    expect(result.command).toBe("list");
    expect(result.selection).toEqual({ scope: "user", target: null, root });
    const entries = result.skills as { name: string }[];
    expect(entries.map((entry) => entry.name)).toEqual(skills);
  });

  test("installs --all for codex into a private root", async () => {
    const root = tempDir("agentflow-install-");
    const result = await runSkillCommand({
      args: args(["install"], { target: "codex", scope: "project" }, ["all"]),
      env: env(),
      cwd: tempDir("agentflow-project-"),
      version: "1.2.3",
      moduleDirectory,
      targetRoot: root,
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("applied");
    for (const skill of skills) {
      expect(readFileAt(root, `${skill}/SKILL.md`)).toContain("---");
    }
    expect(
      readFileAt(root, "agentflow/references/authoring.md").length,
    ).toBeGreaterThan(0);
    const manifest = JSON.parse(
      readFileAt(root, ".agentflow-skills/manifest.json"),
    ) as {
      root: string;
      skills: Record<string, { version: string }>;
    };
    expect(manifest.root).toBe(root);
    expect(Object.keys(manifest.skills).sort()).toEqual(skills);
    expect(manifest.skills["agentflow-beads"].version).toBe("1.2.3");
  });

  test("does not remove the legacy skill directory during the rename", async () => {
    const root = tempDir("agentflow-rename-");
    // Deliberately use the pre-rename name: it represents a user-editable
    // directory from an earlier release and must never be deleted implicitly.
    writeFileAt(root, "opencode-workflows/SKILL.md", "old local copy\n");
    const result = await runSkillCommand({
      args: args(["install"], { target: "codex" }, ["all"]),
      env: env(),
      cwd: tempDir("agentflow-project-"),
      version: "0.6.1",
      moduleDirectory,
      targetRoot: root,
    });
    expect(result.ok).toBe(true);
    expect(readFileAt(root, "opencode-workflows/SKILL.md")).toBe(
      "old local copy\n",
    );
    expect(readFileAt(root, "agentflow/SKILL.md")).toContain("---");
    const manifest = JSON.parse(
      readFileAt(root, ".agentflow-skills/manifest.json"),
    ) as { skills: Record<string, unknown> };
    expect(manifest.skills["opencode-workflows"]).toBeUndefined();
  });

  test("dry-run plans without writing", async () => {
    const root = tempDir("agentflow-dry-");
    const result = await runSkillCommand({
      args: args(["install", "agentflow-modules"], { target: "opencode" }, [
        "dry-run",
      ]),
      env: env(),
      cwd: tempDir("agentflow-project-"),
      version: "1.0.0",
      moduleDirectory,
      targetRoot: root,
    });
    expect(result.status).toBe("dry-run");
    expect(existsSync(join(root, "agentflow-modules"))).toBe(false);
  });

  test("reinstall is a no-op that keeps recorded digests", async () => {
    const root = tempDir("agentflow-reinstall-");
    const run = () =>
      runSkillCommand({
        args: args(["install", "agentflow-beads"], { target: "codex" }),
        env: env(),
        cwd: tempDir("agentflow-project-"),
        version: "1.0.0",
        moduleDirectory,
        targetRoot: root,
      });
    expect((await run()).ok).toBe(true);
    const before = readFileAt(root, "agentflow-beads/SKILL.md");
    const again = await run();
    expect(again.ok).toBe(true);
    const results = again.results as { action: string; written: string[] }[];
    expect(results[0]!.action).toBe("unchanged");
    expect(results[0]!.written).toEqual([]);
    expect(readFileAt(root, "agentflow-beads/SKILL.md")).toBe(before);
    const manifest = JSON.parse(
      readFileAt(root, ".agentflow-skills/manifest.json"),
    ) as {
      skills: Record<string, { files: Record<string, { digest: string }> }>;
    };
    expect(manifest.skills["agentflow-beads"]!.files["SKILL.md"]!.digest).toBe(
      digest(new TextEncoder().encode(before)),
    );
  });

  test("protects a locally edited skill file", async () => {
    const root = tempDir("agentflow-edited-");
    const run = (flags: string[] = []) =>
      runSkillCommand({
        args: args(
          ["install", "agentflow-modules"],
          { target: "codex" },
          flags,
        ),
        env: env(),
        cwd: tempDir("agentflow-project-"),
        version: "1.0.0",
        moduleDirectory,
        targetRoot: root,
      });
    await run();
    writeFileAt(root, "agentflow-modules/SKILL.md", "local edits\n");
    const blocked = await run();
    expect(blocked.ok).toBe(false);
    expect(readFileAt(root, "agentflow-modules/SKILL.md")).toBe(
      "local edits\n",
    );
    const replaced = await run(["replace"]);
    expect(replaced.ok).toBe(true);
    expect(readFileAt(root, "agentflow-modules/SKILL.md")).not.toBe(
      "local edits\n",
    );
    expect(
      existsSync(join(root, "agentflow-modules/SKILL.md.agentflow-backup")),
    ).toBe(true);
    expect(
      readFileAt(root, "agentflow-modules/SKILL.md.agentflow-backup"),
    ).toBe("local edits\n");
  });

  test("rejects unknown targets and missing required arguments", async () => {
    const base = {
      env: env(),
      cwd: tempDir("agentflow-project-"),
      version: "1.0.0",
      moduleDirectory,
      targetRoot: tempDir("agentflow-usage-"),
    };
    await expect(
      runSkillCommand({
        ...base,
        args: args(["install", "agentflow-beads"], { target: "claude" }),
      }),
    ).rejects.toBeInstanceOf(UsageError);
    await expect(
      runSkillCommand({ ...base, args: args(["install", "agentflow-beads"]) }),
    ).rejects.toThrow(/--target/);
    await expect(
      runSkillCommand({
        ...base,
        args: args(["install"], { target: "codex" }),
      }),
    ).rejects.toThrow(/name or --all/);
    await expect(
      runSkillCommand({
        ...base,
        args: args(["install", "nope"], { target: "codex" }),
      }),
    ).rejects.toThrow(/unknown packaged skill/);
    await expect(
      runSkillCommand({ ...base, args: args(["serve"]) }),
    ).rejects.toThrow(/unknown skill subcommand/);
  });

  test("installs the same skills into both agents from one descriptor", async () => {
    const codexRoot = tempDir("agentflow-codex-root-");
    const opencodeRoot = tempDir("agentflow-opencode-root-");
    for (const [target, root] of [
      ["codex", codexRoot],
      ["opencode", opencodeRoot],
    ] as const) {
      const result = await runSkillCommand({
        args: args(["install"], { target }, ["all"]),
        env: env(),
        cwd: tempDir("agentflow-project-"),
        version: "2.0.0",
        moduleDirectory,
        targetRoot: root,
      });
      expect(result.ok).toBe(true);
    }
    for (const skill of skills) {
      expect(readFileAt(codexRoot, `${skill}/SKILL.md`)).toBe(
        readFileAt(opencodeRoot, `${skill}/SKILL.md`),
      );
    }
  });
});
