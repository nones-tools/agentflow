/**
 * Provider-only normalization of OpenCode visible history and usage.
 *
 * This module is deliberately independent of `@nones/agentflow-core`: it turns
 * the native message list into bounded, redacted, safe summaries with stable
 * message/part identities. Attachment, persistence and UI stay with the host
 * application (see `inspectTranscript` in `adapter.ts` for the read-only loader).
 *
 * Guarantees:
 * - private reasoning parts, provider headers and raw tool arguments are never
 *   surfaced; every omission carries an explicit state;
 * - text and tool output are bounded, counters are bounded by reality (numbers);
 * - counters are summed once per unique message id, so a replayed page or
 *   duplicate message/part cannot double-count usage;
 * - a value the provider does not report stays `undefined`, never `0`.
 */

import {
  asNumber,
  asString,
  extractMessages,
  isAssistantMessage,
  isRecord,
  isUserMessage,
  messageCreatedAt,
  messageErrorText,
  messageId,
  messageRole,
  messageText,
  tryParseModelRef,
  unwrapData,
  type JsonRecord,
} from "./normalize";
import type { ModelRef, Profile } from "./types";

/** Truncation state of any bounded string in a summary. */
export type BoundedState = "complete" | "truncated" | "omitted";

export type TranscriptTextPart = {
  kind: "text";
  id: string;
  state: BoundedState;
  text: string;
  /** Provider-reported length when present, otherwise the normalized length. */
  length?: number;
};

export type TranscriptToolPart = {
  kind: "tool";
  id: string;
  name?: string;
  status?: string;
  /** Raw tool input is never included; only the state marker is. */
  input: "omitted";
  /**
   * Default diagnostic mode never carries literal provider tool output. The
   * field exists only so an opt-in caller can see the omission state; its text
   * is always empty here and any provider result is reported as an omission.
   */
  output?: { state: BoundedState; text: string };
  time?: { start?: number; end?: number };
};

export type TranscriptUnknownPart = {
  kind: "unknown";
  id: string;
  /** Safe part type token; absent when the provider omitted a type. */
  type?: string;
  state: "unsupported";
};

/** Reasoning parts are recognized and flagged, never transcribed. */
export type TranscriptRedactedPart = {
  kind: "reasoning";
  id: string;
  redacted: true;
};

export type TranscriptPart =
  | TranscriptTextPart
  | TranscriptToolPart
  | TranscriptUnknownPart
  | TranscriptRedactedPart;

/**
 * Provider-native token counters. Each counter is kept independently: a counter
 * the provider does not report is absent (`undefined`) rather than `0`. No
 * relationship between `input`, `cachedInput` and `cacheWrite` is assumed — they
 * are reported under the provider's own names and never added together to form
 * an inclusive total.
 */
export interface TranscriptUsage {
  input?: number;
  output?: number;
  cachedInput?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface TranscriptMessageSummary {
  /** Stable provider message id; empty or non-string payloads are invalid. */
  id: string;
  role: "assistant" | "user" | "unknown";
  sessionID?: string;
  parentID?: string;
  createdAt?: number;
  completedAt?: number;
  model?: ModelRef;
  parts: TranscriptPart[];
  /** This message's own counters, normalized with documented semantics. */
  usage?: TranscriptUsage;
}

export interface TranscriptOmission {
  kind: "header" | "arguments" | "output" | "reasoning" | "data" | "message";
  reason: string;
}

export interface TranscriptTotals {
  /** Messages that contributed at least one known counter. */
  attempts: number;
  /** Per-counter sums of the values actually reported; absent counters stay absent. */
  usage: TranscriptUsage;
  /** Counter names the provider reported that this mapping does not count. */
  unmappedKeys: string[];
  /** Known native counters absent from at least one usage-bearing message. */
  missingCounters: string[];
}

export interface TranscriptSummary {
  sessionID?: string;
  /** Messages or parts that could not be identified (no stable id). */
  invalid: number;
  /** Parts of a type this adapter does not present. */
  unsupportedParts: number;
  redacted: { reasoningParts: number; headers: number };
  messages: TranscriptMessageSummary[];
  totals: TranscriptTotals;
  omitted: TranscriptOmission[];
  /** `false` when a usage-bearing message is missing a counter. */
  usageComplete: boolean;
}

export interface TranscriptSnapshot extends TranscriptSummary {
  /** Every unique message id seen so far, in first-seen order. */
  seenMessageIds: string[];
}

export interface TranscriptOptions {
  /** Maximum retained characters of a single text or tool output. Default 4_000. */
  maxTextLength?: number;
  /** Maximum retained messages in a snapshot. Default 200. */
  maxMessages?: number;
  /** Maximum retained parts of a single message. Default 200. */
  maxParts?: number;
}

export type TranscriptPageStatus =
  /** A page envelope was parsed. */
  | "complete"
  /** No pagination metadata; the entries are whatever the endpoint returned. */
  | "unknown"
  /** The body was a bare list; paging is not part of this response. */
  | "unsupported";

export interface TranscriptPageRequest {
  /** Opaque provider cursor; echoed back unchanged. */
  cursor?: string;
  /** Maximum entries requested; the adapter clamps it. */
  limit?: number;
}

export interface TranscriptPage extends TranscriptPageRequest {
  status: TranscriptPageStatus;
  entries: JsonRecord[];
  nextCursor?: string;
  /** Provider-reported total when finite and non-negative. */
  total?: number;
  /** Capture time (ms) used by the host for ordering and staleness. */
  capturedAt: number;
}

export interface TranscriptPageClient {
  /** Existing read-only transport: `GET /api/session/{id}/message`. */
  get(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; status: number; body: unknown }>;
}

/** Provider-side cursor replay: the same page served twice counts once. */
export interface TranscriptAccumulator {
  absorb(page: TranscriptPage): TranscriptSnapshot;
  snapshot(): TranscriptSnapshot;
}

const DEFAULT_MAX_TEXT = 4_000;
const DEFAULT_MAX_MESSAGES = 200;
const DEFAULT_MAX_PARTS = 200;
const DEFAULT_PAGE_SIZE = 50;

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < 1) return 1;
  return Math.min(rounded, fallback);
}

function boundText(
  value: string,
  maxLength: number,
): { text: string; state: BoundedState } {
  if (value.trim().length === 0) return { text: "", state: "omitted" };
  if (value.length <= maxLength) return { text: value, state: "complete" };
  return { text: value.slice(0, maxLength), state: "truncated" };
}

const MAPPED_USAGE_KEYS = new Set([
  "input",
  "output",
  "reasoning",
  "prompt_tokens",
  "completion_tokens",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache",
  "cache_read",
  "cache_read_input_tokens",
  "cache_creation",
  "cache_creation_input_tokens",
  "total",
  "total_tokens",
]);

const NESTED_USAGE_KEYS = new Set(["read", "write", "total"]);

function counter(
  source: JsonRecord | undefined,
  ...keys: string[]
): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = asNumber(source[key]);
    if (value !== undefined && value >= 0) return value;
  }
  return undefined;
}

export interface NormalizedUsage {
  usage?: TranscriptUsage;
  /** Counter names reported by the provider that this mapping ignores. */
  unmappedKeys: string[];
  /** Known native counters the provider did not report for this message. */
  missingCounters: string[];
}

/** The counters this adapter counts, in provider-native terms. */
const KNOWN_COUNTERS = [
  "input",
  "output",
  "cachedInput",
  "cacheWrite",
] as const;
type KnownCounter = (typeof KNOWN_COUNTERS)[number];

/**
 * Map native counters. Each counter is read independently under its own native
 * name; no counter is defaulted to `0` and no cache/input relationship is
 * inferred. A counter the provider omits is listed in `missingCounters` so a
 * partial attempt is explicit rather than looking complete.
 */
export function normalizeUsage(usage: unknown): NormalizedUsage {
  const unmappedKeys: string[] = [];
  if (!isRecord(usage)) {
    return { unmappedKeys, missingCounters: [...KNOWN_COUNTERS] };
  }

  const tokens = isRecord(usage.tokens) ? usage.tokens : usage;
  const cache = isRecord(tokens.cache) ? tokens.cache : undefined;

  const scan = (record: JsonRecord, allowed: Set<string>) => {
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) unmappedKeys.push(key);
    }
  };
  // A native usage object may nest counters under `tokens` and carry siblings
  // such as `cost`; record those siblings as reported-but-unmapped, not dropped.
  if (tokens !== usage) {
    for (const key of Object.keys(usage)) {
      if (key !== "tokens") unmappedKeys.push(key);
    }
  }
  scan(tokens, MAPPED_USAGE_KEYS);
  if (cache) scan(cache, NESTED_USAGE_KEYS);

  const reported: Partial<Record<KnownCounter, number>> = {};
  const input = counter(tokens, "input", "input_tokens", "prompt_tokens");
  if (input !== undefined) reported.input = input;
  const output = counter(
    tokens,
    "output",
    "output_tokens",
    "completion_tokens",
  );
  if (output !== undefined) reported.output = output;
  const cachedInput =
    counter(cache, "read") ??
    counter(tokens, "cache_read", "cache_read_input_tokens");
  if (cachedInput !== undefined) reported.cachedInput = cachedInput;
  const cacheWrite =
    counter(cache, "write") ??
    counter(tokens, "cache_creation", "cache_creation_input_tokens");
  if (cacheWrite !== undefined) reported.cacheWrite = cacheWrite;
  const reasoning = counter(tokens, "reasoning", "reasoning_tokens");

  // A single `total` without a split is not attributable to any counter; keep it
  // unmapped rather than manufacturing input/output values from it.
  const total = counter(tokens, "total", "total_tokens");
  if (total !== undefined && input === undefined && output === undefined) {
    unmappedKeys.push("total");
  }

  const hasKnown = KNOWN_COUNTERS.some((key) => reported[key] !== undefined);
  const missingCounters = KNOWN_COUNTERS.filter(
    (key) => reported[key] === undefined,
  );

  return {
    ...(hasKnown
      ? {
          usage: {
            ...reported,
            ...(reasoning === undefined ? {} : { reasoning }),
          },
        }
      : {}),
    unmappedKeys: [...new Set(unmappedKeys)],
    missingCounters: [...missingCounters],
  };
}

function partId(part: JsonRecord): string | undefined {
  return (
    asString(part.id) ??
    asString(part.partID) ??
    asString(part.partId) ??
    asString(part.callID) ??
    asString(part.callId)
  );
}

function normalizeToolPart(
  part: JsonRecord,
  id: string,
  onProviderOutput: (present: boolean) => void,
): TranscriptToolPart {
  const state = isRecord(part.state) ? part.state : undefined;
  const time = isRecord(state?.time)
    ? state.time
    : isRecord(part.time)
      ? part.time
      : undefined;
  const start = counter(time, "start");
  const end = counter(time, "end", "completed");

  // Default diagnostic mode keeps only safe metadata. Provider tool output
  // (literal text, structured results) and raw tool errors are never copied;
  // their presence is reported so the omission is explicit rather than empty.
  const providerOutput = state?.output ?? state?.result ?? part.output;
  const providerError = state?.error ?? part.error;
  const hasOutput = providerOutput !== undefined;
  const hasError = providerError !== undefined;
  onProviderOutput(hasOutput || hasError);

  const output: TranscriptToolPart["output"] | undefined = hasOutput
    ? { state: "omitted", text: "" }
    : undefined;

  const toolTime: TranscriptToolPart["time"] | undefined =
    start === undefined && end === undefined
      ? undefined
      : {
          ...(start === undefined ? {} : { start }),
          ...(end === undefined ? {} : { end }),
        };

  return {
    kind: "tool",
    id,
    ...(asString(part.tool) !== undefined
      ? { name: safeName(asString(part.tool)!) }
      : asString(part.name) !== undefined
        ? { name: safeName(asString(part.name)!) }
        : {}),
    ...(asString(state?.status) !== undefined
      ? { status: safeName(asString(state?.status)!) }
      : asString(part.status) !== undefined
        ? { status: safeName(asString(part.status)!) }
        : {}),
    input: "omitted",
    ...(output === undefined ? {} : { output }),
    ...(toolTime === undefined ? {} : { time: toolTime }),
  };
}

/** Tool names/statuses are provider-controlled; keep a bounded safe token. */
function safeName(value: string): string {
  return value.length <= 120 ? value : value.slice(0, 120);
}

export interface NormalizeMessageResult {
  message?: TranscriptMessageSummary;
  invalid: boolean;
  unsupportedParts: number;
  reasoningParts: number;
  headers: number;
  omitted: TranscriptOmission[];
  /** Known native counters this message did not report. */
  missingCounters?: string[];
  /** Counter names reported by the provider that this mapping ignores. */
  unmappedKeys?: string[];
}

const REASONING_TYPES = new Set([
  "reasoning",
  "thinking",
  "thought",
  "redacted-thinking",
  "redacted_thinking",
]);

const AGGREGATE_PART_TYPES = new Set(["step-start", "step-start-part", "step"]);

/**
 * Normalize one native message. Parts without a stable id cannot be deduplicated
 * or upserted, so the whole message is rejected as `invalid` rather than being
 * emitted with a synthesized identity that a later page could double-count.
 */
export function normalizeTranscriptMessage(
  message: unknown,
  options: TranscriptOptions = {},
): NormalizeMessageResult {
  const maxTextLength = options.maxTextLength ?? DEFAULT_MAX_TEXT;
  const maxParts = options.maxParts ?? DEFAULT_MAX_PARTS;
  const omitted: TranscriptOmission[] = [];
  const result: NormalizeMessageResult = {
    invalid: false,
    unsupportedParts: 0,
    reasoningParts: 0,
    headers: 0,
    omitted,
  };
  if (!isRecord(message)) {
    result.invalid = true;
    omitted.push({
      kind: "message",
      reason: "message payload was not an object",
    });
    return result;
  }

  const id = messageId(message);
  if (!id) {
    result.invalid = true;
    omitted.push({ kind: "message", reason: "message had no stable id" });
    return result;
  }

  const request = message.request;
  if (
    isRecord(message.headers) ||
    (isRecord(request) && isRecord(request.headers))
  ) {
    result.headers += 1;
    omitted.push({
      kind: "header",
      reason: "provider request headers are never ingested",
    });
  }

  const role = messageRole(message)?.toLowerCase();
  const normalizedRole: TranscriptMessageSummary["role"] =
    role === "assistant" && isAssistantMessage(message)
      ? "assistant"
      : role === "user" && isUserMessage(message)
        ? "user"
        : "unknown";

  const parts: TranscriptPart[] = [];
  let partCount = 0;
  const rawParts = Array.isArray(message.parts) ? message.parts : undefined;

  if (rawParts) {
    for (const raw of rawParts) {
      if (!isRecord(raw)) {
        result.unsupportedParts += 1;
        continue;
      }
      partCount += 1;
      if (partCount > maxParts) {
        omitted.push({
          kind: "data",
          reason: `message ${id} exceeded ${maxParts} parts; the remainder was dropped`,
        });
        result.unsupportedParts += rawParts.length - (partCount - 1);
        break;
      }
      const partIdentifier = partId(raw);
      if (!partIdentifier) {
        result.unsupportedParts += 1;
        omitted.push({
          kind: "data",
          reason: `a part of message ${id} had no stable id`,
        });
        continue;
      }
      const type = asString(raw.type)?.toLowerCase();
      if (type && REASONING_TYPES.has(type)) {
        result.reasoningParts += 1;
        parts.push({ kind: "reasoning", id: partIdentifier, redacted: true });
        continue;
      }
      if (AGGREGATE_PART_TYPES.has(type ?? "")) {
        continue;
      }
      if (type === "text") {
        const text =
          asString(raw.text) ??
          asString(raw.content) ??
          (typeof raw.text === "string" ? raw.text : undefined) ??
          "";
        const bounded = boundText(text, maxTextLength);
        // An empty text keeps its true length 0 rather than looking like an omission.
        const length =
          asNumber(raw.length) ??
          asNumber(raw.textLength) ??
          Math.max(text.length, bounded.text.length);
        parts.push({
          kind: "text",
          id: partIdentifier,
          state: bounded.state,
          text: bounded.text,
          length,
        });
        continue;
      }
      if (
        type === "tool" ||
        type === "tool-call" ||
        type === "tool-invocation"
      ) {
        parts.push(
          normalizeToolPart(raw, partIdentifier, (present) => {
            if (!present) return;
            omitted.push({
              kind: "output",
              reason: `tool output or error of ${partIdentifier} was omitted`,
            });
          }),
        );
        omitted.push({
          kind: "arguments",
          reason: `tool input of ${partIdentifier} was omitted`,
        });
        continue;
      }
      result.unsupportedParts += 1;
      omitted.push({
        kind: "data",
        reason: `part ${partIdentifier} of type ${type ?? "unknown"} is unsupported`,
      });
      parts.push({
        kind: "unknown",
        id: partIdentifier,
        ...(type === undefined ? {} : { type: safeName(type) }),
        state: "unsupported",
      });
    }
  }

  if (!rawParts) {
    // Fall back to plain text extraction when the provider sends no parts list.
    const text = messageText(message);
    const bounded = boundText(text, maxTextLength);
    parts.push({
      kind: "text",
      id: `${id}:text`,
      state: bounded.state,
      text: bounded.text,
      length: text.length,
    });
  }

  const usage = normalizeUsage(message.tokens ?? message.usage);

  const time = isRecord(message.time) ? message.time : undefined;
  const createdAt = messageCreatedAt(message);
  const completedAt =
    counter(time, "completed", "completedAt") ?? asNumber(message.completedAt);

  const modelSource =
    message.model ?? message.modelID ?? message.modelId ?? undefined;
  const model =
    modelSource === undefined
      ? undefined
      : tryParseModelRef(modelSource, "message.model");

  const summary: TranscriptMessageSummary = {
    id,
    role: normalizedRole,
    ...(asString(message.sessionID) !== undefined
      ? { sessionID: asString(message.sessionID)! }
      : asString(message.sessionId) !== undefined
        ? { sessionID: asString(message.sessionId)! }
        : {}),
    ...(asString(message.parentID) !== undefined
      ? { parentID: asString(message.parentID)! }
      : asString(message.parentId) !== undefined
        ? { parentID: asString(message.parentId)! }
        : {}),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(model === undefined ? {} : { model }),
    parts,
    ...(usage.usage === undefined ? {} : { usage: usage.usage }),
  };

  const error = messageErrorText(message);
  if (error) {
    // Raw provider error text is untrusted and may carry secrets; default
    // diagnostic mode never copies it, only records that it was omitted.
    omitted.push({
      kind: "data",
      reason: `error text of message ${id} was omitted`,
    });
  }

  result.message = summary;
  result.missingCounters = usage.missingCounters;
  result.unmappedKeys = usage.unmappedKeys;
  return result;
}

export interface NormalizeMessagesResult {
  summary: TranscriptSummary;
  /** Message ids present more than once in the input (kept once, first wins). */
  duplicateMessageIds: string[];
  /** `messageID/partID` keys present more than once across the input. */
  duplicatePartIds: string[];
}

/**
 * Normalize a whole history. Duplicate message ids are collapsed (first
 * occurrence wins) and duplicate part ids are collapsed inside the retained
 * message, so usage is summed exactly once per attempt.
 */
export function normalizeTranscript(
  messages: readonly unknown[],
  options: TranscriptOptions = {},
): NormalizeMessagesResult {
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const summary: TranscriptSummary = {
    invalid: 0,
    unsupportedParts: 0,
    redacted: { reasoningParts: 0, headers: 0 },
    messages: [],
    totals: {
      attempts: 0,
      usage: {},
      unmappedKeys: [],
      missingCounters: [],
    },
    omitted: [],
    usageComplete: true,
  };

  const seenMessages = new Set<string>();
  const seenParts = new Set<string>();
  const duplicateMessageIds = new Set<string>();
  const duplicatePartIds = new Set<string>();
  const unmapped = new Set<string>();
  const omittedKeys = new Set<string>();

  const addOmission = (omission: TranscriptOmission) => {
    const key = `${omission.kind}:${omission.reason}`;
    if (omittedKeys.has(key)) return;
    omittedKeys.add(key);
    summary.omitted.push(omission);
  };

  for (const raw of messages) {
    const id = isRecord(raw) ? messageId(raw) : undefined;
    if (id && seenMessages.has(id)) {
      duplicateMessageIds.add(id);
      continue;
    }
    const normalized = normalizeTranscriptMessage(raw, options);
    summary.invalid += normalized.invalid ? 1 : 0;
    summary.unsupportedParts += normalized.unsupportedParts;
    summary.redacted.reasoningParts += normalized.reasoningParts;
    summary.redacted.headers += normalized.headers;
    for (const omission of normalized.omitted) addOmission(omission);
    for (const key of normalized.unmappedKeys ?? []) unmapped.add(key);

    const message = normalized.message;
    if (!message) continue;
    if (seenMessages.has(message.id)) {
      duplicateMessageIds.add(message.id);
      continue;
    }
    seenMessages.add(message.id);

    // Drop duplicate parts inside the message, keeping the first occurrence.
    const parts: TranscriptPart[] = [];
    for (const part of message.parts) {
      const key = `${message.id}/${part.id}`;
      if (seenParts.has(key)) {
        duplicatePartIds.add(key);
        continue;
      }
      seenParts.add(key);
      parts.push(part);
    }
    message.parts = parts;

    if (summary.messages.length >= maxMessages) {
      addOmission({
        kind: "data",
        reason: `history exceeded ${maxMessages} messages; older entries were dropped`,
      });
      continue;
    }

    summary.messages.push(message);
    if (message.usage) {
      summary.totals.attempts += 1;
      // Each counter is summed independently and only when reported; a message
      // that omits a counter never contributes a manufactured zero.
      for (const key of [
        "input",
        "output",
        "cachedInput",
        "cacheWrite",
        "reasoning",
      ] as const) {
        const value = message.usage[key];
        if (value === undefined) {
          if (
            key !== "reasoning" &&
            !summary.totals.missingCounters.includes(key)
          ) {
            summary.totals.missingCounters.push(key);
          }
          continue;
        }
        summary.totals.usage[key] = (summary.totals.usage[key] ?? 0) + value;
      }
    }
    for (const key of normalized.missingCounters ?? []) {
      if (!summary.totals.missingCounters.includes(key)) {
        summary.totals.missingCounters.push(key);
      }
    }
    if (!message.usage) summary.usageComplete = false;
  }

  summary.totals.unmappedKeys = [...unmapped];
  return {
    summary,
    duplicateMessageIds: [...duplicateMessageIds],
    duplicatePartIds: [...duplicatePartIds],
  };
}

/** Parse a `next` link or opaque cursor from a page envelope. */
function cursorFrom(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (!trimmed.includes("?")) return trimmed;
    try {
      return (
        new URL(trimmed, "http://localhost").searchParams.get("cursor") ??
        trimmed
      );
    } catch {
      return undefined;
    }
  }
  if (isRecord(value)) {
    return (
      asString(value.cursor) ??
      asString(value.nextCursor) ??
      asString(value.id) ??
      cursorFrom(value.href ?? value.url ?? value.next)
    );
  }
  return undefined;
}

const CURSOR_KEYS = ["nextCursor", "next_cursor", "next"];
const TOTAL_KEYS = ["total", "count", "totalCount", "total_count"];

/**
 * Split a native message response into a page. Paging metadata is used only
 * when the v2 endpoint actually returns it; a bare list or a `{ data: … }`
 * wrapper yields `unsupported`/`unknown` and the host must not request paging.
 */
export function parseTranscriptPage(
  body: unknown,
  request: TranscriptPageRequest,
  capturedAt: number,
): TranscriptPage {
  const limit = clampLimit(request.limit, DEFAULT_PAGE_SIZE);
  const base: TranscriptPageRequest = {
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    limit,
  };
  const entries = extractMessages(body);

  if (Array.isArray(body)) {
    return { ...base, status: "unsupported", entries, capturedAt };
  }
  if (!isRecord(body)) {
    return { ...base, status: "unsupported", entries, capturedAt };
  }

  const unwrapped = unwrapData(body);
  const envelope = isRecord(unwrapped) ? unwrapped : undefined;
  const metadataSource =
    envelope && envelope !== body
      ? envelope
      : isRecord(body.page)
        ? body.page
        : body;

  let status: TranscriptPageStatus = "unknown";
  let nextCursor: string | undefined;
  let total: number | undefined;
  if (metadataSource) {
    for (const key of CURSOR_KEYS) {
      if (!(key in metadataSource)) continue;
      nextCursor = cursorFrom(metadataSource[key]);
      status = "complete";
      break;
    }
    if (status === "complete") {
      for (const key of TOTAL_KEYS) {
        const value = asNumber(metadataSource[key]);
        if (value !== undefined && value >= 0) {
          total = value;
          break;
        }
      }
    }
  }

  return {
    ...base,
    status,
    entries,
    ...(nextCursor === undefined ? {} : { nextCursor }),
    ...(total === undefined ? {} : { total }),
    capturedAt,
  };
}

/**
 * Cursor replay guard. Each absorbed page replaces previously seen messages, and
 * a message id already absorbed never extends totals a second time.
 */
export function createTranscriptAccumulator(
  options: TranscriptOptions = {},
): TranscriptAccumulator {
  const byId = new Map<string, unknown>();
  let sessionID: string | undefined;
  let lastCapturedAt = 0;

  const compute = (): TranscriptSnapshot => {
    const normalized = normalizeTranscript([...byId.values()], options);
    return {
      ...normalized.summary,
      ...(sessionID === undefined ? {} : { sessionID }),
      seenMessageIds: [...byId.keys()],
    };
  };

  return {
    absorb(page) {
      if (page.capturedAt > lastCapturedAt) lastCapturedAt = page.capturedAt;
      for (const entry of page.entries) {
        const id = messageId(entry);
        if (!id) continue;
        // Later pages carry the newer state of the same provider entity.
        byId.set(id, entry);
        if (sessionID === undefined) {
          const sid = asString(entry.sessionID) ?? asString(entry.sessionId);
          if (sid) sessionID = sid;
        }
      }
      return compute();
    },
    snapshot() {
      return compute();
    },
  };
}

/** The minimal adapter slice this module needs to load a page. */
export interface TranscriptLoaderAdapter {
  inspectTranscript(
    profile: Profile,
    sessionID: string,
    request?: TranscriptPageRequest & { signal?: AbortSignal },
  ): Promise<TranscriptPage>;
}

/**
 * Read one page through the adapter. Read-only: it never sends a prompt, and
 * the page status tells the caller whether pagination is supported.
 */
export async function loadTranscriptPage(
  adapter: TranscriptLoaderAdapter,
  profile: Profile,
  sessionID: string,
  request: TranscriptPageRequest & { signal?: AbortSignal } = {},
): Promise<TranscriptPage> {
  return adapter.inspectTranscript(profile, sessionID, request);
}
