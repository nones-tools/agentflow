import type { Writer } from "./types";

/**
 * Sort object keys recursively so command output does not depend on the order
 * a daemon or adapter happened to build an object. Arrays keep their order.
 */
export function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    if (value instanceof Uint8Array || value instanceof ArrayBuffer)
      return value;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      result[key] = stableValue((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

export function stableStringify(value: unknown, compact = false): string {
  const text = JSON.stringify(stableValue(value), null, compact ? 0 : 2);
  return text === undefined ? "null" : text;
}

export function writeJson(
  writer: Writer,
  value: unknown,
  compact = false,
): void {
  writer.write(`${stableStringify(value, compact)}\n`);
}

export function writeJsonLine(writer: Writer, value: unknown): void {
  writer.write(`${stableStringify(value, true)}\n`);
}
