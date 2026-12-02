import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  artifactType,
  emitArtifact,
  normalizeArtifact,
  renderArtifact,
} from "../src/output";
import type { Writer } from "../src/types";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentflow-output-test-"));
  tempDirs.push(dir);
  return dir;
}

function collector(): Writer & { text: string } {
  return {
    text: "",
    write(chunk: string | Uint8Array) {
      this.text +=
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    },
  };
}

describe("artifact output routing", () => {
  test("JSON is pretty by default and compact on request", async () => {
    const result = { type: "json", value: { b: 2, a: 1 } };
    expect(artifactType(result)).toBe("json");
    expect(await renderArtifact(result)).toBe('{\n  "b": 2,\n  "a": 1\n}\n');
    expect(await renderArtifact(result, { compact: true })).toBe(
      '{"b":2,"a":1}\n',
    );
    expect(normalizeArtifact(result)).toEqual({
      type: "json",
      value: { b: 2, a: 1 },
    });
  });

  test("text and file artifacts preserve exact bytes", async () => {
    const stdout = collector();
    await emitArtifact({ type: "text", value: "hello" }, { stdout });
    expect(stdout.text).toBe("hello");

    const dir = tempDir();
    const path = join(dir, "artifact.bin");
    await Bun.write(path, new Uint8Array([0, 1, 2, 255]));
    const chunks: Uint8Array[] = [];
    await emitArtifact(
      { type: "file", path },
      {
        stdout: {
          write(chunk: string | Uint8Array) {
            chunks.push(
              typeof chunk === "string"
                ? new TextEncoder().encode(chunk)
                : chunk,
            );
          },
        },
      },
    );
    const merged = new Uint8Array(
      chunks.reduce((total, chunk) => total + chunk.length, 0),
    );
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    expect([...merged]).toEqual([0, 1, 2, 255]);

    const destination = join(dir, "copy.bin");
    await emitArtifact(
      { type: "file", path },
      { stdout: collector(), to: destination },
    );
    expect([...(await Bun.file(destination).bytes())]).toEqual([0, 1, 2, 255]);
  });

  test("requires an existing destination directory", async () => {
    const destination = join(tempDir(), "missing", "artifact.bin");
    await expect(
      emitArtifact(
        { type: "text", value: "hello" },
        { stdout: collector(), to: destination },
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await Bun.file(destination).exists()).toBe(false);
  });

  test("explicit content wins over a file path", async () => {
    const rendered = await renderArtifact({
      type: "file",
      path: "/does/not/exist",
      content: "inline-content",
    });
    expect(rendered).toBe("inline-content");
  });

  test("raw strings are text and bytes are files", async () => {
    expect(await renderArtifact("raw")).toBe("raw");
    expect(artifactType("raw")).toBe("text");
    expect(artifactType(new Uint8Array([1]))).toBe("file");
  });
});
