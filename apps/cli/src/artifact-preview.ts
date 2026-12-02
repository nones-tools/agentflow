import { createHash } from "node:crypto";
import type {
  ArtifactDeclaration,
  ArtifactOutput,
  ArtifactState,
  ArtifactType,
} from "@nones/agentflow-core";

/**
 * Artifact catalogue and bounded preview helpers.
 *
 * These are presentation helpers over already-validated `ArtifactOutput`
 * values. They never read run state, never start work, and never evaluate
 * artifact content: text, Markdown and HTML stay inert data.
 *
 * Kept deliberately small so the CLI router only has to call one function and
 * print the result; the shared state extension is owned by core.
 */

export type ArtifactPresentationType =
  "json" | "text" | "file" | "table" | "markdown" | "html";

export interface ArtifactTable {
  columns: string[];
  rows: (string | number | boolean | null)[][];
  /** Rows present in the source before preview bounds were applied. */
  totalRows: number;
}

export interface ArtifactPreview {
  id: string;
  type: ArtifactType;
  /** Finite presentation type; declared artifacts default to their type. */
  presentation: ArtifactPresentationType;
  required: boolean;
  state: ArtifactState;
  /** Content type for display and safe download headers. */
  contentType: string;
  /** Bounded text for display; never executable source. */
  preview: string;
  /** Complete content is still available through the CLI `--full` path. */
  truncated: boolean;
  /** SHA-256 of the bounded preview, not of the original artifact. */
  digest: string;
  /** Present for table data only. */
  table?: ArtifactTable;
  /** Why a preview is empty or limited, when relevant. */
  notice?: string;
  provenance: {
    artifactId: string;
    value?: "json" | "text" | "file";
    path?: string;
  };
}

/**
 * A declared artifact option beyond the core `json`/`text`/`file` types. The
 * state extension owns persistence; this shape is the agreed presentation
 * contract for the preview helpers.
 */
export interface ArtifactPresentationDeclaration extends ArtifactDeclaration {
  presentation?: ArtifactPresentationType;
}

export const DEFAULT_ARTIFACT_PREVIEW_LIMIT = 8_192;
export const DEFAULT_ARTIFACT_PREVIEW_MAX_ROWS = 50;

export interface ArtifactPreviewLimits {
  /** Maximum characters in `preview`. Defaults to 8192. */
  maxChars?: number;
  /** Maximum table rows in `preview`. Defaults to 50. */
  maxRows?: number;
}

export type ArtifactCatalogueEntry = Omit<
  ArtifactPreview,
  "preview" | "truncated" | "digest" | "table"
>;

/** Map a declared type/presentation pair to a finite presentation type. */
export function resolvePresentation(
  declaration: Pick<ArtifactPresentationDeclaration, "type" | "presentation">,
): ArtifactPresentationType {
  if (declaration.presentation !== undefined) {
    return declaration.presentation;
  }
  return declaration.type;
}

export function contentTypeFor(presentation: ArtifactPresentationType): string {
  switch (presentation) {
    case "json":
      return "application/json";
    case "text":
      return "text/plain; charset=utf-8";
    case "file":
      return "application/octet-stream";
    case "table":
      return "application/vnd.agentflow.table+json";
    case "markdown":
      return "text/markdown; charset=utf-8";
    case "html":
      return "text/html; charset=utf-8";
  }
}

/**
 * Build one catalogue entry plus a bounded preview from an artifact output.
 * Pure and deterministic for identical input.
 */
export function previewArtifact(
  output: ArtifactOutput,
  declaration: ArtifactPresentationDeclaration = {
    id: output.id,
    type: output.type,
  },
  limits: ArtifactPreviewLimits = {},
): ArtifactPreview {
  const maxChars = positive(limits.maxChars, DEFAULT_ARTIFACT_PREVIEW_LIMIT);
  const maxRows = positive(limits.maxRows, DEFAULT_ARTIFACT_PREVIEW_MAX_ROWS);
  const presentation = resolvePresentation({
    type: output.type,
    presentation: declaration.presentation,
  });

  const base: ArtifactPreview = {
    id: output.id,
    type: output.type,
    presentation,
    required: output.required,
    state: output.state,
    contentType: contentTypeFor(presentation),
    preview: "",
    truncated: false,
    digest: sha256(""),
    provenance: {
      artifactId: output.id,
      value: output.type,
      ...(output.path === undefined ? {} : { path: output.path }),
    },
  };

  if (output.state !== "staged") {
    return {
      ...base,
      notice:
        output.state === "declared"
          ? "artifact is declared but has not been produced yet"
          : `artifact is ${output.state}`,
    };
  }

  switch (presentation) {
    case "table":
      return withTable(base, output.value, maxChars, maxRows);
    case "json":
      return withText(base, stringifyJson(output.value), maxChars);
    case "text":
    case "markdown":
      return withText(base, previewText(output.value), maxChars);
    case "html":
      return withText(base, previewText(output.value), maxChars, {
        notice: "HTML is shown as inert text and is never rendered",
      });
    case "file":
      return withText(
        base,
        output.path === undefined ? "" : output.path,
        maxChars,
        {
          notice:
            "file artifacts are not inlined; use the path to read the approved bytes",
        },
      );
  }
}

function previewText(value: unknown): string {
  return typeof value === "string" ? value : stringifyJson(value);
}

/** Build catalogue entries (no preview bodies) for a run detail view. */
export function artifactCatalogue(
  outputs: readonly ArtifactOutput[],
  declarations: readonly ArtifactPresentationDeclaration[] = [],
): ArtifactCatalogueEntry[] {
  const byId = new Map(declarations.map((entry) => [entry.id, entry]));
  return outputs
    .map((output) => {
      const declaration = byId.get(output.id) ?? {
        id: output.id,
        type: output.type,
      };
      // Catalogue rows are metadata only: no preview body, table or digest.
      const { preview, truncated, digest, table, ...entry } = previewArtifact(
        output,
        declaration,
      );
      return {
        ...entry,
        notice: catalogueNotice(entry.notice, preview, truncated, table),
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

function catalogueNotice(
  stateNotice: string | undefined,
  preview: string,
  truncated: boolean,
  table: ArtifactTable | undefined,
): string | undefined {
  const notices: string[] = [];
  if (stateNotice !== undefined) {
    notices.push(stateNotice);
  }
  if (truncated) {
    notices.push(
      table === undefined
        ? `preview truncated to ${preview.length} characters`
        : `preview truncated; ${table.totalRows} rows total`,
    );
  }
  return notices.length === 0 ? undefined : notices.join("; ");
}

function withText(
  base: ArtifactPreview,
  text: string,
  maxChars: number,
  extra: Partial<Pick<ArtifactPreview, "notice">> = {},
): ArtifactPreview {
  const bounded = truncate(text, maxChars);
  return {
    ...base,
    ...extra,
    preview: bounded.text,
    truncated: bounded.truncated,
    digest: sha256(bounded.text),
  };
}

function withTable(
  base: ArtifactPreview,
  value: unknown,
  maxChars: number,
  maxRows: number,
): ArtifactPreview {
  const parsed = parseTable(value);
  if ("error" in parsed) {
    return {
      ...base,
      table: { columns: [], rows: [], totalRows: 0 },
      notice: parsed.error,
    };
  }
  const rows = parsed.rows.slice(0, maxRows);
  const table: ArtifactTable = {
    columns: parsed.columns,
    rows,
    totalRows: parsed.rows.length,
  };
  const bounded = truncate(JSON.stringify(table), maxChars);
  return {
    ...base,
    table: {
      columns: table.columns,
      rows,
      totalRows: table.totalRows,
    },
    preview: bounded.text,
    truncated: bounded.truncated || rows.length < parsed.rows.length,
    digest: sha256(bounded.text),
    ...(rows.length < parsed.rows.length
      ? {
          notice: `showing ${rows.length} of ${parsed.rows.length} rows`,
        }
      : {}),
  };
}

/**
 * Accept `{ columns, rows }` directly or an array of row objects. Column order
 * is taken from `columns` when present, otherwise from the first row's keys.
 */
export function parseTable(
  value: unknown,
):
  | { columns: string[]; rows: (string | number | boolean | null)[][] }
  | { error: string } {
  let columns: string[] | undefined;
  let rawRows: Record<string, unknown>[];

  if (Array.isArray(value)) {
    if (!value.every(isRecord)) {
      return { error: "every table row must be an object" };
    }
    rawRows = value;
  } else if (isRecord(value) && Array.isArray(value.rows)) {
    if (!value.rows.every(isRecord)) {
      return { error: "every table row must be an object" };
    }
    rawRows = value.rows as Record<string, unknown>[];
    if (value.columns !== undefined) {
      if (
        !Array.isArray(value.columns) ||
        !value.columns.every((column) => typeof column === "string")
      ) {
        return { error: "table columns must be strings" };
      }
      columns = value.columns as string[];
    }
  } else {
    return {
      error:
        "table artifact must be { columns, rows } or an array of row objects",
    };
  }

  const resolved = columns ?? [
    ...new Set(rawRows.flatMap((row) => Object.keys(row))),
  ];
  const rows = rawRows.map((row) =>
    resolved.map((column) => cell(row[column])),
  );
  return { columns: resolved, rows };
}

function cell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return JSON.stringify(value) ?? String(value);
}

function stringifyJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  return text === undefined ? "null" : text;
}

function truncate(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) {
    return {
      text: maxChars <= 0 ? "" : text,
      truncated: maxChars <= 0 && text.length > 0,
    };
  }
  return { text: `${text.slice(0, maxChars)}\n…(truncated)`, truncated: true };
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
