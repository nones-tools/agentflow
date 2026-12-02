import { isAbsolute, resolve } from "node:path";
import { NotFoundError, UsageError } from "./errors";
import type { ArtifactResult, Writer } from "./types";

export type ArtifactType = "json" | "text" | "file";

export interface NormalizedArtifact {
  type: ArtifactType;
  value: unknown;
}

export interface EmitArtifactOptions {
  stdout: Writer;
  to?: string;
  cwd?: string;
  compact?: boolean;
}

export interface WriteArtifactOptions {
  to: string;
  cwd?: string;
  compact?: boolean;
}

function unwrap(result: unknown): ArtifactResult {
  if (result === undefined || result === null) {
    throw new NotFoundError("artifact output is empty");
  }
  if (typeof result === "string") return { type: "text", value: result };
  if (result instanceof Uint8Array || result instanceof ArrayBuffer) {
    return { type: "file", content: result };
  }
  if (typeof result !== "object") return { value: result };
  const raw = result as ArtifactResult;
  const nested = raw.artifact;
  if (
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    raw.type === undefined &&
    raw.value === undefined &&
    raw.data === undefined &&
    raw.path === undefined &&
    raw.file === undefined &&
    raw.content === undefined
  ) {
    return nested as ArtifactResult;
  }
  return raw;
}

export function artifactType(result: unknown): ArtifactType {
  const artifact = unwrap(result);
  if (
    artifact.type === "json" ||
    artifact.type === "text" ||
    artifact.type === "file"
  ) {
    return artifact.type;
  }
  if (
    artifact.path !== undefined ||
    artifact.file !== undefined ||
    artifact.content !== undefined
  ) {
    return "file";
  }
  if (typeof artifact === "string") return "text";
  return "json";
}

export function artifactValue(result: unknown): unknown {
  const artifact = unwrap(result);
  if (
    artifact.type === "file" ||
    artifact.path !== undefined ||
    artifact.file !== undefined
  ) {
    if (artifact.content !== undefined) return artifact.content;
    return artifact.path ?? artifact.file ?? artifact.value;
  }
  if (artifact.value !== undefined) return artifact.value;
  if (artifact.data !== undefined) return artifact.data;
  return artifact;
}

export function normalizeArtifact(result: unknown): NormalizedArtifact {
  return { type: artifactType(result), value: artifactValue(result) };
}

export async function renderArtifact(
  result: unknown,
  options: { compact?: boolean } = {},
): Promise<string | Uint8Array> {
  const artifact = unwrap(result);
  const type = artifactType(artifact);

  if (type === "json") {
    let value: unknown;
    if (artifact.value !== undefined) value = artifact.value;
    else if (artifact.data !== undefined) value = artifact.data;
    else value = null;
    const text = JSON.stringify(value, null, options.compact ? 0 : 2);
    return `${text === undefined ? "null" : text}\n`;
  }

  if (type === "text") {
    const value = artifact.value ?? artifact.data ?? "";
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return typeof value === "string" ? value : String(value);
  }

  const content = artifact.content;
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (typeof content === "string") return content;

  const path = artifact.path ?? artifact.file;
  const fallback =
    typeof artifact.value === "string" ? artifact.value : undefined;
  const filePath = path ?? fallback;
  if (!filePath) {
    throw new NotFoundError("file artifact has no content or path");
  }
  try {
    return await Bun.file(filePath).bytes();
  } catch (error) {
    if (isNotFound(error)) {
      throw new NotFoundError(`artifact file not found: ${filePath}`);
    }
    throw error;
  }
}

export async function emitArtifact(
  result: unknown,
  options: EmitArtifactOptions,
): Promise<{ writtenTo?: string }> {
  const rendered = await renderArtifact(result, { compact: options.compact });
  if (options.to !== undefined && options.to !== "-") {
    const writtenTo = await writeArtifactToPath(rendered, {
      to: options.to,
      cwd: options.cwd,
    });
    return { writtenTo };
  }
  options.stdout.write(rendered);
  return {};
}

export async function writeArtifactToPath(
  rendered: string | Uint8Array,
  options: WriteArtifactOptions,
): Promise<string> {
  if (options.to.includes("\0")) {
    throw new UsageError("artifact destination contains a NUL byte");
  }
  const cwd = options.cwd ?? process.cwd();
  const destination = isAbsolute(options.to)
    ? options.to
    : resolve(cwd, options.to);
  await Bun.write(destination, rendered, { createPath: false });
  return destination;
}

export function artifactBytes(rendered: string | Uint8Array): Uint8Array {
  return typeof rendered === "string"
    ? new TextEncoder().encode(rendered)
    : rendered;
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}
