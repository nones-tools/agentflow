export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return result.length > 0 ? result : undefined;
}

/**
 * Incremental splitter for newline-delimited JSON. It keeps an incomplete
 * trailing line buffered so a chunk boundary never loses or merges an event.
 */
export class JsonLineSplitter {
  private buffer = "";

  push(chunk: string): JsonRecord[] {
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024)
      throw new Error("Codex event exceeds the JSONL limit");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return this.parse(lines);
  }

  flush(): JsonRecord[] {
    const rest = this.buffer;
    this.buffer = "";
    return rest.trim() ? this.parse([rest]) : [];
  }

  private parse(lines: readonly string[]): JsonRecord[] {
    const records: JsonRecord[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Non-JSON banner lines are ignored; structured events are the only
        // contract this adapter consumes.
        continue;
      }
      if (isRecord(parsed)) records.push(parsed);
    }
    return records;
  }
}

/**
 * Bounded, single-line diagnostic text. Raw native logs and stack traces can
 * carry secrets or noisy tool output, so only a short sanitized excerpt is
 * ever kept.
 */
export function boundedDiagnostic(text: string, max = 400): string | undefined {
  const collapsed = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!collapsed) return undefined;
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`;
}

/** Read a stream to the end as UTF-8 text. Tolerates null streams. */
export async function readStream(
  stream: ReadableStream<Uint8Array> | null,
): Promise<string> {
  if (!stream) return "";
  return new Response(stream).text();
}
