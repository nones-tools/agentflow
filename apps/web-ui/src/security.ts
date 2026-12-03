/**
 * Loopback-only request guard and bounded query helpers.
 *
 * The console is a local read-only inspector. A browser request may not choose
 * a workspace, filesystem path, command, config or module; those come from the
 * process that started the server. These checks keep a loopback listener from
 * becoming a cross-origin read surface for any other local page.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export type RequestGuard =
  { ok: true } | { ok: false; status: number; error: string };

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(normalizeHostname(hostname));
}

function normalizeHostname(hostname: string): string {
  const normalized = hostname.trim().toLowerCase();
  // WHATWG URL exposes an IPv6 hostname with brackets; the Host header and the
  // literal socket address may omit them. Compare the same unbracketed form.
  return normalized.startsWith("[") && normalized.endsWith("]")
    ? normalized.slice(1, -1)
    : normalized;
}

/**
 * Validate the Host header against the actual listener port. A missing port is
 * only valid on the default HTTP port; accepting `localhost` without a port on
 * an arbitrary port would widen the DNS-rebinding surface.
 */
export function isAllowedHost(value: string | null, port: number): boolean {
  if (value === null || value.trim() === "") return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${value}`);
  } catch {
    return false;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }
  if (!isLoopbackHostname(parsed.hostname)) return false;
  const expected = port === 80 ? "" : String(port);
  return parsed.port === expected;
}

/** Origin must be the exact same loopback HTTP origin as the validated Host. */
export function isAllowedOrigin(
  value: string | null,
  hostHeader: string | null,
  port: number,
): boolean {
  if (value === null) return true;
  if (value === "null") return false;
  let origin: URL;
  let host: URL;
  try {
    origin = new URL(value);
    host = new URL(`http://${hostHeader ?? ""}`);
  } catch {
    return false;
  }
  if (origin.protocol !== "http:") return false;
  if (origin.username !== "" || origin.password !== "") return false;
  if (!isLoopbackHostname(origin.hostname)) return false;
  // Compare against the actual Host the browser sent, not just any loopback
  // name on the same port. This blocks a DNS-rebinding style origin mix-up.
  if (normalizeHostname(origin.hostname) !== normalizeHostname(host.hostname))
    return false;
  const expected = port === 80 ? "" : String(port);
  return origin.port === expected && host.port === expected;
}

export function checkRequest(request: Request, port: number): RequestGuard {
  const hostHeader = request.headers.get("host");
  if (!isAllowedHost(hostHeader, port)) {
    return { ok: false, status: 403, error: "forbidden host" };
  }
  if (!isAllowedOrigin(request.headers.get("origin"), hostHeader, port)) {
    return { ok: false, status: 403, error: "cross-origin request rejected" };
  }
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return { ok: false, status: 403, error: "cross-site request rejected" };
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return {
      ok: false,
      status: 405,
      error: "read-only server: only GET and HEAD are supported",
    };
  }
  return { ok: true };
}

/** Parse and bound a numeric query value. Invalid input is a client error. */
export function boundedQuery(
  url: URL,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return defaultValue;
  if (!/^(0|[1-9][0-9]*)$/.test(raw))
    throw new QueryError(`${name} must be a non-negative integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new QueryError(`${name} must be between ${min} and ${max}`);
  return parsed;
}

export class QueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueryError";
  }
}

const TOKEN_PATTERNS: readonly [RegExp, string][] = [
  [/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[redacted]"],
  [
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd)\s*[=:]\s*)[^\s,;]+/gi,
    "$1[redacted]",
  ],
  [/\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{10,}\b/g, "[redacted]"],
  [/(\bhttps?:\/\/)[^/\s@]+@/gi, "$1[redacted]@"],
];

/** Replace obvious credentials inside one free-form string. */
export function redactStringSecrets(value: string): string {
  let text = value;
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

/**
 * Recursively scrub credential-looking strings from an already bounded value.
 * Structural key redaction is done by Core's `redactValue`; this closes the
 * common value-level gap such as credentials embedded in an endpoint URL.
 */
export function scrubValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") return redactStringSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return value;
  if (seen.has(value)) return "[truncated: cycle]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => scrubValue(entry, depth + 1, seen));
    }
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = scrubValue(entry, depth + 1, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

/**
 * One-line, bounded, token-redacted error text. Error messages are the only
 * free-form strings this server returns, so they get the same treatment as
 * persisted diagnostics.
 */
export function safeError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : "request failed";
  let text = raw.replace(/\s+/g, " ").trim();
  text = redactStringSecrets(text);
  if (text === "") return "request failed";
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

export function contentTypeFor(path: string): string {
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  switch (extension) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".map":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}
