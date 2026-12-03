const HANDLER_NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function fail(path: string, message: string): never {
  throw new TypeError(`${path}: ${message}`);
}

export function expectRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(path, "must be a plain object");
  }
  return value;
}

export function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      fail(`${path}.${key}`, "is not a recognized field");
    }
  }
}

export function expectString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    fail(path, "must be a string");
  }
  if (value.trim().length === 0) {
    fail(path, "must not be empty");
  }
  return value;
}

export function expectOptionalString(
  value: unknown,
  path: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectString(value, path);
}

/**
 * Engine-facing ID accepted by core `assertId`: non-empty, at most 256
 * characters and no control characters.
 */
export function expectEngineId(value: unknown, path: string): string {
  const id = expectString(value, path);
  if (id.length > 256) {
    fail(path, "must be at most 256 characters");
  }
  if (/[\u0000-\u001f\u007f]/.test(id)) {
    fail(path, "must not contain control characters");
  }
  return id;
}

/**
 * A registered handler name. This is deliberately not executable text: no
 * whitespace, path separators or shell metacharacters are accepted.
 */
export function expectHandlerName(value: unknown, path: string): string {
  const name = expectString(value, path);
  if (!HANDLER_NAME_SHAPE.test(name)) {
    fail(
      path,
      "must be a registered handler name with letters, digits, '.', '_', ':' or '-'",
    );
  }
  return name;
}

export function expectHandlerVersion(value: unknown, path: string): string {
  const version = expectString(value, path);
  if (version.length > 256) {
    fail(path, "must be at most 256 characters");
  }
  if (/[\u0000-\u001f\u007f]/.test(version)) {
    fail(path, "must not contain control characters");
  }
  return version;
}
