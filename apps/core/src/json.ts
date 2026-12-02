/** JSON persistence helpers used by the store. */

export function toJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

export function fromJson<T>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Rejects values that cannot make the round trip through JSON persistence.
 * Undefined object members are allowed and disappear on serialization.
 */
export function assertSerializable(
  value: unknown,
  path = "$",
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (value === null) return;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return;
  if (kind === "number") {
    if (!Number.isFinite(value as number)) {
      throw new TypeError(`${path} contains a non-finite number`);
    }
    return;
  }
  if (kind === "undefined") return;
  if (kind === "function" || kind === "symbol" || kind === "bigint") {
    throw new TypeError(`${path} contains a non-serializable ${kind}`);
  }
  if (kind !== "object") {
    throw new TypeError(`${path} is not serializable`);
  }
  const object = value as object;
  if (seen.has(object)) {
    throw new TypeError(`${path} contains a cycle`);
  }
  seen.add(object);
  if (Array.isArray(object)) {
    for (let i = 0; i < object.length; i += 1) {
      assertSerializable(object[i], `${path}[${i}]`, seen);
    }
    seen.delete(object);
    return;
  }
  const prototype = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must be a plain object`);
  }
  for (const [key, entry] of Object.entries(object)) {
    assertSerializable(entry, `${path}.${key}`, seen);
  }
  seen.delete(object);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
