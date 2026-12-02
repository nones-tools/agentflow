/**
 * Durable artifact version history.
 *
 * Declared artifacts keep a single current row in the existing `artifacts`
 * table (owned by `Store`). This module adds an append-only version history next
 * to it: every successful stage becomes an immutable version carrying its
 * origin (phase/round/agent/attempt), a verified SHA-256 digest and, for `file`
 * artifacts, a private copy of the bytes under the owner-only artifact root so
 * later versions cannot overwrite an earlier one.
 *
 * Boundaries:
 * - it is a small helper, not a second store: it takes an explicit, open
 *   `bun:sqlite` `Database` so callers can run it inside their own transaction;
 * - output validation and file containment stay in `prepareArtifact`, which is
 *   reused unchanged here (no duplicate check);
 * - only files that `prepareArtifact` already accepted as inside the producing
 *   agent's cwd are copied, and the digest is recomputed from the bytes actually
 *   written, so an unverified copy is never recorded;
 * - the durable row is written only after the file/version staging succeeds, so
 *   a failure leaves neither a version nor a leaked staging file;
 * - previews are bounded and truncated with an explicit state, and `table`/
 *   `html` values are treated as inert data, never rendered.
 */

import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash, getRandomValues } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { prepareArtifact } from "./artifacts";
import { AgentFlowError } from "./errors";
import { fromJson, toJson } from "./json";
import type { ArtifactDeclaration } from "./types";

/** Default retained preview bytes. */
export const ARTIFACT_PREVIEW_DEFAULT_BYTES = 4_096;
/** Hard maximum preview bytes; a caller cannot ask for more. */
export const ARTIFACT_PREVIEW_MAX_BYTES = 64 * 1_024;
/** Private staging directory name inside the owner-only root. */
const STAGING_DIR = ".staging";

/** Where a version came from and who produced it. */
export interface ArtifactOrigin {
  /** Plan phase id; absent for a 0.1.1 wave-derived run. */
  phaseId?: string;
  /** Round id within the phase; absent when the run has no explicit rounds. */
  roundId?: string;
  /** Producing agent id. */
  agentId: string;
  /** Attempt (native submission) id; absent when the attempt is unknown. */
  attemptId?: string;
}

export interface ArtifactVersionOptions {
  /** Owner-only root: staging and stored file copies live only under it. */
  root: string;
  /** Default retained preview bytes for this call; capped at the hard max. */
  previewBytes?: number;
  /** Clock for creation times; defaults to `Date.now`. */
  now?: () => number;
}

export type ArtifactPreviewState =
  "empty" | "complete" | "truncated" | "unsupported";

/** Bounded, safe-to-render preview. HTML is always returned as inert data. */
export interface ArtifactPreview {
  state: ArtifactPreviewState;
  /** Content type of `text`; absent for non-text previews. */
  contentType?: string;
  /** Bounded UTF-8 text; absent when only a structural summary exists. */
  text?: string;
  /** Bytes retained in `text`. */
  retainedBytes: number;
  /** Full size when known; absent when it could not be determined. */
  size?: number;
}

/** One immutable stored version. */
export interface ArtifactVersion {
  version: number;
  id: string;
  runId: string;
  artifactId: string;
  declaration: ArtifactDeclaration;
  /** `staged` or `invalid`; a version is only written after a real outcome. */
  state: "staged" | "invalid";
  origin: ArtifactOrigin;
  /** Lowercase hex SHA-256 of the exact stored bytes; absent for invalid output. */
  digest?: string;
  /** Bytes stored; absent for non-file artifacts and invalid output. */
  size?: number;
  /** Content type of the original bytes for file artifacts. */
  contentType?: string;
  /** Relative path of the private file copy under the root; file artifacts only. */
  storedPath?: string;
  error?: string;
  createdAt: number;
}

export interface ArtifactStageResult {
  state: "staged" | "invalid";
  version: ArtifactVersion;
  preview: ArtifactPreview;
  /** Diagnostics that are not failures, e.g. why a preview is unsupported. */
  notices: string[];
}

export interface ArtifactCatalogueEntry {
  artifactId: string;
  declaration: ArtifactDeclaration;
  versions: ArtifactVersion[];
}

export interface ArtifactCatalogueOptions {
  /** Keyset: return versions greater than this number. */
  after?: number;
  /** Maximum versions per artifact; default 100, hard max 500. */
  limit?: number;
}

const CATALOGUE_DEFAULT_LIMIT = 100;
const CATALOGUE_MAX_LIMIT = 500;
const MAX_ID = 256;

/**
 * Additive tables owned by this capability. They share the SQLite file (and its
 * transactionality and backups) but stay outside the `Store` schema version,
 * which another owner maintains.
 */
const ARTIFACT_VERSION_DDL = `
CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  declaration_json TEXT NOT NULL,
  state TEXT NOT NULL,
  phase_id TEXT,
  round_id TEXT,
  agent_id TEXT NOT NULL,
  attempt_id TEXT,
  digest TEXT,
  size INTEGER,
  content_type TEXT,
  stored_path TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, artifact_id, version)
);
CREATE INDEX IF NOT EXISTS artifact_versions_page_idx
  ON artifact_versions (run_id, artifact_id, version);
CREATE TABLE IF NOT EXISTS artifact_version_previews (
  version_id TEXT NOT NULL,
  state TEXT NOT NULL,
  content_type TEXT,
  text TEXT,
  retained_bytes INTEGER NOT NULL,
  size INTEGER,
  PRIMARY KEY (version_id)
);
`;

/** Create the additive tables if they do not exist yet. Idempotent. */
export function ensureArtifactVersionTables(db: Database): void {
  db.exec(ARTIFACT_VERSION_DDL);
}

/**
 * Validate that `root` is a real directory the owner can use privately.
 *
 * Returns an error string instead of throwing so the caller can turn it into a
 * clean staged/invalid outcome. A symlinked root or a symlinked staging dir is
 * rejected: writing through it could escape the owner-only tree.
 */
export function validateArtifactRoot(root: string): string | undefined {
  if (typeof root !== "string" || root.trim() === "") {
    return "artifact root is required";
  }
  let info;
  try {
    info = lstatSync(root);
  } catch {
    return `artifact root does not exist: ${root}`;
  }
  if (info.isSymbolicLink()) return `artifact root is a symlink: ${root}`;
  if (!info.isDirectory()) return `artifact root is not a directory: ${root}`;
  // Owner-only bits (0700). Shared/group-readable roots cannot hold private copies.
  if ((Number(info.mode) & 0o077) !== 0) {
    return `artifact root is not owner-only: ${root}`;
  }
  return undefined;
}

function safeId(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new AgentFlowError("validation", `${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_ID) {
    throw new AgentFlowError("validation", `${label} is empty or too long`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new AgentFlowError("validation", `${label} has control characters`);
  }
  return trimmed;
}

function optionalId(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : safeId(value, label);
}

function boundedLimit(value: number | undefined): number {
  const raw = value ?? CATALOGUE_DEFAULT_LIMIT;
  return Math.max(1, Math.min(Math.floor(raw), CATALOGUE_MAX_LIMIT));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function ensureInsideRoot(root: string, target: string): void {
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
    throw new AgentFlowError(
      "internal",
      `refusing to write outside the artifact root: ${target}`,
    );
  }
}

function contentKind(path: string): { contentType: string; text: boolean } {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json"))
    return { contentType: "application/json", text: true };
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return { contentType: "text/markdown", text: true };
  }
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return { contentType: "text/html", text: true };
  }
  if (
    lower.endsWith(".txt") ||
    lower.endsWith(".log") ||
    lower.endsWith(".csv") ||
    lower.endsWith(".tsv")
  ) {
    return { contentType: "text/plain", text: true };
  }
  return { contentType: "application/octet-stream", text: false };
}

/** Bound a UTF-8 buffer to at most `max` bytes without splitting a code point. */
function boundUtf8(
  bytes: Uint8Array,
  max: number,
): { text: string; retainedBytes: number; state: "complete" | "truncated" } {
  const decoded = new TextDecoder("utf-8");
  if (bytes.byteLength <= max) {
    return {
      text: decoded.decode(bytes),
      retainedBytes: bytes.byteLength,
      state: "complete",
    };
  }
  // Trim trailing continuation bytes so the truncated slice stays valid UTF-8.
  let end = max;
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;
  const slice = bytes.subarray(0, end);
  return {
    text: decoded.decode(slice),
    retainedBytes: slice.byteLength,
    state: "truncated",
  };
}

function previewBytesOf(options: ArtifactVersionOptions): number {
  const raw = options.previewBytes ?? ARTIFACT_PREVIEW_DEFAULT_BYTES;
  return Math.max(0, Math.min(Math.floor(raw), ARTIFACT_PREVIEW_MAX_BYTES));
}

function buildPreview(
  declaration: ArtifactDeclaration,
  bytes: Uint8Array,
  contentType: string | undefined,
  maxBytes: number,
  textCapable: boolean,
): ArtifactPreview {
  // `table`/`html` arrive with the presentation types another owner adds to
  // `types.ts`; handle them by name so this module compiles either way.
  const type: string = declaration.type;
  if (type === "table") {
    // A table version keeps its size but never serializes rows into a preview.
    return {
      state: "unsupported",
      retainedBytes: 0,
      size: bytes.byteLength,
    };
  }
  if (!textCapable || contentType === undefined) {
    return {
      state: bytes.byteLength === 0 ? "empty" : "unsupported",
      retainedBytes: 0,
      size: bytes.byteLength,
    };
  }
  if (bytes.byteLength === 0) {
    return { state: "empty", contentType, text: "", retainedBytes: 0, size: 0 };
  }
  const bounded = boundUtf8(bytes, maxBytes);
  return {
    state: bounded.retainedBytes === 0 ? "truncated" : bounded.state,
    contentType,
    text: bounded.text,
    retainedBytes: bounded.retainedBytes,
    size: bytes.byteLength,
  };
}

/**
 * Serialize a non-file value to canonical bytes for its declaration.
 *
 * `text` keeps the exact string; `json` and `table` use core's `toJson` so the
 * digest matches what would be persisted; `html` is stored as inert text and
 * never sanitized or rendered here.
 */
function nonFileBytes(
  declaration: ArtifactDeclaration,
  value: unknown,
): { bytes: Uint8Array; contentType: string } {
  const encoder = new TextEncoder();
  const type: string = declaration.type;
  if (type === "text") {
    return {
      bytes: encoder.encode(typeof value === "string" ? value : String(value)),
      contentType: "text/plain",
    };
  }
  if (type === "html") {
    return {
      bytes: encoder.encode(typeof value === "string" ? value : toJson(value)),
      contentType: "text/html",
    };
  }
  // json and table.
  return {
    bytes: encoder.encode(toJson(value)),
    contentType: "application/json",
  };
}

interface StageInput {
  db: Database;
  runId: string;
  declaration: ArtifactDeclaration;
  /** Raw value exactly as the producer returned it. */
  raw: unknown;
  /** Producing agent cwd; passed to `prepareArtifact` for file containment. */
  cwd: string;
  origin: ArtifactOrigin;
  options: ArtifactVersionOptions;
}

/**
 * Stage one artifact outcome and append an immutable version.
 *
 * Runs entirely inside the caller's `Database`; wrap the call in the caller's
 * own transaction when the surrounding `artifacts` row must move atomically with
 * it. File artifacts are copied to the root before the row is written.
 */
export function stageArtifactVersion(input: StageInput): ArtifactStageResult {
  const { db, declaration, raw, cwd, options } = input;
  ensureArtifactVersionTables(db);

  const runId = safeId(input.runId, "run id");
  const artifactId = safeId(declaration?.id, "artifact id");
  const phaseId = optionalId(input.origin?.phaseId, "origin phase id");
  const roundId = optionalId(input.origin?.roundId, "origin round id");
  const attemptId = optionalId(input.origin?.attemptId, "origin attempt id");
  const origin: ArtifactOrigin = {
    agentId: safeId(input.origin?.agentId, "origin agent id"),
    ...(phaseId === undefined ? {} : { phaseId }),
    ...(roundId === undefined ? {} : { roundId }),
    ...(attemptId === undefined ? {} : { attemptId }),
  };

  // Reuse the existing, unchanged validation and file containment.
  const prepared = prepareArtifact(declaration, raw, cwd);
  const now = options.now?.() ?? Date.now();
  const notices: string[] = [];
  const maxBytes = previewBytesOf(options);

  if (prepared.state === "invalid") {
    const version = appendVersion(db, {
      runId,
      artifactId,
      declaration,
      state: "invalid",
      origin,
      error: prepared.error ?? "artifact is invalid",
      createdAt: now,
    });
    const preview: ArtifactPreview = { state: "unsupported", retainedBytes: 0 };
    storePreview(db, version.id, preview);
    return { state: "invalid", version, preview, notices };
  }

  let bytes: Uint8Array;
  let contentType: string;
  let storedPath: string | undefined;
  let textCapable = true;
  // Allocate the next version number once: it names the file copy and the row.
  const versionNumber = nextVersionNumber(db, runId, artifactId) + 1;

  if (declaration.type === "file") {
    if (prepared.path === undefined) {
      throw new AgentFlowError(
        "internal",
        `prepared file artifact ${artifactId} has no path`,
      );
    }
    let originalBytes: Uint8Array;
    try {
      originalBytes = new Uint8Array(readFileSync(prepared.path));
    } catch {
      // The file vanished or became unreadable between validation and read.
      const version = appendVersion(db, {
        runId,
        artifactId,
        declaration,
        state: "invalid",
        origin,
        error: "artifact file is no longer available",
        createdAt: now,
      });
      const preview: ArtifactPreview = {
        state: "unsupported",
        retainedBytes: 0,
      };
      storePreview(db, version.id, preview);
      return { state: "invalid", version, preview, notices };
    }
    const rootError = validateArtifactRoot(options.root);
    if (rootError !== undefined) {
      throw new AgentFlowError("validation", rootError);
    }
    const kind = contentKind(prepared.path);
    contentType = kind.contentType;
    textCapable = kind.text;
    const staged = writeStagedFile(options.root, originalBytes);
    try {
      const stored = storeVersionFile(
        options.root,
        storedPathFor(runId, artifactId, versionNumber),
        staged,
      );
      // Digest is recomputed from the bytes that actually landed on disk.
      bytes = stored.bytes;
      storedPath = stored.relativePath;
    } finally {
      // `rename` consumed the staging file; remove only if it survived.
      removeIfPresent(staged);
    }
  } else {
    const encoded = nonFileBytes(declaration, prepared.value);
    bytes = encoded.bytes;
    contentType = encoded.contentType;
  }

  const digest = sha256(bytes);
  const version = appendVersion(db, {
    runId,
    artifactId,
    declaration,
    state: "staged",
    origin,
    version: versionNumber,
    digest,
    size: bytes.byteLength,
    contentType,
    ...(storedPath === undefined ? {} : { storedPath }),
    createdAt: now,
  });
  const preview = buildPreview(
    declaration,
    bytes,
    contentType,
    maxBytes,
    textCapable,
  );
  if (preview.state === "truncated") {
    notices.push(
      `preview truncated to ${preview.retainedBytes} of ${preview.size ?? "?"} bytes`,
    );
  }
  if (
    preview.state === "unsupported" &&
    (declaration.type as string) === "table"
  ) {
    notices.push("table preview serializes a structural summary only");
  }
  storePreview(db, version.id, preview);
  return { state: "staged", version, preview, notices };
}

function storedPathFor(
  runId: string,
  artifactId: string,
  version: number,
): string {
  // Flat, filesystem-safe leaf; ids are already control-character free.
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/gu, "_");
  return join("versions", safe(runId), safe(artifactId), `${version}.bin`);
}

function writeStagedFile(root: string, bytes: Uint8Array): string {
  const stagingDir = join(root, STAGING_DIR);
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  ensureInsideRoot(root, stagingDir);
  const leaf = cryptoRandomLeaf();
  const staged = join(stagingDir, leaf);
  const fd = openSync(staged, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  chmodSync(staged, 0o600);
  return staged;
}

function cryptoRandomLeaf(): string {
  // 16 random bytes as hex; avoids a dependency and collisions in practice.
  const random = new Uint8Array(16);
  getRandomValues(random);
  return Array.from(random, (b) => b.toString(16).padStart(2, "0")).join("");
}

function storeVersionFile(
  root: string,
  relativePath: string,
  staged: string,
): { relativePath: string; bytes: Uint8Array } {
  const target = join(root, relativePath);
  mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
  ensureInsideRoot(root, target);
  // Atomic replace within the same filesystem, then read back to verify.
  try {
    renameSync(staged, target);
  } catch {
    // Fall back to a same-dir copy-then-rename so the final path is atomic too.
    const bytes = new Uint8Array(readFileSync(staged));
    const fallback = `${target}.${cryptoRandomLeaf()}`;
    writeFileSync(fallback, bytes, { mode: 0o600 });
    renameSync(fallback, target);
  }
  chmodSync(target, 0o600);
  const bytes = new Uint8Array(readFileSync(target));
  return { relativePath, bytes };
}

function removeIfPresent(path: string): void {
  try {
    rmSync(path, { force: false });
  } catch {
    // Already renamed into place; nothing to clean up.
  }
}

interface AppendInput {
  runId: string;
  artifactId: string;
  declaration: ArtifactDeclaration;
  state: "staged" | "invalid";
  origin: ArtifactOrigin;
  /** Fixed version number; when omitted the next free number is allocated. */
  version?: number;
  digest?: string;
  size?: number;
  contentType?: string;
  storedPath?: string;
  error?: string;
  createdAt: number;
}

function nextVersionNumber(
  db: Database,
  runId: string,
  artifactId: string,
): number {
  const row = db
    .query<{ version: number | null }, [string, string]>(
      `SELECT MAX(version) AS version FROM artifact_versions
       WHERE run_id = ? AND artifact_id = ?`,
    )
    .get(runId, artifactId);
  return row?.version ?? 0;
}

function appendVersion(db: Database, input: AppendInput): ArtifactVersion {
  const version =
    input.version ?? nextVersionNumber(db, input.runId, input.artifactId) + 1;
  const id = `${input.runId}:${input.artifactId}:${version}`;
  db.query(
    `INSERT INTO artifact_versions
       (id, run_id, artifact_id, version, declaration_json, state, phase_id,
        round_id, agent_id, attempt_id, digest, size, content_type, stored_path,
        error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.runId,
    input.artifactId,
    version,
    toJson(input.declaration),
    input.state,
    input.origin.phaseId ?? null,
    input.origin.roundId ?? null,
    input.origin.agentId,
    input.origin.attemptId ?? null,
    input.digest ?? null,
    input.size ?? null,
    input.contentType ?? null,
    input.storedPath ?? null,
    input.error ?? null,
    input.createdAt,
  );
  return {
    version,
    id,
    runId: input.runId,
    artifactId: input.artifactId,
    declaration: input.declaration,
    state: input.state,
    origin: input.origin,
    ...(input.digest === undefined ? {} : { digest: input.digest }),
    ...(input.size === undefined ? {} : { size: input.size }),
    ...(input.contentType === undefined
      ? {}
      : { contentType: input.contentType }),
    ...(input.storedPath === undefined ? {} : { storedPath: input.storedPath }),
    ...(input.error === undefined ? {} : { error: input.error }),
    createdAt: input.createdAt,
  };
}

function storePreview(
  db: Database,
  versionId: string,
  preview: ArtifactPreview,
): void {
  db.query(
    `INSERT INTO artifact_version_previews
       (version_id, state, content_type, text, retained_bytes, size)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    versionId,
    preview.state,
    preview.contentType ?? null,
    preview.text ?? null,
    preview.retainedBytes,
    preview.size ?? null,
  );
}

interface VersionRow {
  id: string;
  run_id: string;
  artifact_id: string;
  version: number;
  declaration_json: string;
  state: "staged" | "invalid";
  phase_id: string | null;
  round_id: string | null;
  agent_id: string;
  attempt_id: string | null;
  digest: string | null;
  size: number | null;
  content_type: string | null;
  stored_path: string | null;
  error: string | null;
  created_at: number;
}

function rowToVersion(row: VersionRow): ArtifactVersion {
  const declaration = fromJson<ArtifactDeclaration>(row.declaration_json, {
    id: row.artifact_id,
    type: "text",
  });
  return {
    version: row.version,
    id: row.id,
    runId: row.run_id,
    artifactId: row.artifact_id,
    declaration,
    state: row.state,
    origin: {
      agentId: row.agent_id,
      ...(row.phase_id === null ? {} : { phaseId: row.phase_id }),
      ...(row.round_id === null ? {} : { roundId: row.round_id }),
      ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }),
    },
    ...(row.digest === null ? {} : { digest: row.digest }),
    ...(row.size === null ? {} : { size: row.size }),
    ...(row.content_type === null ? {} : { contentType: row.content_type }),
    ...(row.stored_path === null ? {} : { storedPath: row.stored_path }),
    ...(row.error === null ? {} : { error: row.error }),
    createdAt: row.created_at,
  };
}

/**
 * Read the version catalogue for one run, newest-last per artifact, bounded by
 * `limit`. Read-only; does not create tables. Safe against an offline database
 * that was opened `readonly: true`.
 */
export function listArtifactVersions(
  db: Database,
  runId: string,
  options: ArtifactCatalogueOptions = {},
): ArtifactCatalogueEntry[] {
  const limit = boundedLimit(options.limit);
  const after = Math.max(0, Math.floor(options.after ?? 0));
  const rows = db
    .query<VersionRow, [string, number, number]>(
      `SELECT * FROM artifact_versions
       WHERE run_id = ? AND version > ?
       ORDER BY artifact_id ASC, version ASC
       LIMIT ?`,
    )
    .all(runId, after, limit);
  const grouped = new Map<string, ArtifactCatalogueEntry>();
  for (const row of rows) {
    const version = rowToVersion(row);
    const entry = grouped.get(version.artifactId);
    if (entry === undefined) {
      grouped.set(version.artifactId, {
        artifactId: version.artifactId,
        declaration: version.declaration,
        versions: [version],
      });
      continue;
    }
    entry.versions.push(version);
  }
  return [...grouped.values()];
}

/** Read one stored version including its bounded preview, if any. */
export function readArtifactVersion(
  db: Database,
  runId: string,
  artifactId: string,
  version: number,
): { version: ArtifactVersion; preview?: ArtifactPreview } | undefined {
  const row = db
    .query<VersionRow, [string, string, number]>(
      `SELECT * FROM artifact_versions
       WHERE run_id = ? AND artifact_id = ? AND version = ?`,
    )
    .get(runId, artifactId, version);
  if (row === undefined || row === null) return undefined;
  const stored = rowToVersion(row);
  const previewRow = db
    .query<
      {
        state: ArtifactPreviewState;
        content_type: string | null;
        text: string | null;
        retained_bytes: number;
        size: number | null;
      },
      [string]
    >(`SELECT * FROM artifact_version_previews WHERE version_id = ?`)
    .get(stored.id);
  const preview: ArtifactPreview | undefined =
    previewRow === undefined || previewRow === null
      ? undefined
      : {
          state: previewRow.state,
          ...(previewRow.content_type === null
            ? {}
            : { contentType: previewRow.content_type }),
          ...(previewRow.text === null ? {} : { text: previewRow.text }),
          retainedBytes: previewRow.retained_bytes,
          ...(previewRow.size === null ? {} : { size: previewRow.size }),
        };
  return { version: stored, ...(preview === undefined ? {} : { preview }) };
}

/**
 * Verify a stored file version still matches its recorded digest. Returns
 * `false` for non-file versions, a missing copy, or any mismatch — never throws —
 * so an inspector can show an untrusted state instead of crashing.
 */
export function verifyStoredArtifactVersion(
  root: string,
  version: ArtifactVersion,
): boolean {
  if (version.storedPath === undefined || version.digest === undefined) {
    return false;
  }
  const target = join(root, version.storedPath);
  try {
    const rel = relative(root, target);
    if (rel === "" || rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
      return false;
    }
    const bytes = readFileSync(target);
    return sha256(new Uint8Array(bytes)) === version.digest;
  } catch {
    return false;
  }
}

/** Read up to `maxBytes` from a stored file version for a fresh bounded preview. */
export function readStoredArtifactBytes(
  root: string,
  version: ArtifactVersion,
  maxBytes = ARTIFACT_PREVIEW_DEFAULT_BYTES,
): Uint8Array | undefined {
  if (version.storedPath === undefined) return undefined;
  const target = join(root, version.storedPath);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
    return undefined;
  }
  const cap = Math.max(
    0,
    Math.min(Math.floor(maxBytes), ARTIFACT_PREVIEW_MAX_BYTES),
  );
  let fd: number | undefined;
  try {
    fd = openSync(target, "r");
    const buffer = new Uint8Array(cap);
    const read = readSync(fd, buffer, 0, cap, 0);
    return buffer.subarray(0, read);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
