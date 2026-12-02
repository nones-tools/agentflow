import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Store } from "../src/store";
import {
  ARTIFACT_PREVIEW_DEFAULT_BYTES,
  ARTIFACT_PREVIEW_MAX_BYTES,
  ensureArtifactVersionTables,
  listArtifactVersions,
  readArtifactVersion,
  readStoredArtifactBytes,
  stageArtifactVersion,
  validateArtifactRoot,
  verifyStoredArtifactVersion,
} from "../src/artifact-history";
import type { ArtifactDeclaration } from "../src/types";
import { removeDir, tempStateDir } from "./harness";

const ORIGIN = {
  phaseId: "phase-1",
  roundId: "round-2",
  agentId: "agent-a",
  attemptId: "attempt-7",
} as const;

const dirs: string[] = [];

/** A synthetic run: private state dir with an owner-only artifact root and cwd. */
function fixture(): {
  store: Store;
  db: Database;
  dbPath: string;
  root: string;
  cwd: string;
} {
  const dir = tempStateDir("agentflow-artifacts-");
  dirs.push(dir);
  const dbPath = join(dir, "state.db");
  const store = new Store(dbPath);
  const db = (store as unknown as { db: Database }).db;
  const root = join(dir, "artifacts");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const cwd = join(dir, "work");
  mkdirSync(cwd, { recursive: true });
  return { store, db, dbPath, root, cwd };
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function textDeclaration(
  overrides: Partial<ArtifactDeclaration> = {},
): ArtifactDeclaration {
  return { id: "report", type: "text", ...overrides };
}

afterEach(() => {
  while (dirs.length > 0) removeDir(dirs.pop()!);
});

describe("stageArtifactVersion", () => {
  test("records text stages as chained versions with origin and verified digest", () => {
    const { db, root, cwd } = fixture();

    const first = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: textDeclaration(),
      raw: "first body",
      cwd,
      origin: ORIGIN,
      options: { root, now: () => 1_000 },
    });
    const second = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: textDeclaration(),
      raw: "second body",
      cwd,
      origin: { ...ORIGIN, agentId: "agent-b", attemptId: "attempt-8" },
      options: { root, now: () => 2_000 },
    });

    expect(first.state).toBe("staged");
    expect(first.version.version).toBe(1);
    expect(second.version.version).toBe(2);
    expect(second.version.origin.agentId).toBe("agent-b");
    expect(second.version.origin.attemptId).toBe("attempt-8");
    expect(first.version.origin.phaseId).toBe("phase-1");
    expect(first.version.origin.roundId).toBe("round-2");
    // Digest is the SHA-256 of the exact bytes, never a caller-supplied value.
    expect(first.version.digest).toBe(sha256("first body"));
    expect(second.version.digest).toBe(sha256("second body"));

    const catalogue = listArtifactVersions(db, "run-1");
    expect(catalogue).toHaveLength(1);
    expect(catalogue[0]!.artifactId).toBe("report");
    expect(catalogue[0]!.versions.map((v) => v.version)).toEqual([1, 2]);
  });

  test("copies a file artifact into the private root and verifies the stored bytes", () => {
    const { db, root, cwd } = fixture();
    const source = join(cwd, "data.json");
    writeFileSync(source, JSON.stringify({ hello: "world" }));

    const result = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: { id: "payload", type: "file" },
      raw: { path: "data.json" },
      cwd,
      origin: ORIGIN,
      options: { root },
    });

    expect(result.state).toBe("staged");
    expect(result.version.contentType).toBe("application/json");
    expect(result.version.storedPath).toBeDefined();
    // The copy lives under the root, never at the original path.
    const stored = join(root, result.version.storedPath!);
    expect(existsSync(stored)).toBe(true);
    expect(stored.startsWith(root)).toBe(true);
    const storedBytes = readFileSync(stored);
    expect(result.version.digest).toBe(sha256(storedBytes));
    expect(result.version.size).toBe(storedBytes.byteLength);

    // A later version must not overwrite the earlier copy.
    writeFileSync(source, JSON.stringify({ hello: "again" }));
    const second = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: { id: "payload", type: "file" },
      raw: { path: "data.json" },
      cwd,
      origin: ORIGIN,
      options: { root },
    });
    expect(second.version.storedPath).not.toBe(result.version.storedPath);
    expect(readFileSync(join(root, result.version.storedPath!))).toEqual(
      storedBytes,
    );

    // The digests verify independently and detect no tampering.
    expect(verifyStoredArtifactVersion(root, result.version)).toBe(true);
    expect(verifyStoredArtifactVersion(root, second.version)).toBe(true);

    // Staging leaves no orphan behind.
    const staging = join(root, ".staging");
    expect(readdirSync(staging)).toHaveLength(0);
  });

  test("rejects a root that is not owner-only", () => {
    const { db, root, cwd } = fixture();
    chmodSync(root, 0o755);
    try {
      expect(validateArtifactRoot(root)).toBeDefined();
      const source = join(cwd, "a.txt");
      writeFileSync(source, "secret");
      expect(() =>
        stageArtifactVersion({
          db,
          runId: "run-1",
          declaration: { id: "f", type: "file" },
          raw: { path: "a.txt" },
          cwd,
          origin: ORIGIN,
          options: { root },
        }),
      ).toThrow(/owner-only/);
      // Nothing was recorded for a rejected root.
      expect(listArtifactVersions(db, "run-1")).toHaveLength(0);
    } finally {
      chmodSync(root, 0o700);
    }
  });

  test("rejects a symlinked root", () => {
    const { root } = fixture();
    const link = `${root}-link`;
    symlinkSync(root, link);
    try {
      expect(validateArtifactRoot(link)).toMatch(/symlink/);
    } finally {
      rmSync(link, { force: true });
    }
  });

  test("records invalid output as an explicit version without storing bytes", () => {
    const { db, root, cwd } = fixture();
    const result = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: textDeclaration({ schema: { type: "number" } }),
      raw: "not a number",
      cwd,
      origin: ORIGIN,
      options: { root },
    });
    expect(result.state).toBe("invalid");
    expect(result.version.state).toBe("invalid");
    expect(result.version.digest).toBeUndefined();
    expect(result.version.error).toBeDefined();
    expect(result.preview.state).toBe("unsupported");

    // The invalid version still participates in the catalogue for the inspector.
    const read = readArtifactVersion(db, "run-1", "report", 1);
    expect(read?.version.state).toBe("invalid");
    expect(read?.version.error).toBeDefined();
  });

  test("bounds a large preview and reports truncation without splitting UTF-8", () => {
    const { db, root, cwd } = fixture();
    // A multi-byte body far larger than the cap.
    const body = "é".repeat(ARTIFACT_PREVIEW_DEFAULT_BYTES);
    const result = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: textDeclaration(),
      raw: body,
      cwd,
      origin: ORIGIN,
      options: { root },
    });

    expect(result.preview.state).toBe("truncated");
    expect(result.preview.retainedBytes).toBeLessThanOrEqual(
      ARTIFACT_PREVIEW_DEFAULT_BYTES,
    );
    expect(Buffer.byteLength(result.preview.text!, "utf8")).toBe(
      result.preview.retainedBytes,
    );
    // No replacement characters leaked from a mid-codepoint cut.
    expect(result.preview.text!).not.toContain("\uFFFD");
    expect(result.preview.size).toBe(Buffer.byteLength(body, "utf8"));
    expect(result.notices.some((n) => n.includes("truncated"))).toBe(true);
  });

  test("caps the requested preview at the hard maximum", () => {
    const { db, root, cwd } = fixture();
    const body = "x".repeat(ARTIFACT_PREVIEW_MAX_BYTES * 2);
    const result = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: textDeclaration(),
      raw: body,
      cwd,
      origin: ORIGIN,
      options: { root, previewBytes: 10 * 1024 * 1024 },
    });
    expect(result.preview.retainedBytes).toBe(ARTIFACT_PREVIEW_MAX_BYTES);
  });

  test("stores HTML as inert text, never as markup-bearing bytes", () => {
    const { db, root, cwd } = fixture();
    const html = "<script>alert(1)</script>";
    const declaration = {
      id: "page",
      type: "html",
    } as unknown as ArtifactDeclaration;
    const result = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration,
      raw: html,
      cwd,
      origin: ORIGIN,
      options: { root },
    });
    expect(result.state).toBe("staged");
    // The preview carries the original characters verbatim as data; the core
    // never executes or sanitizes them, and the caller must not inject it.
    expect(result.preview.text).toBe(html);
    expect(result.preview.contentType).toBe("text/html");
  });

  test("reads stored file bytes back through the bounded reader", () => {
    const { db, root, cwd } = fixture();
    const source = join(cwd, "big.txt");
    writeFileSync(source, "a".repeat(ARTIFACT_PREVIEW_MAX_BYTES * 4));
    const result = stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: { id: "big", type: "file" },
      raw: { path: "big.txt" },
      cwd,
      origin: ORIGIN,
      options: { root },
    });
    const bytes = readStoredArtifactBytes(root, result.version, 128);
    expect(bytes).toBeDefined();
    expect(bytes!.byteLength).toBe(128);
  });
});

describe("artifact version catalogue (offline inspection)", () => {
  test("ensuring the additive tables is idempotent", () => {
    const { db } = fixture();
    expect(() => {
      ensureArtifactVersionTables(db);
      ensureArtifactVersionTables(db);
    }).not.toThrow();
  });

  test("a read-only connection can list and read versions without writing", () => {
    const { db, dbPath, root, cwd } = fixture();
    stageArtifactVersion({
      db,
      runId: "run-1",
      declaration: textDeclaration(),
      raw: "persisted",
      cwd,
      origin: ORIGIN,
      options: { root },
    });

    // Fold the WAL and reopen the same file read-only, like an offline inspector.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const readOnly = new Database(dbPath, { readonly: true });
    try {
      const catalogue = listArtifactVersions(readOnly, "run-1", { limit: 10 });
      expect(catalogue[0]!.versions[0]!.version).toBe(1);
      const one = readArtifactVersion(readOnly, "run-1", "report", 1);
      expect(one?.preview?.text).toBe("persisted");
    } finally {
      readOnly.close();
    }
  });

  test("bounds the catalogue page and continues from a keyset cursor", () => {
    const { db, root, cwd } = fixture();
    for (let i = 0; i < 5; i += 1) {
      stageArtifactVersion({
        db,
        runId: "run-1",
        declaration: textDeclaration(),
        raw: `v${i}`,
        cwd,
        origin: ORIGIN,
        options: { root },
      });
    }
    const firstPage = listArtifactVersions(db, "run-1", { limit: 2 });
    expect(firstPage[0]!.versions.map((v) => v.version)).toEqual([1, 2]);
    const lastSeen = firstPage[0]!.versions.at(-1)!.version;
    const nextPage = listArtifactVersions(db, "run-1", {
      after: lastSeen,
      limit: 10,
    });
    expect(nextPage[0]!.versions.map((v) => v.version)).toEqual([3, 4, 5]);
  });
});
