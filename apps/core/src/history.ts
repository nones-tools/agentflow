/**
 * Provider-neutral durable history capability.
 *
 * A provider adapter that can read visible conversation history publishes an
 * optional `history` capability. This module turns that capability into
 * bounded, redacted, upserted records in the owner-only store, so an offline
 * inspector can render the newest safe view without the provider being up.
 *
 * Boundaries:
 * - the engine and the inspector own their own files; this module only exposes
 *   small functions they can call (see the glue steps at the end of its tests);
 * - nothing here sends a prompt, so reconciling history never causes work;
 * - raw tool arguments, tool output, provider headers and private reasoning are
 *   never persisted; every loss is recorded as an explicit omission/redaction
 *   state so missing data never looks like success;
 * - the provider's message/part ids and reported cursor are the durable
 *   identity, so a replayed page or a duplicate SSE event upserts instead of
 *   double-counting usage;
 * - a provider failure is never stored as an empty transcript.
 */

import type { Database } from "bun:sqlite";
import { AgentFlowError } from "./errors";
import { fromJson, isPlainObject, toJson } from "./json";
import type { Store } from "./store";

/** Default records per page; the hard maximum keeps IPC pages bounded. */
export const HISTORY_DEFAULT_PAGE_SIZE = 100;
export const HISTORY_MAX_PAGE_SIZE = 500;
/** Default record budget for a single persisted history. */
export const HISTORY_DEFAULT_MAX_RECORDS = 500;
/** Default retained characters of one message or part text. */
export const HISTORY_DEFAULT_MAX_TEXT = 4_000;
/** Default retained parts of one message. */
export const HISTORY_DEFAULT_MAX_PARTS = 100;

/**
 * State of any bounded or unavailable value. `unknown` means the provider did
 * not report it (never a manufactured zero); `unsupported` means this build has
 * no mapping for it, `disabled` that collection was turned off deliberately.
 */
export type HistoryState =
  | "complete"
  | "truncated"
  | "omitted"
  | "redacted"
  | "disabled"
  | "unsupported"
  | "unknown";

export type HistoryRole = "assistant" | "user" | "unknown";

/** Token counters under the provider's actual semantics; absent means unknown. */
export interface HistoryUsage {
  input?: number;
  output?: number;
  cachedInput?: number;
  cacheWrite?: number;
  /** Reported by some providers; kept separate from `output` and never summed into it. */
  reasoning?: number;
}

export interface HistoryPart {
  /** Stable provider part id. */
  id: string;
  kind: "text" | "tool" | "reasoning" | "unknown";
  /** Bounded safe token for the raw provider type. */
  type?: string;
  state: HistoryState;
  /** Bounded visible text for `kind: "text"`; absent for every other kind. */
  text?: string;
  /** Provider-reported or normalized visible length. */
  length?: number;
  /** Safe tool name/status tokens; never arguments, output or error text. */
  name?: string;
  status?: string;
  timeStart?: number;
  timeEnd?: number;
}

/** One normalized provider message as persisted. */
export interface HistoryRecord {
  providerMessageId: string;
  role: HistoryRole;
  providerSessionId?: string;
  parentMessageId?: string;
  /** Model that answered this message, when the provider reported one. */
  model?: { providerID: string; id: string };
  createdAt?: number;
  completedAt?: number;
  usage?: HistoryUsage;
  usageState: "complete" | "partial" | "unknown";
  /** Counter names the provider reported that this mapping does not count. */
  unmappedCounters: string[];
  /** Visible text of the message, bounded. */
  text: string;
  textState: HistoryState;
  parts: HistoryPart[];
  /** Explicit redactions/omissions for this message. */
  omissions: string[];
  /** Opaque durable provider cursor at which this record was last observed. */
  cursor?: string;
}

/** One normalized history page handed to the store. */
export interface HistoryIngestInput {
  provider: string;
  providerSessionId: string;
  /** Position in a paged walk: `cursor` is the request cursor, `nextCursor` the answer. */
  cursor?: string;
  nextCursor?: string;
  /** Explicit capture time; defaults to the store clock. */
  capturedAt?: number;
  /** `false` when the provider returned a bare list without paging metadata. */
  paging: "complete" | "unknown" | "unsupported";
  records: readonly HistoryRecord[];
  /** Provider failure message; when set nothing is written and the status is `error`. */
  error?: string;
  /** Non-fatal notice stored on the snapshot without changing its status. */
  notice?: string;
}

export interface HistoryIngestResult {
  providerSessionId: string;
  /** Records newly inserted. */
  inserted: number;
  /** Records whose content changed in place (same provider message id). */
  updated: number;
  /** Records that already existed with identical content; replays land here. */
  unchanged: number;
  /** Records whose identity could not be persisted safely. */
  rejected: number;
  /** Records evicted to stay inside the record budget or the page bound. */
  pruned: number;
  /** Cursor to request next; absent when the walk is finished or paging is unsupported. */
  nextCursor?: string;
  paging: "complete" | "unknown" | "unsupported";
  capturedAt: number;
  /** Newest safe usage after this page. */
  usage: HistoryUsage & {
    attempts: number;
    state: "complete" | "partial" | "unknown";
  };
  /** The stored view is a bounded suffix or paging is not complete. */
  truncated: boolean;
}

/** Newest safe view an offline inspector may render. */
export interface HistorySnapshot {
  provider: string;
  providerSessionId: string;
  /** Cursor recorded for the most recent page. */
  cursor?: string;
  capturedAt: number;
  /**
   * `empty` means a successful read returned no messages; `error` means the last
   * read failed and the records are only the last known state.
   */
  status: "ok" | "empty" | "error";
  /** Stored notice or the safe summary of the last failure. */
  error?: string;
  /** Whether this view is only a bounded part of the provider history. */
  truncated: boolean;
  total: number;
  records: HistoryRecord[];
  usage: HistoryUsage & {
    attempts: number;
    state: "complete" | "partial" | "unknown";
  };
  createdAt: number;
  updatedAt: number;
}

/** A keyset page of stored records for read-only inspection. */
export interface HistoryPage {
  records: HistoryRecord[];
  /** Pass as `after` to continue; absent when the page is the last one. */
  nextCursor?: number;
  highWater: number;
}

export interface HistoryStoreOptions {
  maxRecords?: number;
  maxPageSize?: number;
  maxTextLength?: number;
  maxParts?: number;
  /** Provider notice/error text is stored only as a bounded safe summary. */
  maxErrorLength?: number;
  /** Clock for capture times; defaults to `Date.now`. */
  now?: () => number;
}

const MAX_ID_LENGTH = 256;
const MAX_SAFE_TOKEN = 120;
const MAX_OMISSIONS = 32;
const USAGE_KEYS = [
  "input",
  "output",
  "cachedInput",
  "cacheWrite",
  "reasoning",
] as const;
/** Provider-native aliases for a stable part id. */
const PART_ID_KEYS = ["id", "partID", "partId", "callID", "callId"] as const;

function safeToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  return trimmed.length <= MAX_SAFE_TOKEN
    ? trimmed
    : trimmed.slice(0, MAX_SAFE_TOKEN);
}

function safeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_ID_LENGTH) return undefined;
  // Control characters make keyset paging and projection logs ambiguous.
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

function isPaging(
  value: unknown,
): value is "complete" | "unknown" | "unsupported" {
  return value === "complete" || value === "unknown" || value === "unsupported";
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function counter(value: unknown): number | undefined {
  const parsed = finiteNonNegative(value);
  return parsed === undefined ? undefined : Math.floor(parsed);
}

function safeErrorSummary(
  error: string | undefined,
  max: number,
): string | undefined {
  if (error === undefined) return undefined;
  // Only the message text is kept and it stays short, because providers may echo
  // credentials or resolved references inside error payloads.
  const flat = error.replace(/\s+/gu, " ").trim();
  if (flat === "") return "provider history read failed";
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

function boundText(
  value: string,
  maxLength: number,
): { text: string; state: HistoryState } {
  if (value.trim() === "") return { text: "", state: "omitted" };
  if (maxLength <= 0) return { text: "", state: "truncated" };
  if (value.length <= maxLength) return { text: value, state: "complete" };
  return { text: value.slice(0, maxLength), state: "truncated" };
}

/** Normalize one message's counters or report explicitly that nothing is known. */
export function normalizeHistoryUsage(
  value: unknown,
  unmappedCounters: readonly string[] = [],
): Pick<HistoryRecord, "usage" | "usageState" | "unmappedCounters"> {
  const source = isPlainObject(value) ? value : undefined;
  const reported: HistoryUsage = {};
  for (const key of USAGE_KEYS) {
    const parsed = counter(source?.[key]);
    if (parsed !== undefined) reported[key] = parsed;
  }
  const known = Object.keys(reported).length;
  const unmapped = [...new Set(unmappedCounters)]
    .map((key) => safeToken(key))
    .filter((key): key is string => key !== undefined)
    .slice(0, 64);
  // A reported counter this mapping ignores makes the attempt explicitly partial.
  return {
    ...(known === 0 ? {} : { usage: reported }),
    usageState:
      known === 0 ? "unknown" : unmapped.length > 0 ? "partial" : "complete",
    unmappedCounters: unmapped,
  };
}

/**
 * Validate and bound a record supplied by a capability. Anything without safe
 * provider identity is rejected: it could not be upserted without inventing an
 * id, and a synthesized id would let a later page double-count its usage.
 */
export function normalizeHistoryRecord(
  input: HistoryRecord,
  options: Pick<HistoryStoreOptions, "maxTextLength" | "maxParts"> = {},
): HistoryRecord | undefined {
  if (!isPlainObject(input)) return undefined;
  const messageId = safeId(input.providerMessageId);
  if (!messageId) return undefined;
  const providerMessageId: string = messageId;
  const role = input.role;
  if (role !== "assistant" && role !== "user" && role !== "unknown")
    return undefined;

  const maxText = Math.max(
    0,
    Math.floor(options.maxTextLength ?? HISTORY_DEFAULT_MAX_TEXT),
  );
  const maxParts = Math.max(
    1,
    Math.floor(options.maxParts ?? HISTORY_DEFAULT_MAX_PARTS),
  );
  const text = boundText(
    typeof input.text === "string" ? input.text : "",
    maxText,
  );

  const parts: HistoryPart[] = [];
  const partIds = new Set<string>();
  // Caps on what one provider message may contribute to the stored record.
  const rawParts = Array.isArray(input.parts) ? input.parts : [];
  const keptParts = rawParts.filter((raw) => {
    if (!isPlainObject(raw)) return false;
    const kind = raw.kind;
    return (
      kind === "text" ||
      kind === "tool" ||
      kind === "reasoning" ||
      kind === "unknown"
    );
  });
  const omissions = [
    ...new Set(Array.isArray(input.omissions) ? input.omissions : []),
  ];
  if (keptParts.length > maxParts) {
    // Dropped parts are an explicit omission, never a silent gap.
    omissions.push(
      `${keptParts.length - maxParts} parts omitted by the record budget`,
    );
  }
  for (const raw of keptParts.slice(0, maxParts)) {
    const rawId = PART_ID_KEYS.map((key) =>
      safeId((raw as unknown as Record<string, unknown>)[key]),
    ).find((candidate) => candidate !== undefined);
    if (!rawId || partIds.has(rawId)) continue;
    const id: string = rawId;
    const kind = raw.kind as HistoryPart["kind"];
    partIds.add(id);
    const bounded =
      kind === "text" && typeof raw.text === "string"
        ? boundText(raw.text, maxText)
        : undefined;
    const providerLength = finiteNonNegative(raw.length);
    parts.push({
      id,
      kind,
      ...(safeToken(raw.type) === undefined
        ? {}
        : { type: safeToken(raw.type) }),
      state:
        kind === "reasoning"
          ? "redacted"
          : kind === "text"
            ? (bounded?.state ?? "omitted")
            : "omitted",
      // Only visible text parts ever carry text; tool arguments and output are dropped here.
      ...(bounded === undefined || bounded.state === "omitted"
        ? {}
        : { text: bounded.text }),
      ...(providerLength === undefined
        ? bounded === undefined || bounded.state === "omitted"
          ? {}
          : { length: bounded.text.length }
        : { length: Math.floor(providerLength) }),
      ...(safeToken(raw.name) === undefined
        ? {}
        : { name: safeToken(raw.name) }),
      ...(safeToken(raw.status) === undefined
        ? {}
        : { status: safeToken(raw.status) }),
      ...(finiteNonNegative(raw.timeStart) === undefined
        ? {}
        : { timeStart: finiteNonNegative(raw.timeStart) }),
      ...(finiteNonNegative(raw.timeEnd) === undefined
        ? {}
        : { timeEnd: finiteNonNegative(raw.timeEnd) }),
    });
  }

  const usage = normalizeHistoryUsage(input.usage, input.unmappedCounters);
  const model =
    isPlainObject(input.model) &&
    safeToken(input.model.providerID) !== undefined &&
    safeToken(input.model.id) !== undefined
      ? {
          providerID: safeToken(input.model.providerID)!,
          id: safeToken(input.model.id)!,
        }
      : undefined;

  const boundedOmissions = [...new Set(omissions)]
    .map((entry) => safeToken(entry))
    .filter((entry): entry is string => entry !== undefined)
    .slice(0, MAX_OMISSIONS);

  const providerSessionId = safeId(input.providerSessionId);
  const parentMessageId = safeId(input.parentMessageId);
  const createdAt = finiteNonNegative(input.createdAt);
  const completedAt = finiteNonNegative(input.completedAt);
  const cursor = safeToken(input.cursor);

  return {
    providerMessageId,
    role,
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    ...(parentMessageId === undefined ? {} : { parentMessageId }),
    ...(model === undefined ? {} : { model }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(usage.usage === undefined ? {} : { usage: usage.usage }),
    usageState: usage.usageState,
    unmappedCounters: usage.unmappedCounters,
    text: text.state === "omitted" ? "" : text.text,
    textState: text.state,
    parts,
    omissions: boundedOmissions,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

interface HistorySessionRow {
  provider: string;
  provider_session_id: string;
  cursor: string | null;
  captured_at: number;
  status: "ok" | "empty" | "error";
  error: string | null;
  truncated: number;
  created_at: number;
  updated_at: number;
}

interface HistoryRecordRow {
  provider: string;
  provider_session_id: string;
  provider_message_id: string;
  seq: number;
  record_json: string;
  usage_input: number | null;
  usage_output: number | null;
  usage_cached_input: number | null;
  usage_cache_write: number | null;
  usage_reasoning: number | null;
  usage_state: "complete" | "partial" | "unknown";
  updated_at: number;
}

interface UsageTotals {
  attempts: number;
  input?: number;
  output?: number;
  cachedInput?: number;
  cacheWrite?: number;
  reasoning?: number;
  state: "complete" | "partial" | "unknown";
  /** Stored messages without any known counter. */
  unknown: number;
  /** Usage-bearing messages this mapping counted only partially. */
  partial: number;
}

/**
 * Additive tables owned by this capability. They live in the existing SQLite
 * file so they share its transactionality and backups, while staying outside
 * the `Store` schema version that another worker owns.
 */
const HISTORY_DDL = `
CREATE TABLE IF NOT EXISTS provider_history_sessions (
  provider TEXT NOT NULL,
  provider_session_id TEXT NOT NULL,
  cursor TEXT,
  captured_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_session_id)
);
CREATE TABLE IF NOT EXISTS provider_history_records (
  provider TEXT NOT NULL,
  provider_session_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  usage_input INTEGER,
  usage_output INTEGER,
  usage_cached_input INTEGER,
  usage_cache_write INTEGER,
  usage_reasoning INTEGER,
  usage_state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_session_id, provider_message_id)
);
CREATE INDEX IF NOT EXISTS provider_history_records_page_idx
  ON provider_history_records (provider, provider_session_id, seq);
`;

/**
 * Durable, provider-neutral history store. Construct it with an open `Store`
 * (or with the result of `openHistoryStore` in a read-only tool).
 */
export class HistoryStore {
  private readonly db: Database;
  private readonly options: HistoryStoreOptions;

  constructor(store: Store, options: HistoryStoreOptions = {}) {
    const db = (store as unknown as { db?: Database }).db;
    if (!db) {
      throw new AgentFlowError(
        "validation",
        "history storage needs an open AgentFlow store",
      );
    }
    this.db = db;
    this.options = options;
    this.db.exec(HISTORY_DDL);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private maxRecords(): number {
    return Math.max(
      1,
      Math.floor(this.options.maxRecords ?? HISTORY_DEFAULT_MAX_RECORDS),
    );
  }

  private pageSize(): number {
    return Math.max(
      1,
      Math.min(
        Math.floor(this.options.maxPageSize ?? HISTORY_MAX_PAGE_SIZE),
        HISTORY_MAX_PAGE_SIZE,
      ),
    );
  }

  /**
   * Upsert one normalized page inside a single transaction. A provider failure
   * is recorded as `error` and writes no records, so an outage never looks like
   * an empty history.
   */
  ingestPage(input: HistoryIngestInput): HistoryIngestResult {
    const provider = safeId(input.provider);
    const providerSessionId = safeId(input.providerSessionId);
    if (!provider || !providerSessionId || !isPaging(input.paging)) {
      throw new AgentFlowError(
        "validation",
        "history page needs a provider, a provider session id and a valid paging mode",
      );
    }
    const now = this.now();
    const capturedAt = finiteNonNegative(input.capturedAt) ?? now;
    const maxError = Math.max(
      16,
      Math.floor(this.options.maxErrorLength ?? 300),
    );
    const error = safeErrorSummary(input.error, maxError);
    const notice = safeErrorSummary(input.notice, maxError);
    const cursor = safeToken(input.cursor);
    const nextCursor = safeToken(input.nextCursor);

    // A provider sweep (no cursor supplied) starts a fresh walk: older rows that
    // its bounded prefix no longer covers are evicted rather than mixed with rows
    // from earlier sweeps. Pages are always applied newest-last.
    const sweep = cursor === undefined;

    const accepted: HistoryRecord[] = [];
    let rejected = 0;
    for (const record of input.records) {
      const normalized = normalizeHistoryRecord(record, this.options);
      if (!normalized) {
        rejected += 1;
        continue;
      }
      accepted.push({
        ...normalized,
        providerSessionId: normalized.providerSessionId ?? providerSessionId,
        ...(cursor === undefined ? {} : { cursor }),
      });
    }
    // A page is bounded exactly like the stored history: the newest records up
    // to the budget win. Keeping only the oldest `pageSize` would pin the store
    // to a prefix, so the excess is counted as pruned and the view becomes
    // explicitly truncated instead of silently dropping the newest messages.
    const acceptedCap = Math.min(this.pageSize(), this.maxRecords());
    let pruned = 0;
    if (accepted.length > acceptedCap) {
      pruned = accepted.length - acceptedCap;
      accepted.splice(0, pruned);
    }

    return this.db.transaction(() => {
      if (error !== undefined) {
        // Keep the previous records and cursor untouched; only the status moves.
        this.upsertSession({
          provider,
          providerSessionId,
          cursor,
          capturedAt,
          status: "error",
          error,
          truncated: this.isTruncated(provider, providerSessionId),
          now,
        });
        const totals = this.usageTotals(provider, providerSessionId);
        return {
          providerSessionId,
          inserted: 0,
          updated: 0,
          unchanged: 0,
          rejected,
          pruned: 0,
          paging: input.paging,
          capturedAt,
          usage: totalsOf(totals),
          truncated: this.isTruncated(provider, providerSessionId),
        };
      }

      const selectExisting = this.db.query<HistoryRecordRow, SQLQueryBindings3>(
        `SELECT * FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ? AND provider_message_id = ?`,
      );
      const insert = this.db.query(
        `INSERT INTO provider_history_records
           (provider, provider_session_id, provider_message_id, seq, record_json,
            usage_input, usage_output, usage_cached_input, usage_cache_write,
            usage_reasoning, usage_state, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const update = this.db.query(
        `UPDATE provider_history_records
         SET record_json = ?, usage_input = ?, usage_output = ?, usage_cached_input = ?,
             usage_cache_write = ?, usage_reasoning = ?, usage_state = ?, updated_at = ?
         WHERE provider = ? AND provider_session_id = ? AND provider_message_id = ?`,
      );

      if (sweep && input.paging !== "complete") {
        // Without paging metadata or a start cursor the sweep is one bounded
        // page, so rows from earlier sweeps are dropped; the count is reported.
        pruned += this.countRecords(provider, providerSessionId);
        if (pruned > 0)
          this.db
            .query(
              "DELETE FROM provider_history_records WHERE provider = ? AND provider_session_id = ?",
            )
            .run(provider, providerSessionId);
      }

      const counts = { inserted: 0, updated: 0, unchanged: 0 };
      let seq = this.nextSeq(provider, providerSessionId);
      for (const record of accepted) {
        const json = toJson(record);
        const usageValues = [
          record.usage?.input ?? null,
          record.usage?.output ?? null,
          record.usage?.cachedInput ?? null,
          record.usage?.cacheWrite ?? null,
          record.usage?.reasoning ?? null,
          record.usageState,
        ] as const;
        const existing = selectExisting.get(
          provider,
          providerSessionId,
          record.providerMessageId,
        );
        // A replayed page is identical, so it must not disturb order or usage.
        if (existing && existing.record_json === json) {
          counts.unchanged += 1;
          continue;
        }
        if (existing) {
          update.run(
            json,
            ...usageValues,
            now,
            provider,
            providerSessionId,
            record.providerMessageId,
          );
          counts.updated += 1;
          continue;
        }
        seq += 1;
        insert.run(
          provider,
          providerSessionId,
          record.providerMessageId,
          seq,
          json,
          ...usageValues,
          now,
        );
        counts.inserted += 1;
      }

      // Bound the stored history to the newest records.
      const budget = this.maxRecords();
      const stored = this.countRecords(provider, providerSessionId);
      // Whether a later page already overflowed the budget or could not page.
      let reachedBudget = this.isTruncated(provider, providerSessionId);
      if (stored > budget) {
        const excess = stored - budget;
        this.db
          .query(
            `DELETE FROM provider_history_records
             WHERE rowid IN (
               SELECT rowid FROM provider_history_records
               WHERE provider = ? AND provider_session_id = ?
               ORDER BY seq ASC LIMIT ?
             )`,
          )
          .run(provider, providerSessionId, excess);
        pruned += excess;
        reachedBudget = true;
      }

      const remaining = this.countRecords(provider, providerSessionId);
      // Dropped messages, an earlier eviction or incomplete paging mean this view
      // is a bounded part of the transcript, never the whole transcript.
      const truncated =
        pruned > 0 || input.paging !== "complete" || reachedBudget;
      this.upsertSession({
        provider,
        providerSessionId,
        cursor,
        capturedAt,
        status: remaining === 0 ? "empty" : "ok",
        error: notice,
        truncated,
        now,
      });

      return {
        providerSessionId,
        ...counts,
        rejected,
        pruned,
        ...(input.paging === "complete" && nextCursor !== undefined
          ? { nextCursor }
          : {}),
        paging: input.paging,
        capturedAt,
        usage: totalsOf(this.usageTotals(provider, providerSessionId)),
        truncated,
      };
    })();
  }

  /** Newest safe view for offline inspection; `undefined` when nothing was stored. */
  snapshot(
    provider: string,
    providerSessionId: string,
  ): HistorySnapshot | undefined {
    const row = this.db
      .query<HistorySessionRow, SQLQueryBindings2>(
        `SELECT * FROM provider_history_sessions
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .get(provider, providerSessionId);
    if (!row) return undefined;
    const records = this.db
      .query<HistoryRecordRow, SQLQueryBindings2>(
        `SELECT * FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ?
         ORDER BY seq ASC`,
      )
      .all(provider, providerSessionId)
      .map((entry) => fromJson<HistoryRecord | null>(entry.record_json, null))
      .filter((entry): entry is HistoryRecord => entry !== null);
    return {
      provider: row.provider,
      providerSessionId: row.provider_session_id,
      ...(row.cursor === null ? {} : { cursor: row.cursor }),
      capturedAt: row.captured_at,
      status: row.status,
      ...(row.error === null ? {} : { error: row.error }),
      truncated: row.truncated === 1,
      total: records.length,
      records,
      usage: totalsOf(this.usageTotals(provider, providerSessionId)),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Keyset page over the stored records, bounded by `limit` (max 500). */
  page(
    provider: string,
    providerSessionId: string,
    options: { after?: number; limit?: number } = {},
  ): HistoryPage {
    const limit = Math.max(
      1,
      Math.min(
        Math.floor(options.limit ?? HISTORY_DEFAULT_PAGE_SIZE),
        HISTORY_MAX_PAGE_SIZE,
      ),
    );
    const after = Math.max(0, Math.floor(options.after ?? 0));
    const rows = this.db
      .query<HistoryRecordRow, SQLQueryBindings4>(
        `SELECT * FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(provider, providerSessionId, after, limit + 1);
    const page = rows.slice(0, limit);
    const records = page
      .map((entry) => fromJson<HistoryRecord | null>(entry.record_json, null))
      .filter((entry): entry is HistoryRecord => entry !== null);
    return {
      records,
      ...(rows.length > limit
        ? { nextCursor: page[page.length - 1]!.seq }
        : {}),
      highWater: this.nextSeq(provider, providerSessionId),
    };
  }

  /**
   * `true` when at least one stored message cannot be shown in full: truncated,
   * redacted or explicitly omitted text, tool activity or whole message.
   */
  hasOmissions(provider: string, providerSessionId: string): boolean {
    const rows = this.db
      .query<HistoryRecordRow, SQLQueryBindings2>(
        `SELECT * FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .all(provider, providerSessionId);
    return rows.some((entry) => {
      const record = fromJson<HistoryRecord | null>(entry.record_json, null);
      // An unreadable stored record is reported as an omission, not as success.
      if (!record) return true;
      return (
        record.textState !== "complete" ||
        record.omissions.length > 0 ||
        record.parts.some(
          (part) =>
            part.state === "truncated" ||
            part.state === "redacted" ||
            part.state === "unsupported",
        )
      );
    });
  }

  private countRecords(provider: string, providerSessionId: string): number {
    const row = this.db
      .query<{ count: number }, SQLQueryBindings2>(
        `SELECT COUNT(*) AS count FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .get(provider, providerSessionId);
    return row?.count ?? 0;
  }

  private nextSeq(provider: string, providerSessionId: string): number {
    const row = this.db
      .query<{ seq: number | null }, SQLQueryBindings2>(
        `SELECT MAX(seq) AS seq FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .get(provider, providerSessionId);
    return row?.seq ?? 0;
  }

  private isTruncated(provider: string, providerSessionId: string): boolean {
    const row = this.db
      .query<{ truncated: number }, SQLQueryBindings2>(
        `SELECT truncated FROM provider_history_sessions
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .get(provider, providerSessionId);
    return row?.truncated === 1;
  }

  /**
   * Aggregate counters once per stored message id. Counters are summed only
   * when reported, so a counter nobody reported stays absent, not zero.
   */
  private usageTotals(
    provider: string,
    providerSessionId: string,
  ): UsageTotals {
    const totals: UsageTotals = {
      attempts: 0,
      state: "unknown",
      unknown: 0,
      partial: 0,
    };
    const rows = this.db
      .query<
        {
          usage_input: number | null;
          usage_output: number | null;
          usage_cached_input: number | null;
          usage_cache_write: number | null;
          usage_reasoning: number | null;
          usage_state: "complete" | "partial" | "unknown";
        },
        SQLQueryBindings2
      >(
        `SELECT usage_input, usage_output, usage_cached_input, usage_cache_write,
                usage_reasoning, usage_state
         FROM provider_history_records
         WHERE provider = ? AND provider_session_id = ?`,
      )
      .all(provider, providerSessionId);
    for (const row of rows) {
      if (row.usage_state === "unknown") {
        totals.unknown += 1;
        continue;
      }
      totals.attempts += 1;
      if (row.usage_state === "partial") totals.partial += 1;
      const values = {
        input: row.usage_input,
        output: row.usage_output,
        cachedInput: row.usage_cached_input,
        cacheWrite: row.usage_cache_write,
        reasoning: row.usage_reasoning,
      } as const;
      for (const key of USAGE_KEYS) {
        const value = values[key];
        if (value === null) continue;
        totals[key] = (totals[key] ?? 0) + value;
      }
    }
    totals.state =
      totals.attempts === 0
        ? "unknown"
        : totals.partial > 0 || totals.unknown > 0
          ? "partial"
          : "complete";
    return totals;
  }

  private upsertSession(input: {
    provider: string;
    providerSessionId: string;
    cursor: string | undefined;
    capturedAt: number;
    status: "ok" | "empty" | "error";
    error: string | undefined;
    truncated: boolean;
    now: number;
  }): void {
    this.db
      .query(
        `INSERT INTO provider_history_sessions
           (provider, provider_session_id, cursor, captured_at, status, error,
            truncated, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (provider, provider_session_id) DO UPDATE SET
           cursor = COALESCE(excluded.cursor, provider_history_sessions.cursor),
           captured_at = MAX(excluded.captured_at, provider_history_sessions.captured_at),
           status = excluded.status,
           error = excluded.error,
           truncated = excluded.truncated,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.provider,
        input.providerSessionId,
        input.cursor ?? null,
        input.capturedAt,
        input.status,
        input.error ?? null,
        input.truncated ? 1 : 0,
        input.now,
        input.now,
      );
  }
}

type SQLQueryBindings2 = [string, string];
type SQLQueryBindings3 = [string, string, string];
type SQLQueryBindings4 = [string, string, number, number];

function totalsOf(totals: UsageTotals): HistorySnapshot["usage"] {
  return {
    attempts: totals.attempts,
    state: totals.state,
    ...(totals.input === undefined ? {} : { input: totals.input }),
    ...(totals.output === undefined ? {} : { output: totals.output }),
    ...(totals.cachedInput === undefined
      ? {}
      : { cachedInput: totals.cachedInput }),
    ...(totals.cacheWrite === undefined
      ? {}
      : { cacheWrite: totals.cacheWrite }),
    ...(totals.reasoning === undefined ? {} : { reasoning: totals.reasoning }),
  };
}

// --------------------------------------------------------- capability bridge

/**
 * The slice of a provider adapter that can read visible history. It is optional
 * on every adapter: one without it reports `unsupported` rather than an empty
 * transcript. `read` must not send a prompt, so reconciliation is safe while an
 * attempt is idle or its owner is reclaiming it.
 */
export interface HistoryCapability {
  read(request: {
    sessionId: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<CapabilityHistoryPage>;
}

export interface CapabilityHistoryPage {
  records: readonly HistoryRecord[];
  nextCursor?: string;
  paging: "complete" | "unknown" | "unsupported";
  capturedAt?: number;
  /** Set instead of throwing when the caller wants the failure stored. */
  error?: string;
  /** Non-fatal notice, for example that only the last page could be read. */
  notice?: string;
}

export interface HistoryReadOptions {
  /** Adapter id persisted as `provider`; defaults to the adapter's `id`. */
  provider?: string;
  /** Provider session id; the engine already persists it on the agent row. */
  sessionId: string;
  /** Durable cursor to resume from; read from the snapshot when omitted. */
  cursor?: string;
  limit?: number;
  /** Maximum pages walked in one call. Default 4. */
  maxPages?: number;
  signal?: AbortSignal;
}

export interface HistoryReadResult {
  provider: string;
  providerSessionId: string;
  /** `unsupported`/`disabled` mean nothing was read and nothing was written. */
  state: "ok" | "error" | "unsupported" | "disabled";
  pages: number;
  result?: HistoryIngestResult;
  snapshot?: HistorySnapshot;
  reason?: string;
}

/**
 * Resolve the optional capability from an adapter. A direct `history` property
 * or a `createHistory()` factory are both accepted, so an adapter can build it
 * lazily. A missing capability, or the literal `"disabled"`, is a supported
 * state and never an error.
 */
export function resolveHistoryCapability(
  adapter: unknown,
):
  | { state: "ok"; capability: HistoryCapability }
  | { state: "unsupported" | "disabled"; reason: string } {
  if (typeof adapter !== "object" || adapter === null) {
    return { state: "unsupported", reason: "adapter is not object-like" };
  }
  const candidate = adapter as { history?: unknown; createHistory?: unknown };
  const disabled = () => ({
    state: "disabled" as const,
    reason: "provider disabled history",
  });
  if (candidate.history === "disabled") return disabled();
  let capability = candidate.history;
  if (
    capability === undefined &&
    typeof candidate.createHistory === "function"
  ) {
    try {
      capability = (candidate.createHistory as () => unknown)();
    } catch {
      return {
        state: "unsupported",
        reason: "history capability failed to initialize",
      };
    }
  }
  if (capability === undefined || capability === null) {
    return {
      state: "unsupported",
      reason: "provider has no history capability",
    };
  }
  if (capability === "disabled") return disabled();
  if (typeof capability !== "object") {
    return { state: "unsupported", reason: "history capability is malformed" };
  }
  if (typeof (capability as { read?: unknown }).read !== "function") {
    return { state: "unsupported", reason: "history capability has no read" };
  }
  return { state: "ok", capability: capability as HistoryCapability };
}

function providerIdOf(adapter: unknown): string | undefined {
  return typeof adapter === "object" && adapter !== null
    ? safeId((adapter as { id?: unknown }).id)
    : undefined;
}

/**
 * Walk a provider's history through its optional capability and upsert every
 * page. Read-only: no prompt is sent. A capability failure is stored as an
 * `error` snapshot with the previous records and cursor intact.
 */
export async function readProviderHistory(
  adapter: unknown,
  store: HistoryStore,
  options: HistoryReadOptions,
): Promise<HistoryReadResult> {
  const provider = safeId(options.provider) ?? providerIdOf(adapter);
  const providerSessionId = safeId(options.sessionId);
  if (!provider || !providerSessionId) {
    throw new AgentFlowError(
      "validation",
      "history read needs a provider id and a provider session id",
    );
  }
  const resolved = resolveHistoryCapability(adapter);
  if (resolved.state !== "ok") {
    return {
      provider,
      providerSessionId,
      state: resolved.state,
      pages: 0,
      reason: resolved.reason,
    };
  }

  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 4));
  const limit = Math.max(
    1,
    Math.min(
      Math.floor(options.limit ?? HISTORY_DEFAULT_PAGE_SIZE),
      HISTORY_MAX_PAGE_SIZE,
    ),
  );
  let cursor =
    safeToken(options.cursor) ??
    store.snapshot(provider, providerSessionId)?.cursor;
  const seen = new Set<string>();
  let pages = 0;
  let last: HistoryIngestResult | undefined;

  while (pages < maxPages) {
    if (cursor !== undefined) {
      // A provider repeating a cursor would loop forever; stop explicitly.
      if (seen.has(cursor)) break;
      seen.add(cursor);
    }
    let page: CapabilityHistoryPage;
    try {
      page = await resolved.capability.read({
        sessionId: providerSessionId,
        ...(cursor === undefined ? {} : { cursor }),
        limit,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      const reason = capacityFailure(error);
      last = store.ingestPage({
        provider,
        providerSessionId,
        ...(cursor === undefined ? {} : { cursor }),
        paging: "unknown",
        records: [],
        error: reason,
      });
      pages += 1;
      return {
        provider,
        providerSessionId,
        state: "error",
        pages,
        result: last,
        snapshot: store.snapshot(provider, providerSessionId),
        reason,
      };
    }

    pages += 1;
    last = store.ingestPage({
      provider,
      providerSessionId,
      ...(cursor === undefined ? {} : { cursor }),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      ...(page.capturedAt === undefined ? {} : { capturedAt: page.capturedAt }),
      paging: page.paging,
      records: page.records,
      ...(page.notice === undefined ? {} : { notice: page.notice }),
      ...(page.error === undefined ? {} : { error: page.error }),
    });
    if (page.error !== undefined) {
      return {
        provider,
        providerSessionId,
        state: "error",
        pages,
        result: last,
        snapshot: store.snapshot(provider, providerSessionId),
        reason: safeErrorSummary(page.error, 300),
      };
    }
    if (last.nextCursor === undefined) break;
    cursor = last.nextCursor;
  }

  return {
    provider,
    providerSessionId,
    state: "ok",
    pages,
    ...(last === undefined ? {} : { result: last }),
    snapshot: store.snapshot(provider, providerSessionId),
  };
}

/**
 * Record that history collection was turned off for a session. The snapshot
 * stays explicitly `disabled`-flagged through its notice so it never reads as
 * "provider returned nothing".
 */
export function recordHistoryDisabled(
  store: HistoryStore,
  provider: string,
  providerSessionId: string,
  reason = "history disabled by configuration",
): HistorySnapshot | undefined {
  store.ingestPage({
    provider,
    providerSessionId,
    paging: "unknown",
    records: [],
    notice: `disabled: ${reason}`,
  });
  return store.snapshot(provider, providerSessionId);
}

function capacityFailure(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== "") {
    return (
      safeErrorSummary(error.message, 300) ?? "provider history read failed"
    );
  }
  if (typeof error === "string" && error.trim() !== "") {
    return safeErrorSummary(error, 300) ?? "provider history read failed";
  }
  return "provider history read failed";
}
