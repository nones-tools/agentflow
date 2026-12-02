import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

describe("trusted script loader", () => {
  test("loads a TS default export and calls it in-process", async () => {
    const dir = tempDir();
    const path = join(dir, "workflow.ts");
    await Bun.write(
      path,
      "export default async function (flow: { value: number }) { return flow.value + 1; }\n",
    );
    const script = await loadScript(path, dir);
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
    const script = await loadScript(path, dir);
    expect(await script.fn({} as never)).toBe("ok");
  });

  test("rejects missing files, bad extensions and non-function exports", async () => {
    const dir = tempDir();
    await expect(
      loadScript(join(dir, "missing.ts"), dir),
    ).rejects.toBeInstanceOf(NotFoundError);

    const text = join(dir, "script.txt");
    await Bun.write(text, "export default () => 1;\n");
    await expect(loadScript(text, dir)).rejects.toBeInstanceOf(UsageError);

    const value = join(dir, "value.ts");
    await Bun.write(value, "export default 1;\n");
    await expect(loadScript(value, dir)).rejects.toBeInstanceOf(UsageError);
  });
});
