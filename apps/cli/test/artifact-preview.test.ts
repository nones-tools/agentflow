import { describe, expect, test } from "bun:test";
import type { ArtifactOutput } from "@nones/agentflow-core";
import {
  artifactCatalogue,
  contentTypeFor,
  DEFAULT_ARTIFACT_PREVIEW_LIMIT,
  parseTable,
  previewArtifact,
  resolvePresentation,
} from "../src/artifact-preview";

function output(extra: Partial<ArtifactOutput>): ArtifactOutput {
  return {
    id: "summary",
    type: "json",
    required: true,
    state: "staged",
    value: { ok: true },
    ...extra,
  };
}

describe("previewArtifact", () => {
  test("previews JSON, text and file artifacts with provenance", () => {
    const json = previewArtifact(output({}));
    expect(json.presentation).toBe("json");
    expect(json.contentType).toBe("application/json");
    expect(json.preview).toBe('{\n  "ok": true\n}');
    expect(json.truncated).toBe(false);
    expect(json.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(json.provenance).toEqual({ artifactId: "summary", value: "json" });

    const text = previewArtifact(
      output({ id: "notes", type: "text", value: "hello" }),
      { id: "notes", type: "text" },
    );
    expect(text.presentation).toBe("text");
    expect(text.preview).toBe("hello");

    const file = previewArtifact(
      output({
        id: "bundle",
        type: "file",
        required: false,
        value: { path: "/tmp/x" },
        path: "/tmp/x",
      }),
    );
    expect(file.presentation).toBe("file");
    expect(file.contentType).toBe("application/octet-stream");
    expect(file.provenance).toEqual({
      artifactId: "bundle",
      value: "file",
      path: "/tmp/x",
    });
    expect(file.notice).toMatch(/not inlined/);
  });

  test("bounds preview output deterministically", () => {
    const long = "x".repeat(DEFAULT_ARTIFACT_PREVIEW_LIMIT + 100);
    const bounded = previewArtifact(output({ type: "text", value: long }));
    expect(bounded.truncated).toBe(true);
    expect(bounded.preview.length).toBeLessThanOrEqual(
      DEFAULT_ARTIFACT_PREVIEW_LIMIT + 32,
    );
    expect(bounded.preview.endsWith("…(truncated)")).toBe(true);

    const custom = previewArtifact(
      output({ type: "text", value: "abcdef" }),
      undefined,
      {
        maxChars: 3,
      },
    );
    expect(custom.preview).toBe("abc\n…(truncated)");
  });

  test("renders table artifacts with explicit columns and row caps", () => {
    const table = previewArtifact(
      output({
        id: "matrix",
        type: "json",
        value: {
          columns: ["name", "score"],
          rows: [
            { name: "a", score: 1 },
            { name: "b", score: 2 },
            { name: "c", score: 3 },
          ],
        },
      }),
      { id: "matrix", type: "json", presentation: "table" },
      { maxRows: 2 },
    );
    expect(table.presentation).toBe("table");
    expect(table.contentType).toBe("application/vnd.agentflow.table+json");
    expect(table.table).toEqual({
      columns: ["name", "score"],
      rows: [
        ["a", 1],
        ["b", 2],
      ],
      totalRows: 3,
    });
    expect(table.truncated).toBe(true);
    expect(table.notice).toBe("showing 2 of 3 rows");
  });

  test("keeps HTML inert and states it in the notice", () => {
    const html = previewArtifact(
      output({ id: "page", type: "text", value: "<script>alert(1)</script>" }),
      { id: "page", type: "text", presentation: "html" },
    );
    expect(html.contentType).toBe("text/html; charset=utf-8");
    expect(html.preview).toBe("<script>alert(1)</script>");
    expect(html.notice).toMatch(/inert/);
  });

  test("reports invalid table payloads as a notice with an empty table", () => {
    const invalid = previewArtifact(
      output({ id: "matrix", type: "json", value: "not a table" }),
      { id: "matrix", type: "json", presentation: "table" },
    );
    expect(invalid.table).toEqual({ columns: [], rows: [], totalRows: 0 });
    expect(invalid.preview).toBe("");
    expect(invalid.notice).toMatch(/must be \{ columns, rows \}/);
  });

  test("marks unsatisfied artifacts instead of pretending success", () => {
    for (const state of ["declared", "missing", "invalid"] as const) {
      const preview = previewArtifact(output({ state, value: undefined }));
      expect(preview.state).toBe(state);
      expect(preview.preview).toBe("");
      expect(preview.notice).toMatch(/declared|missing|invalid/);
    }
  });
});

describe("parseTable", () => {
  test("derives columns from row objects in first-seen order", () => {
    expect(parseTable([{ a: 1 }, { b: "x", a: 2 }])).toEqual({
      columns: ["a", "b"],
      rows: [
        [1, null],
        [2, "x"],
      ],
    });
  });

  test("rejects malformed table input", () => {
    expect(parseTable("nope")).toEqual({
      error:
        "table artifact must be { columns, rows } or an array of row objects",
    });
    expect(parseTable({ rows: ["x"] })).toEqual({
      error: "every table row must be an object",
    });
    expect(parseTable({ columns: [1], rows: [] })).toEqual({
      error: "table columns must be strings",
    });
  });
});

describe("artifactCatalogue", () => {
  test("lists metadata sorted by id without preview bodies", () => {
    const entries = artifactCatalogue(
      [
        output({ id: "summary" }),
        output({
          id: "bundle",
          type: "file",
          value: { path: "/tmp/b" },
          path: "/tmp/b",
          state: "declared",
        }),
      ],
      [{ id: "summary", type: "json", presentation: "table" }],
    );
    expect(entries.map((entry) => entry.id)).toEqual(["bundle", "summary"]);
    expect(entries[1]!.presentation).toBe("table");
    expect(entries[0]!.notice).toMatch(/declared/);
    for (const entry of entries) {
      expect(entry).not.toHaveProperty("preview");
      expect(entry).not.toHaveProperty("digest");
    }
  });
});

describe("presentation helpers", () => {
  test("resolve presentation defaults to the declared type", () => {
    expect(resolvePresentation({ type: "json" })).toBe("json");
    expect(
      resolvePresentation({ type: "text", presentation: "markdown" }),
    ).toBe("markdown");
  });

  test("content types are finite and stable", () => {
    expect(contentTypeFor("markdown")).toBe("text/markdown; charset=utf-8");
    expect(contentTypeFor("text")).toBe("text/plain; charset=utf-8");
  });
});
