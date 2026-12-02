import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, NotFoundError, UsageError } from "../src/errors";
import {
  cacheScript,
  scriptsRoot,
  verifyCachedScript,
} from "../src/script-cache";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-script-cache-test-"));
  tempDirs.push(dir);
  return dir;
}

/** Isolated project + home so no real agentflow data is touched. */
function fixture() {
  const root = tempDir();
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, project, home };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("script cache", () => {
  test("snapshots the entry bytes content-addressed and returns their digest", async () => {
    const { project, home } = fixture();
    const path = join(project, "workflow.ts");
    const source = "export default async () => 'ok';\n";
    await Bun.write(path, source);

    const entry = await cacheScript(path, { cwd: project, home });
    expect(entry.digest).toBe(sha256(new TextEncoder().encode(source)));
    expect(entry.size).toBe(source.length);
    expect(entry.directory).toBe(join(scriptsRoot(home), entry.digest));
    expect(await Bun.file(entry.sourcePath).text()).toBe(source);
    // Private blob and directory.
    expect(lstatSync(entry.sourcePath).mode & 0o777).toBe(0o600);
    expect(lstatSync(entry.directory).mode & 0o777).toBe(0o700);
    expect(entry.provenance).toMatchObject({
      path,
      projectDir: project,
      bunVersion: Bun.version,
      complete: true,
    });
    expect(entry.provenance.incompleteReason).toBeUndefined();
    await verifyCachedScript(entry);
  });

  test("identical scripts share one blob; edits produce a new digest and keep the old one", async () => {
    const { project, home } = fixture();
    const first = join(project, "a.ts");
    const second = join(project, "b.ts");
    await Bun.write(first, "export default () => 1;\n");
    await Bun.write(second, "export default () => 1;\n");

    const a = await cacheScript(first, { cwd: project, home });
    const b = await cacheScript(second, { cwd: project, home });
    expect(b.digest).toBe(a.digest);
    expect(b.directory).toBe(a.directory);
    // Deduplication keeps the first provenance rather than rewriting it.
    expect(b.provenance.path).toBe(first);

    await Bun.write(first, "export default () => 2;\n");
    const edited = await cacheScript(first, { cwd: project, home });
    expect(edited.digest).not.toBe(a.digest);
    expect(edited.directory).not.toBe(a.directory);
    // The original snapshot is retained for the run that referenced it.
    expect(await Bun.file(a.sourcePath).text()).toBe(
      "export default () => 1;\n",
    );
    expect(await verifyCachedScript(a)).toBeUndefined();
  });

  test("a relative path resolves against the invocation cwd", async () => {
    const { project, home } = fixture();
    await Bun.write(join(project, "nested/deep.ts"), "export default {};\n");
    const entry = await cacheScript("nested/deep.ts", { cwd: project, home });
    expect(entry.provenance.path).toBe(join(project, "nested/deep.ts"));
  });

  test("records static local import digests inside the project", async () => {
    const { project, home } = fixture();
    await Bun.write(join(project, "shared.ts"), "export const value = 1;\n");
    await Bun.write(join(project, "index.ts"), "export * from './shared';\n");
    const entry = await cacheScript(join(project, "index.ts"), {
      cwd: project,
      home,
    });
    expect(entry.provenance.complete).toBe(true);
    expect(entry.imports).toEqual([
      {
        path: "shared.ts",
        digest: sha256(readFileSync(join(project, "shared.ts"))),
      },
    ]);
  });

  test("marks legacy scripts incomplete for dynamic, package and outside imports", async () => {
    const { root, project, home } = fixture();
    const entry = join(project, "index.ts");
    mkdirSync(join(root, "elsewhere"), { recursive: true });

    await Bun.write(
      entry,
      "const p = './x';\nawait import(p);\nexport default 1;\n",
    );
    expect(
      (await cacheScript(entry, { cwd: project, home })).provenance,
    ).toMatchObject({
      complete: false,
      incompleteReason: expect.stringContaining("dynamic"),
    });

    await Bun.write(
      entry,
      "import x from 'commander';\nvoid x;\nexport default 1;\n",
    );
    expect(
      (await cacheScript(entry, { cwd: project, home })).provenance,
    ).toMatchObject({
      complete: false,
      incompleteReason: expect.stringContaining("commander"),
    });

    await Bun.write(
      entry,
      "import x from '../elsewhere/x.ts';\nvoid x;\nexport default 1;\n",
    );
    expect(
      (await cacheScript(entry, { cwd: project, home })).provenance,
    ).toMatchObject({
      complete: false,
      incompleteReason: expect.stringContaining("../elsewhere/x.ts"),
    });
  });

  test("a commented-out import never reaches the manifest", async () => {
    const { project, home } = fixture();
    await Bun.write(join(project, "unused.ts"), "export default 1;\n");
    await Bun.write(
      join(project, "index.ts"),
      "// import './unused';\n/* export * from './unused'; */\nexport default 1;\n",
    );
    const entry = await cacheScript(join(project, "index.ts"), {
      cwd: project,
      home,
    });
    expect(entry.imports).toEqual([]);
    expect(entry.provenance.complete).toBe(true);
  });

  test("verification rejects a truncated or tampered blob", async () => {
    const { project, home } = fixture();
    const path = join(project, "workflow.ts");
    await Bun.write(path, "export default () => 1;\n");
    const entry = await cacheScript(path, { cwd: project, home });

    await Bun.write(entry.sourcePath, "export default () => 9;\n");
    await expect(verifyCachedScript(entry)).rejects.toBeInstanceOf(CliError);
  });

  test("rejects missing, empty and non-existent scripts", async () => {
    const { project, home } = fixture();
    await expect(
      cacheScript(join(project, "missing.ts"), { cwd: project, home }),
    ).rejects.toBeInstanceOf(NotFoundError);

    const empty = join(project, "empty.ts");
    await Bun.write(empty, "");
    await expect(
      cacheScript(empty, { cwd: project, home }),
    ).rejects.toBeInstanceOf(UsageError);
  });

  test("does not follow a symlinked import into the project", async () => {
    const { root, project, home } = fixture();
    await Bun.write(join(root, "outside.ts"), "export default 1;\n");
    symlinkSync(join(root, "outside.ts"), join(project, "linked.ts"));
    await Bun.write(join(project, "index.ts"), "export * from './linked';\n");
    const entry = await cacheScript(join(project, "index.ts"), {
      cwd: project,
      home,
    });
    expect(entry.provenance.complete).toBe(false);
    expect(entry.imports).toEqual([]);
  });
});
