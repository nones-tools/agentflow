import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../src/errors";
import {
  createFileSkillSource,
  createSkillInstaller,
  digest,
  isWithin,
  normalizeEntryPath,
  readManifest,
  readSkillsDescriptor,
  type SkillDescriptor,
  type SkillSourceAdapter,
  type SkillSourceEntry,
  type SkillTargetAdapter,
  type SkillsDescriptor,
} from "../src/skills/installer";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix = "agentflow-skills-test-"): string {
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

const descriptor: SkillsDescriptor = {
  skills: [
    { name: "alpha-skill", targets: ["codex", "opencode"] },
    { name: "beta-skill", targets: ["codex"] },
  ],
};

function defaultFixtures(): Record<string, Record<string, string>> {
  return {
    "alpha-skill": {
      "SKILL.md": "# Alpha\n\nSee [ref](references/usage.md).\n",
      "references/usage.md": "keep links relative\n\ntrailing newline above\n",
    },
    "beta-skill": {
      "SKILL.md": "# Beta\n",
    },
  };
}

/** In-memory source with realistic content: SKILL.md plus references. */
function memorySource(
  files: Record<string, Record<string, string>> = defaultFixtures(),
): SkillSourceAdapter & { files: Record<string, Record<string, string>> } {
  const skills = descriptor.skills;
  return {
    files,
    async list(): Promise<readonly SkillDescriptor[]> {
      return skills;
    },
    async entries(name): Promise<readonly SkillSourceEntry[]> {
      const tree = files[name];
      if (!tree) throw new CliError(`missing ${name}`);
      const out: SkillSourceEntry[] = [];
      const dirs = new Set<string>();
      for (const rel of Object.keys(tree)) {
        const parts = rel.split("/");
        for (let index = 1; index < parts.length; index += 1) {
          dirs.add(parts.slice(0, index).join("/"));
        }
        out.push({ kind: "file", path: rel });
      }
      for (const dir of dirs) out.push({ kind: "directory", path: dir });
      return out;
    },
    async read(name, entry): Promise<Uint8Array> {
      const value = files[name]?.[entry];
      if (value === undefined) throw new CliError(`missing ${name}/${entry}`);
      return new TextEncoder().encode(value);
    },
  };
}

/** File-bytes source that reads from a real fixture directory. */
function dirSource(root: string): SkillSourceAdapter {
  return createFileSkillSource({ root, descriptor });
}

function target(
  name: string,
  base: string,
): SkillTargetAdapter & { calls: number } {
  const adapter = {
    name,
    calls: 0,
    resolve(context: { scope: "user" | "project"; root?: string }) {
      adapter.calls += 1;
      if (context.root !== undefined) {
        return { root: join(context.root, name) };
      }
      return { root: join(base, context.scope, name) };
    },
    manifestPath(root: string) {
      return join(root, ".agentflow", "manifest.json");
    },
    protectedRoots() {
      return [base];
    },
  };
  return adapter;
}

function setup(source = memorySource()) {
  const base = tempDir();
  const root = tempDir();
  const codex = target("codex", base);
  const opencode = target("opencode", base);
  const installer = createSkillInstaller({
    descriptor,
    source,
    targets: [codex, opencode],
  });
  return { base, root, codex, opencode, installer, source };
}

const V1 = { version: "0.1.0" } as const;
const V2 = { version: "0.2.0" } as const;

describe("skills descriptor", () => {
  test("validates names, duplicates and targets", () => {
    expect(() => readSkillsDescriptor({ skills: [] })).toThrow(CliError);
    expect(() =>
      readSkillsDescriptor({
        skills: [{ name: "../escape", targets: ["codex"] }],
      }),
    ).toThrow(CliError);
    expect(() =>
      readSkillsDescriptor({
        skills: [
          { name: "same", targets: ["codex"] },
          { name: "same", targets: ["codex"] },
        ],
      }),
    ).toThrow(CliError);
    expect(() =>
      readSkillsDescriptor({ skills: [{ name: "x", targets: [] }] }),
    ).toThrow(CliError);
    expect(
      readSkillsDescriptor({
        skills: [{ name: "x", targets: ["codex", "codex"] }],
        targets: ["codex"],
      }),
    ).toEqual({
      skills: [{ name: "x", targets: ["codex"] }],
      targets: ["codex"],
    });
  });

  test("rejects unsafe entry paths and computes digests", () => {
    for (const bad of [
      "",
      "/abs",
      "../up",
      "a/../../b",
      "a//b",
      "a/./b",
      "a\\b",
    ]) {
      expect(() => normalizeEntryPath(bad)).toThrow(CliError);
    }
    expect(normalizeEntryPath("references/usage.md")).toBe(
      "references/usage.md",
    );
    expect(digest(new TextEncoder().encode("hi"))).toBe(
      "sha256:8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4",
    );
    expect(isWithin("/a/b", "/a/b/c")).toBe(true);
    expect(isWithin("/a/b", "/a/bc")).toBe(false);
    expect(isWithin("/a/b", "/a")).toBe(false);
  });
});

describe("skill install", () => {
  test("installs packaged files including references", async () => {
    const { root, installer } = setup();
    const outcome = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(outcome.status).toBe("applied");
    if (outcome.status !== "applied") return;
    expect(outcome.results[0]).toMatchObject({
      ok: true,
      action: "installed",
      version: "0.1.0",
      installedVersion: null,
      conflicts: [],
    });
    expect(outcome.results[0].written.sort()).toEqual([
      "SKILL.md",
      "references/usage.md",
    ]);
    // Relative reference stays relative.
    expect(
      readFileAt(join(root, "codex", "alpha-skill"), "SKILL.md"),
    ).toContain("(references/usage.md)");
    expect(
      readFileAt(join(root, "codex", "alpha-skill"), "references/usage.md"),
    ).toContain("keep links relative");
  });

  test("skips an identical reinstall without rewriting files", async () => {
    const { root, installer } = setup();
    await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    const manifestPath = join(root, "codex", ".agentflow", "manifest.json");
    const before = await readManifest(manifestPath);
    const file = join(root, "codex", "alpha-skill", "SKILL.md");

    const again = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(again.status).toBe("applied");
    if (again.status !== "applied") return;
    expect(again.plans[0].state).toBe("unchanged");
    expect(again.results[0]).toMatchObject({
      action: "unchanged",
      written: [],
      unchanged: ["SKILL.md", "references/usage.md"],
      version: "0.1.0",
    });
    expect(
      (await readManifest(manifestPath)).skills["alpha-skill"]?.files,
    ).toEqual(before.skills["alpha-skill"]?.files);
    expect(readFileSync(file, "utf8")).toContain("# Alpha");
  });

  test("upgrade updates only managed files that still match their digest", async () => {
    const source = memorySource();
    const { root, installer } = setup(source);
    await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });

    // v2 changes only SKILL.md; the reference stays identical.
    source.files["alpha-skill"]!["SKILL.md"] = "# Alpha v2\n";
    const upgrade = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V2,
    });
    expect(upgrade.status).toBe("applied");
    if (upgrade.status !== "applied") return;
    expect(upgrade.plans[0].state).toBe("upgrade");
    expect(upgrade.results[0]).toMatchObject({
      ok: true,
      action: "upgraded",
      version: "0.2.0",
      installedVersion: "0.1.0",
      written: ["SKILL.md"],
      unchanged: ["references/usage.md"],
      backups: [],
    });
    expect(readFileAt(join(root, "codex", "alpha-skill"), "SKILL.md")).toBe(
      "# Alpha v2\n",
    );
  });

  test("protects an edited managed file and replaces it only on request", async () => {
    const source = memorySource();
    const { root, installer } = setup(source);
    await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });

    // The user edits a managed reference, then v2 upstream changes it too.
    writeFileAt(
      join(root, "codex", "alpha-skill"),
      "references/usage.md",
      "my notes\n",
    );
    source.files["alpha-skill"]!["references/usage.md"] = "usage v2\n";
    source.files["alpha-skill"]!["SKILL.md"] = "# Alpha v2\n";

    const blocked = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V2,
    });
    expect(blocked.status).toBe("planned");
    if (blocked.status !== "planned") return;
    expect(blocked.plans[0].state).toBe("conflict");
    expect(blocked.plans[0].conflicts).toEqual(["references/usage.md"]);
    // Nothing is written before the conflict is acknowledged.
    expect(readFileAt(join(root, "codex", "alpha-skill"), "SKILL.md")).toBe(
      "# Alpha\n\nSee [ref](references/usage.md).\n",
    );
    expect(
      readFileAt(join(root, "codex", "alpha-skill"), "references/usage.md"),
    ).toBe("my notes\n");

    const replaced = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      replaceConflicts: true,
      ...V2,
    });
    expect(replaced.status).toBe("applied");
    if (replaced.status !== "applied") return;
    expect(replaced.results[0]).toMatchObject({
      ok: true,
      action: "upgraded",
      version: "0.2.0",
      installedVersion: "0.1.0",
      conflicts: [],
    });
    expect(replaced.results[0].backups).toEqual([
      join(
        root,
        "codex",
        "alpha-skill",
        "references",
        "usage.md.agentflow-backup",
      ),
    ]);
    expect(
      readFileAt(
        join(root, "codex", "alpha-skill"),
        "references/usage.md.agentflow-backup",
      ),
    ).toBe("my notes\n");
    expect(
      readFileAt(join(root, "codex", "alpha-skill"), "references/usage.md"),
    ).toBe("usage v2\n");
    expect(readFileAt(join(root, "codex", "alpha-skill"), "SKILL.md")).toBe(
      "# Alpha v2\n",
    );
  });

  test("protects locally edited unmanaged files and reports them", async () => {
    const { root, installer } = setup();
    mkdirSync(join(root, "codex", "alpha-skill"), { recursive: true });
    writeFileAt(
      join(root, "codex", "alpha-skill"),
      "SKILL.md",
      "# Local edit\n",
    );
    const outcome = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(outcome.status).toBe("planned");
    if (outcome.status !== "planned") return;
    expect(outcome.plans[0].state).toBe("conflict");
    expect(outcome.plans[0].conflicts).toEqual(["SKILL.md"]);
    expect(readFileAt(join(root, "codex", "alpha-skill"), "SKILL.md")).toBe(
      "# Local edit\n",
    );
    expect(existsSync(join(root, "codex", "alpha-skill", "references"))).toBe(
      false,
    );
  });

  test("dry-run reports the plan without touching the target", async () => {
    const { root, installer } = setup();
    const outcome = await installer.install({
      all: true,
      target: "codex",
      scope: "project",
      root,
      dryRun: true,
      ...V1,
    });
    expect(outcome.status).toBe("dry-run");
    expect(existsSync(join(root, "codex", "alpha-skill"))).toBe(false);
    expect(existsSync(join(root, "codex", ".agentflow", "manifest.json"))).toBe(
      false,
    );
  });

  test("installs every supported skill for --all and skips unsupported targets", async () => {
    const { root, installer } = setup();
    const codex = await installer.install({
      all: true,
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(codex.status).toBe("applied");
    if (codex.status !== "applied") return;
    expect(codex.results.map((result) => result.name)).toEqual([
      "alpha-skill",
      "beta-skill",
    ]);
    expect(existsSync(join(root, "codex", "beta-skill", "SKILL.md"))).toBe(
      true,
    );

    const opencode = await installer.install({
      all: true,
      target: "opencode",
      scope: "project",
      root,
      ...V1,
    });
    expect(opencode.status).toBe("planned");
    if (opencode.status !== "planned") return;
    expect(opencode.plans).toHaveLength(2);
    expect(opencode.plans[1]).toMatchObject({
      name: "beta-skill",
      state: "invalid-destination",
    });
    expect(existsSync(join(root, "opencode", "beta-skill"))).toBe(false);
  });

  test("tracks separate manifests per root", async () => {
    const { root, installer } = setup();
    const other = tempDir();
    await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    await installer.install({
      name: "beta-skill",
      target: "codex",
      scope: "project",
      root: other,
      ...V2,
    });
    const first = await readManifest(
      join(root, "codex", ".agentflow", "manifest.json"),
    );
    const second = await readManifest(
      join(other, "codex", ".agentflow", "manifest.json"),
    );
    expect(Object.keys(first.skills)).toEqual(["alpha-skill"]);
    expect(Object.keys(second.skills)).toEqual(["beta-skill"]);
    expect(second.root).toBe(join(other, "codex"));
    expect(second.skills["beta-skill"]?.version).toBe("0.2.0");
    expect(existsSync(join(other, "codex", "alpha-skill"))).toBe(false);
  });

  test("rejects symlink escapes at the destination", async () => {
    const { root, installer } = setup();
    const outside = tempDir();
    mkdirSync(join(root, "codex"), { recursive: true });
    symlinkSync(outside, join(root, "codex", "alpha-skill"));

    const outcome = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(outcome.status).toBe("planned");
    if (outcome.status !== "planned") return;
    expect(outcome.plans[0]).toMatchObject({ state: "invalid-destination" });
    expect(outcome.plans[0].error).toContain("symlink");
    expect(readdirSync(outside)).toEqual([]);
  });

  test("rejects a symlinked references directory", async () => {
    const { root, installer } = setup();
    const outside = tempDir();
    const skillDir = join(root, "codex", "alpha-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileAt(
      skillDir,
      "SKILL.md",
      "# Alpha\n\nSee [ref](references/usage.md).\n",
    );
    symlinkSync(outside, join(skillDir, "references"));

    const outcome = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(outcome.status).toBe("planned");
    if (outcome.status !== "planned") return;
    expect(outcome.plans[0].state).toBe("invalid-destination");
    expect(readdirSync(outside)).toEqual([]);
  });

  test("rejects a target root outside the private test root and unknown targets", async () => {
    const base = tempDir();
    const root = tempDir();
    const escaping = createSkillInstaller({
      descriptor,
      source: memorySource(),
      targets: [
        {
          name: "codex",
          resolve: () => ({ root: "/etc" }),
          manifestPath: (path) => join(path, ".agentflow", "manifest.json"),
          protectedRoots: () => [base],
        },
      ],
    });
    await expect(
      escaping.install({
        name: "alpha-skill",
        target: "codex",
        scope: "project",
        root,
        ...V1,
      }),
    ).rejects.toThrow(CliError);

    const { installer } = setup();
    await expect(
      installer.install({
        name: "alpha-skill",
        target: "nope",
        scope: "project",
        root,
        ...V1,
      }),
    ).rejects.toThrow(/unknown skill target/);
  });

  test("requires a skill name or --all", async () => {
    const { root, installer } = setup();
    await expect(
      installer.install({ target: "codex", scope: "project", root, ...V1 }),
    ).rejects.toThrow(CliError);
    await expect(
      installer.install({
        name: "missing",
        target: "codex",
        scope: "project",
        root,
        ...V1,
      }),
    ).rejects.toThrow(/unknown packaged skill/);
  });
});

describe("file skill source", () => {
  test("lists a directory tree and preserves deep references", async () => {
    const sourceRoot = tempDir();
    writeFileAt(
      sourceRoot,
      "alpha-skill/SKILL.md",
      "# Alpha\n\nSee references/deep/notes.md\n",
    );
    writeFileAt(sourceRoot, "alpha-skill/references/deep/notes.md", "notes\n");
    const source = dirSource(sourceRoot);
    expect((await source.list()).map((skill) => skill.name)).toEqual([
      "alpha-skill",
      "beta-skill",
    ]);
    expect(await source.entries("alpha-skill")).toEqual([
      { kind: "file", path: "SKILL.md" },
      { kind: "directory", path: "references" },
      { kind: "directory", path: "references/deep" },
      { kind: "file", path: "references/deep/notes.md" },
    ]);
    expect(
      new TextDecoder().decode(await source.read("alpha-skill", "SKILL.md")),
    ).toBe("# Alpha\n\nSee references/deep/notes.md\n");

    const root = tempDir();
    const installer = createSkillInstaller({
      descriptor: { skills: [{ name: "alpha-skill", targets: ["codex"] }] },
      source,
      targets: [target("codex", tempDir())],
    });
    const outcome = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(outcome.status).toBe("applied");
    const installed = join(root, "codex", "alpha-skill");
    expect(readFileAt(installed, "references/deep/notes.md")).toBe("notes\n");
    expect(readFileAt(installed, "SKILL.md")).toContain(
      "references/deep/notes.md",
    );

    // A reinstall from the real directory source is a no-op.
    const again = await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(again.status).toBe("applied");
    if (again.status !== "applied") return;
    expect(again.results[0].action).toBe("unchanged");
  });

  test("rejects symlinks in the source tree", async () => {
    const sourceRoot = tempDir();
    writeFileAt(sourceRoot, "alpha-skill/SKILL.md", "# Alpha\n");
    symlinkSync(
      join(sourceRoot, "alpha-skill", "SKILL.md"),
      join(sourceRoot, "alpha-skill", "link.md"),
    );
    const source = dirSource(sourceRoot);
    await expect(source.entries("alpha-skill")).rejects.toThrow(/symlink/);
  });

  test("rejects a skill without SKILL.md", async () => {
    const sourceRoot = tempDir();
    writeFileAt(sourceRoot, "alpha-skill/references/only.md", "x\n");
    const source = dirSource(sourceRoot);
    await expect(source.entries("alpha-skill")).rejects.toThrow(/SKILL\.md/);
  });

  test("reads descriptor.json when no descriptor is injected", async () => {
    const sourceRoot = tempDir();
    writeFileAt(sourceRoot, "alpha-skill/SKILL.md", "# Alpha\n");
    writeFileAt(
      sourceRoot,
      "descriptor.json",
      JSON.stringify({ skills: [{ name: "alpha-skill", targets: ["codex"] }] }),
    );
    const source = createFileSkillSource({ root: sourceRoot });
    expect(await source.list()).toEqual([
      { name: "alpha-skill", targets: ["codex"] },
    ]);
  });
});

describe("manifest", () => {
  test("rejects unsafe or malformed manifests", async () => {
    const base = {
      schema: "agentflow.skills.manifest/1",
      target: "codex",
      scope: "project",
      root: "/tmp/x",
      skills: {},
    };
    const path = join(tempDir(), "manifest.json");
    for (const value of [
      { ...base, schema: "other" },
      { ...base, root: "../escape" },
      {
        ...base,
        skills: {
          "alpha-skill": {
            version: "1.0.0",
            files: { "../x": { digest: `sha256:${"0".repeat(64)}` } },
          },
        },
      },
      {
        ...base,
        skills: {
          "alpha-skill": {
            version: "1.0.0",
            files: { "SKILL.md": { digest: "md5" } },
          },
        },
      },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      await expect(readManifest(path)).rejects.toThrow(CliError);
    }
  });

  test("lists packaged skills and installed versions from each target root", async () => {
    const { root, installer } = setup();
    await installer.install({
      name: "alpha-skill",
      target: "codex",
      scope: "project",
      root,
      ...V1,
    });
    expect(await installer.list({ scope: "project", root })).toEqual([
      {
        name: "alpha-skill",
        targets: ["codex", "opencode"],
        versions: [
          { target: "codex", version: "0.1.0", installed: true },
          { target: "opencode", version: null, installed: false },
        ],
      },
      {
        name: "beta-skill",
        targets: ["codex"],
        versions: [{ target: "codex", version: null, installed: false }],
      },
    ]);
  });
});
