import { CliError, TimeoutError } from "./errors";
import { asSnapshot, isRunTerminal, normalizeEvents } from "./flow";
import { stableStringify } from "./json";
import type { AgentFlowEvent, ClientLike, Writer } from "./types";

export interface WatchRunOptions {
  client: ClientLike;
  runId: string;
  after?: number;
  agentId?: string;
  once?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  write: Writer;
  shouldStop?: () => boolean;
}

export interface WatchResult {
  events: number;
  cursor: number;
  terminal: boolean;
}

export async function watchRun(options: WatchRunOptions): Promise<WatchResult> {
  if (typeof options.client.events !== "function") {
    throw new CliError("the connected core client does not expose events()", {
      code: "RUNTIME",
    });
  }

  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now ?? (() => Date.now());
  const pollMs = Math.max(1, options.pollMs ?? 100);
  const timeoutMs = options.timeoutMs ?? 0;
  const startedAt = now();

  let cursor = options.after ?? 0;
  let emitted = 0;
  const seen = new Set<string>();
  let terminal = false;

  const fetchAndWrite = async (): Promise<number> => {
    const result = await options.client.events!(options.runId, {
      after: cursor,
      ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
    });
    const events = normalizeEvents(result);
    const ordered = orderEvents(events);
    let written = 0;
    for (const event of ordered) {
      const seq = eventSeq(event);
      const key = seq === undefined ? safeKey(event) : `seq:${seq}`;
      if (seq !== undefined && seq <= cursor) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      options.write.write(`${stableStringify(event, true)}\n`);
      emitted += 1;
      written += 1;
      if (seq !== undefined && seq > cursor) cursor = seq;
    }
    return written;
  };

  while (true) {
    if (options.shouldStop?.()) {
      return { events: emitted, cursor, terminal };
    }
    const written = await fetchAndWrite();
    if (options.once) {
      return { events: emitted, cursor, terminal };
    }
    if (options.shouldStop?.()) {
      return { events: emitted, cursor, terminal };
    }

    const snapshot = asSnapshot(await options.client.status(options.runId));
    terminal = isRunTerminal(snapshot);

    if (terminal) {
      // One final read catches events committed alongside the terminal state.
      await fetchAndWrite();
      return { events: emitted, cursor, terminal };
    }

    if (timeoutMs > 0 && now() - startedAt >= timeoutMs) {
      throw new TimeoutError(
        `timed out after ${timeoutMs}ms watching run "${options.runId}"`,
      );
    }
    if (written === 0) {
      const elapsed = now() - startedAt;
      const remaining =
        timeoutMs > 0 ? Math.max(1, timeoutMs - elapsed) : pollMs;
      await sleep(Math.min(pollMs, remaining));
    }
  }
}

function orderEvents(events: AgentFlowEvent[]): AgentFlowEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const aSeq = eventSeq(a.event);
      const bSeq = eventSeq(b.event);
      if (aSeq !== undefined && bSeq !== undefined && aSeq !== bSeq)
        return aSeq - bSeq;
      return a.index - b.index;
    })
    .map((entry) => entry.event);
}

function eventSeq(event: AgentFlowEvent): number | undefined {
  const value = (event as { seq?: unknown }).seq;
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function safeKey(event: unknown): string {
  try {
    return JSON.stringify(event) ?? String(event);
  } catch {
    return String(event);
  }
}
