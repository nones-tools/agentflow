import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScript } from "../src/script";
import { NotFoundError, UsageError } from "../src/errors";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-script-test-"));
  tempDirs.push(dir);
  return dir;
}

/** Snapshot home kept in the temp root so no real agentflow data is written. */
function homeFor(dir: string): string {
  const home = join(dir, "agentflow-home");
  mkdirSync(home, { recursive: true });
  return home;
}

describe("trusted script loader", () => {
  test("loads a TS default export and calls it in-process", async () => {
    const dir = tempDir();
    const path = join(dir, "workflow.ts");
    await Bun.write(
      path,
      "export default async function (flow: { value: number }) { return flow.value + 1; }\n",
    );
    const script = await loadScript(path, dir, { home: homeFor(dir) });
    expect(script.path).toBe(path);
    expect(await script.fn({ value: 41 } as never)).toBe(42);
  });

  test("loads a JS default export", async () => {
    const dir = tempDir();
    const path = join(dir, "workflow.js");
    await Bun.write(
      path,
      "export default () => 'ok';\nexport const extra = true;\n",
    );
    const script = await loadScript(path, dir, { home: homeFor(dir) });
    expect(await script.fn({} as never)).toBe("ok");
  });

  test("snapshots the source it loads before evaluating it", async () => {
    const dir = tempDir();
    const home = homeFor(dir);
    const path = join(dir, "workflow.ts");
    await Bun.write(path, "export default () => 'v1';\n");
    const script = await loadScript(path, dir, { home });
    expect(script.cache?.provenance.path).toBe(path);
    expect(script.cache?.provenance.complete).toBe(true);
    expect(await Bun.file(script.cache!.sourcePath).text()).toBe(
      "export default () => 'v1';\n",
    );

    // An edit yields a different snapshot while the loaded handler is unchanged.
    await Bun.write(path, "export default () => 'v2';\n");
    const later = await loadScript(path, dir, { home });
    expect(later.cache?.digest).not.toBe(script.cache?.digest);
  });

  test("rejects missing files, bad extensions and non-function exports", async () => {
    const dir = tempDir();
    const home = homeFor(dir);
    await expect(
      loadScript(join(dir, "missing.ts"), dir, { home }),
    ).rejects.toBeInstanceOf(NotFoundError);

    const text = join(dir, "script.txt");
    await Bun.write(text, "export default () => 1;\n");
    await expect(loadScript(text, dir, { home })).rejects.toBeInstanceOf(
      UsageError,
    );

    const value = join(dir, "value.ts");
    await Bun.write(value, "export default 1;\n");
    await expect(loadScript(value, dir, { home })).rejects.toBeInstanceOf(
      UsageError,
    );
  });
});
