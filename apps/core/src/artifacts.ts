import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { AgentFlowError } from "./errors";
import { fromJson, toJson } from "./json";
import { validateJsonSchema } from "./schema";
import type {
  ArtifactDeclaration,
  ArtifactOutput,
  ArtifactState,
} from "./types";
import type { Store } from "./store";

export interface PreparedArtifact {
  state: Extract<ArtifactState, "staged" | "invalid">;
  value?: unknown;
  path?: string;
  error?: string;
}

/**
 * Validates one produced artifact against its declaration.
 *
 * File paths are resolved relative to the producing agent's cwd. Both lexical
 * traversal and symlink escape are rejected by comparing the real path against
 * the real cwd.
 */
export function prepareArtifact(
  declaration: ArtifactDeclaration,
  raw: unknown,
  cwd: string,
): PreparedArtifact {
  if (declaration.type === "file") {
    return prepareFileArtifact(declaration, raw, cwd);
  }
  if (declaration.type === "json") {
    let value = raw;
    if (typeof raw === "string") {
      try {
        value = JSON.parse(raw);
      } catch {
        return { state: "invalid", error: "artifact is not valid JSON" };
      }
    }
    if (declaration.schema !== undefined) {
      const errors = validateJsonSchema(value, declaration.schema);
      if (errors.length > 0) {
        return { state: "invalid", error: errors.join("; ") };
      }
    }
    return { state: "staged", value };
  }

  if (typeof raw !== "string") {
    return { state: "invalid", error: "text artifact must be a string" };
  }
  if (declaration.schema !== undefined) {
    const errors = validateJsonSchema(raw, declaration.schema);
    if (errors.length > 0) {
      return { state: "invalid", error: errors.join("; ") };
    }
  }
  return { state: "staged", value: raw };
}

function prepareFileArtifact(
  declaration: ArtifactDeclaration,
  raw: unknown,
  cwd: string,
): PreparedArtifact {
  let requested: string;
  if (typeof raw === "string") {
    requested = raw;
  } else if (
    raw !== null &&
    typeof raw === "object" &&
    typeof (raw as { path?: unknown }).path === "string"
  ) {
    requested = (raw as { path: string }).path;
  } else {
    return { state: "invalid", error: "file artifact must be a path string" };
  }

  let root: string;
  try {
    root = realpathSync(resolve(cwd));
    if (!statSync(root).isDirectory()) {
      return { state: "invalid", error: "agent cwd is not a directory" };
    }
  } catch {
    return { state: "invalid", error: "agent cwd does not exist" };
  }

  const candidate = isAbsolute(requested)
    ? resolve(requested)
    : resolve(root, requested);
  if (!isInside(root, candidate)) {
    return {
      state: "invalid",
      error: `artifact path escapes agent cwd: ${requested}`,
    };
  }

  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return { state: "invalid", error: `artifact file not found: ${requested}` };
  }
  if (!isInside(root, real)) {
    return {
      state: "invalid",
      error: `artifact path escapes agent cwd through a symlink: ${requested}`,
    };
  }
  try {
    if (!statSync(real).isFile()) {
      return {
        state: "invalid",
        error: `artifact is not a file: ${requested}`,
      };
    }
  } catch {
    return { state: "invalid", error: `artifact file not found: ${requested}` };
  }

  // `schema` is meaningful for json/text payloads. File declarations carry the
  // path plus the file itself and are intentionally not parsed by core.
  void declaration;
  return { state: "staged", value: { path: real }, path: real };
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`));
}

/** Re-validates and returns a staged artifact for CLI output. */
export function readArtifactOutput(
  store: Store,
  runId: string,
  artifactId: string,
): ArtifactOutput {
  const row = store.getArtifactRow(runId, artifactId);
  if (row === undefined) {
    throw new AgentFlowError(
      "artifact_missing",
      `artifact ${artifactId} is not declared for run ${runId}`,
    );
  }
  const declaration = fromJson<ArtifactDeclaration>(row.declaration_json, {
    id: artifactId,
    type: "text",
  });
  if (row.state !== "staged") {
    throw new AgentFlowError(
      row.state === "invalid" ? "artifact_invalid" : "artifact_missing",
      row.error ?? `artifact ${artifactId} is ${row.state}`,
      { artifactId, state: row.state },
    );
  }

  if (declaration.type === "file") {
    if (row.path === null) {
      throw new AgentFlowError(
        "artifact_invalid",
        `artifact ${artifactId} has no resolved path`,
      );
    }
    try {
      const real = realpathSync(row.path);
      if (real !== row.path || !statSync(real).isFile()) {
        throw new Error("path changed");
      }
    } catch {
      throw new AgentFlowError(
        "artifact_invalid",
        `artifact file is no longer available: ${artifactId}`,
      );
    }
    return {
      id: artifactId,
      type: declaration.type,
      required: declaration.required === true,
      state: row.state,
      value: { path: row.path },
      path: row.path,
    };
  }

  const value = fromJson<unknown>(row.value_json, null);
  return {
    id: artifactId,
    type: declaration.type,
    required: declaration.required === true,
    state: row.state,
    value,
  };
}

export function stagedValueJson(value: unknown): string {
  return toJson(value);
}

/** Returns a human-readable reason for required-artifact failures. */
export function requiredArtifactFailure(
  store: Store,
  runId: string,
): string | undefined {
  for (const row of store.getArtifactRows(runId)) {
    const declaration = fromJson<ArtifactDeclaration>(row.declaration_json, {
      id: row.id,
      type: "text",
    });
    if (declaration.required !== true) continue;
    if (row.state !== "staged") {
      return `required artifact ${row.id} is ${row.state}${row.error === null ? "" : `: ${row.error}`}`;
    }
  }
  return undefined;
}
