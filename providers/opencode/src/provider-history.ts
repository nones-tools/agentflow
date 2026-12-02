/**
 * Provider bridge for durable visible history.
 *
 * The engine owns the profile and the `HistoryStore`; this module only turns an
 * adapter slice and an already-resolved profile into the optional provider
 * history capability consumed by the core store. It never imports
 * `@nones/agentflow-core`, so the shapes below are structural copies of
 * `CapabilityHistoryPage` and `HistoryRecord` and stay assignable to them.
 *
 * Boundary rules:
 * - `read` is read-only: it only calls `inspectTranscript`, which issues
 *   `GET /api/session/{id}/message`. Reconciling history never sends a prompt;
 * - the provider's own cursor and stable message/part ids are the durable
 *   identity, so a replayed page upserts instead of double-counting usage;
 * - a provider failure is returned as `error` (with no records), never as an
 *   empty transcript, and paging metadata is forwarded exactly as the endpoint
 *   reported it rather than assumed;
 * - normalized OpenCode summaries already drop raw tool arguments, tool output,
 *   provider headers and private reasoning; only that safe view is mapped.
 */

import { resolveDirectory, readSettings } from "./config";
import { OpenCodeHttpError } from "./errors";
import { normalizeTranscript } from "./transcript";
import type { Profile, OpenCodeAdapterOptions } from "./types";
import type {
  BoundedState,
  TranscriptMessageSummary,
  TranscriptPage,
  TranscriptPageRequest,
  TranscriptToolPart,
  TranscriptUsage,
} from "./transcript";

/** Subset of a persisted history record the store re-normalizes and bounds. */
export interface ProviderHistoryPart {
  id: string;
  kind: "text" | "tool" | "reasoning" | "unknown";
  state: BoundedState | "redacted" | "unsupported";
  text?: string;
  length?: number;
  type?: string;
  name?: string;
  status?: string;
  timeStart?: number;
  timeEnd?: number;
}

/** Structural copy of the core `HistoryRecord`. */
export interface ProviderHistoryRecord {
  providerMessageId: string;
  role: "assistant" | "user" | "unknown";
  providerSessionId?: string;
  parentMessageId?: string;
  model?: { providerID: string; id: string };
  createdAt?: number;
  completedAt?: number;
  usage?: TranscriptUsage;
  usageState: "complete" | "partial" | "unknown";
  unmappedCounters: string[];
  text: string;
  textState: BoundedState;
  parts: ProviderHistoryPart[];
  omissions: string[];
  cursor?: string;
}

/** Structural copy of the core `CapabilityHistoryPage`. */
export interface ProviderHistoryPage {
  records: readonly ProviderHistoryRecord[];
  nextCursor?: string;
  paging: "complete" | "unknown" | "unsupported";
  capturedAt?: number;
  error?: string;
  notice?: string;
}

export interface ProviderHistoryCapability {
  read(request: {
    sessionId: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<ProviderHistoryPage>;
}

/** The minimal adapter slice this bridge needs; never the whole adapter. */
export interface ProviderHistorySource {
  inspectTranscript(
    profile: Profile,
    sessionID: string,
    request?: TranscriptPageRequest & { signal?: AbortSignal },
  ): Promise<TranscriptPage>;
}

const KNOWN_COUNTERS = [
  "input",
  "output",
  "cachedInput",
  "cacheWrite",
  "reasoning",
] as const;

function mapPart(
  part: TranscriptMessageSummary["parts"][number],
): ProviderHistoryPart {
  if (part.kind === "text") {
    return {
      id: part.id,
      kind: "text",
      state: part.state,
      ...(part.text === "" ? {} : { text: part.text }),
      ...(part.length === undefined ? {} : { length: part.length }),
    };
  }
  if (part.kind === "tool") {
    const tool: TranscriptToolPart = part;
    return {
      id: tool.id,
      kind: "tool",
      // Tool arguments and output are never carried; the store keeps them explicitly omitted.
      state: "omitted",
      ...(tool.name === undefined ? {} : { name: tool.name }),
      ...(tool.status === undefined ? {} : { status: tool.status }),
      ...(tool.time?.start === undefined ? {} : { timeStart: tool.time.start }),
      ...(tool.time?.end === undefined ? {} : { timeEnd: tool.time.end }),
    };
  }
  if (part.kind === "reasoning") {
    return { id: part.id, kind: "reasoning", state: "redacted" };
  }
  return {
    id: part.id,
    kind: "unknown",
    state: "unsupported",
    ...(part.type === undefined ? {} : { type: part.type }),
  };
}

/**
 * A counter the provider did not report is missing; an attempt that reports
 * only some known counters is explicitly `partial`, never a complete zero.
 */
function usageState(usage: TranscriptUsage | undefined): {
  usageState: "complete" | "partial" | "unknown";
  unmappedCounters: string[];
} {
  if (usage === undefined)
    return { usageState: "unknown", unmappedCounters: [] };
  const missing = KNOWN_COUNTERS.filter((key) => usage[key] === undefined);
  return {
    usageState: missing.length === 0 ? "complete" : "partial",
    unmappedCounters: [],
  };
}

/** Map one normalized safe summary into a durable store record. */
export function toHistoryRecord(
  message: TranscriptMessageSummary,
  cursor: string | undefined,
): ProviderHistoryRecord {
  const parts = message.parts.map(mapPart);
  // Only visible text parts feed the joined message text; a reasoning part's
  // raw text is never carried, so it can never leak through this join.
  const textParts = message.parts.filter(
    (
      part,
    ): part is Extract<
      TranscriptMessageSummary["parts"][number],
      { kind: "text" }
    > => part.kind === "text" && part.state !== "omitted",
  );
  const text = textParts.map((part) => part.text).join("\n");
  const textState: BoundedState =
    textParts.length === 0
      ? "omitted"
      : textParts.some((part) => part.state === "truncated")
        ? "truncated"
        : "complete";
  const usage = usageState(message.usage);
  return {
    providerMessageId: message.id,
    role: message.role,
    ...(message.sessionID === undefined
      ? {}
      : { providerSessionId: message.sessionID }),
    ...(message.parentID === undefined
      ? {}
      : { parentMessageId: message.parentID }),
    ...(message.model === undefined ? {} : { model: message.model }),
    ...(message.createdAt === undefined
      ? {}
      : { createdAt: message.createdAt }),
    ...(message.completedAt === undefined
      ? {}
      : { completedAt: message.completedAt }),
    ...(message.usage === undefined ? {} : { usage: message.usage }),
    usageState: usage.usageState,
    unmappedCounters: usage.unmappedCounters,
    text,
    textState,
    parts,
    omissions: [],
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/**
 * Turn a normalized transcript page into a store page. Safe OpenCode
 * summaries become records; anything the summary dropped (headers, tool
 * payloads, reasoning, error text) is recorded as an explicit omission so the
 * stored view never looks more complete than it is.
 */
export function toHistoryPage(
  page: TranscriptPage,
  cursor?: string,
): ProviderHistoryPage {
  const { summary: normalized } = normalizeTranscript(page.entries);
  const omissions = normalized.omitted.map(
    (entry) => `${entry.kind}: ${entry.reason}`,
  );
  return {
    records: normalized.messages.map((message) => {
      // `cursor` is the provider cursor that produced this page, not the next.
      const record = toHistoryRecord(message, cursor);
      return omissions.length === 0
        ? record
        : { ...record, omissions: [...record.omissions, ...omissions] };
    }),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    // Forward paging exactly; `unknown`/`unsupported` forbid following a cursor.
    paging: page.status,
    capturedAt: page.capturedAt,
    ...(normalized.messages.length === 0 &&
    normalized.invalid > 0 &&
    page.entries.length > 0
      ? {
          notice: `no message had a stable provider id (${normalized.invalid} invalid)`,
        }
      : {}),
  };
}

function failurePage(error: unknown): ProviderHistoryPage {
  return {
    records: [],
    paging: "unknown",
    error:
      error instanceof OpenCodeHttpError
        ? `provider history read failed with HTTP ${error.status}`
        : "provider history read failed",
  };
}

/**
 * Bind a capability to one effective profile. The engine resolves the profile
 * once and passes the exact object it uses for turn admission, so history is
 * read from the same endpoint, directory and credential reference.
 */
export function createProviderHistoryCapability(
  adapter: ProviderHistorySource,
  profile: Profile,
): ProviderHistoryCapability {
  return {
    async read(request) {
      try {
        const page = await adapter.inspectTranscript(
          profile,
          request.sessionId,
          {
            ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
            ...(request.limit === undefined ? {} : { limit: request.limit }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          },
        );
        return toHistoryPage(page, request.cursor);
      } catch (error) {
        // A provider/config failure is an explicit error state, never empty history.
        return failurePage(error);
      }
    },
  };
}

/**
 * Whether history collection is opted in for a profile. Off by default, because
 * ingesting visible conversation is a deliberate host decision.
 */
export function historyIntakeEnabled(profile: Profile): boolean {
  const value = readSettings(profile).historyIntake;
  return value === true || value === "enabled";
}

export interface ProfileHistoryBindingOptions {
  /** Adapter construction options; defaults to `defaultCwd` when no directory is set. */
  options?: OpenCodeAdapterOptions;
}

/**
 * Build the profile for a history read by layering the engine's effective
 * profile over the adapter's default execution directory, so a directory-less
 * history read resolves like a turn rather than failing to connect.
 */
export function historyProfile(
  profile: Profile,
  options: ProfileHistoryBindingOptions = {},
): Profile {
  const fallback = options.options?.defaultCwd;
  if (fallback === undefined) return profile;
  if (resolveDirectory(profile, {}) !== undefined) {
    return profile;
  }
  return { ...profile, settings: { ...profile.settings, directory: fallback } };
}

/**
 * The literal `"disabled"` the core resolver understands. Return it, or place it
 * on the adapter as `history`, to record that collection is deliberately off
 * rather than looking like an empty transcript.
 */
export function historyDisabled(): "disabled" {
  return "disabled";
}

/**
 * Minimal hook for the engine. `adapter` is the live adapter (anything with
 * `inspectTranscript`), `profile` is the effective profile already used for
 * `open`/`turn`. Returns an object the existing core flow accepts:
 * `resolveHistoryCapability` then `readProviderHistory`. When intake is off the
 * result is the literal `"disabled"` and nothing is read.
 */
export function bindHistoryCapability(
  adapter: ProviderHistorySource,
  profile: Profile,
  options: ProfileHistoryBindingOptions = {},
): ProviderHistoryCapability | "disabled" {
  if (!historyIntakeEnabled(profile)) return historyDisabled();
  return createProviderHistoryCapability(
    adapter,
    historyProfile(profile, options),
  );
}
