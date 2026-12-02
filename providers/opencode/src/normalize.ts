import { OpenCodeConfigError } from "./errors";
import type { ModelRef, RateLimitInfo } from "./types";

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * The native API sometimes returns bare data and sometimes wraps it in
 * `{ data: ... }` (or a nested `result`). Unwrap only object/array payloads so
 * a legitimate `data` field on an object is not destroyed accidentally.
 */
export function unwrapData(value: unknown, depth = 0): unknown {
  if (depth > 5 || !isRecord(value)) return value;
  const wrapped = value.data;
  if (isRecord(wrapped) || Array.isArray(wrapped)) {
    return unwrapData(wrapped, depth + 1);
  }
  const result = value.result;
  if (isRecord(result) || Array.isArray(result)) {
    return unwrapData(result, depth + 1);
  }
  return value;
}

/** Extract a session id from direct or wrapped session creation responses. */
export function extractSessionId(
  value: unknown,
  depth = 0,
): string | undefined {
  if (depth > 5) return undefined;
  if (Array.isArray(value)) return undefined;
  if (!isRecord(value)) return undefined;

  const direct =
    asString(value.id) ??
    asString(value.sessionID) ??
    asString(value.sessionId);
  if (direct) return direct;

  for (const key of ["session", "data", "result", "value"]) {
    const nested = value[key];
    const found = extractSessionId(nested, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function extractSession(
  value: unknown,
  depth = 0,
): JsonRecord | undefined {
  if (depth > 5 || !isRecord(value)) return undefined;
  const candidate = unwrapData(value);
  if (!isRecord(candidate)) return undefined;
  if (asString(candidate.id) || asString(candidate.sessionID)) {
    return candidate;
  }
  for (const key of ["session", "data", "result", "value"]) {
    const found = extractSession(candidate[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function parseModelRef(value: unknown, source = "model"): ModelRef {
  if (isRecord(value)) {
    const providerID =
      asString(value.providerID) ??
      asString(value.providerId) ??
      asString(value.provider);
    const id =
      asString(value.id) ??
      asString(value.modelID) ??
      asString(value.modelId) ??
      asString(value.model);
    if (providerID && id) return { providerID, id };
    throw new OpenCodeConfigError(
      `${source} must contain providerID and model id, received ${JSON.stringify(value)}`,
    );
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const slash = trimmed.indexOf("/");
    const colon = trimmed.indexOf(":");
    const separator = slash >= 0 ? slash : colon;
    if (separator > 0 && separator < trimmed.length - 1) {
      return {
        providerID: trimmed.slice(0, separator),
        id: trimmed.slice(separator + 1),
      };
    }
  }
  throw new OpenCodeConfigError(
    `${source} must be a concrete model such as "provider/model", received ${String(value)}`,
  );
}

export function tryParseModelRef(
  value: unknown,
  source = "model",
): ModelRef | undefined {
  try {
    return parseModelRef(value, source);
  } catch {
    return undefined;
  }
}

export function modelToString(model: ModelRef): string {
  return `${model.providerID}/${model.id}`;
}

export function modelsEqual(left: ModelRef, right: ModelRef): boolean {
  return left.providerID === right.providerID && left.id === right.id;
}

/** Read a model reference from a native session object. */
export function extractSessionModel(
  session: unknown,
): ModelRef | string | undefined {
  if (!isRecord(session)) return undefined;
  const candidates: unknown[] = [
    session.model,
    session.modelRef,
    session.defaultModel,
    isRecord(session.config) ? session.config.model : undefined,
    isRecord(session.metadata) ? session.metadata.model : undefined,
    session.modelID,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate === "string") return candidate;
    if (isRecord(candidate)) {
      const parsed = tryParseModelRef(candidate, "session.model");
      if (parsed) return parsed;
    }
  }
  return undefined;
}

export function sessionModelMatches(
  observed: ModelRef | string | undefined,
  expected: ModelRef,
): boolean | undefined {
  if (observed === undefined) return undefined;
  if (typeof observed === "string") {
    const parsed = tryParseModelRef(observed, "session.model");
    return parsed
      ? modelsEqual(parsed, expected)
      : observed === modelToString(expected);
  }
  return modelsEqual(observed, expected);
}

/** Flatten the message-list response shapes into native message records. */
export function extractMessages(value: unknown, depth = 0): JsonRecord[] {
  if (depth > 5) return [];
  if (Array.isArray(value)) {
    return value.filter(isRecord);
  }
  if (!isRecord(value)) return [];
  const unwrapped = unwrapData(value);
  if (unwrapped !== value) {
    const nested = extractMessages(unwrapped, depth + 1);
    if (nested.length > 0) return nested;
  }
  for (const key of ["messages", "items", "list", "data", "value"]) {
    if (!(key in value)) continue;
    const nested = extractMessages(value[key], depth + 1);
    if (nested.length > 0) return nested;
  }
  return [];
}

export function messageId(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  return (
    asString(message.id) ??
    asString(message.messageID) ??
    asString(message.messageId)
  );
}

export function messageRole(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  return asString(message.type) ?? asString(message.role);
}

export function isAssistantMessage(message: unknown): boolean {
  return messageRole(message)?.toLowerCase() === "assistant";
}

export function isUserMessage(message: unknown): boolean {
  return messageRole(message)?.toLowerCase() === "user";
}

export function messageCreatedAt(message: unknown): number | undefined {
  if (!isRecord(message)) return undefined;
  const time = message.time;
  if (isRecord(time)) {
    const created =
      asNumber(time.created) ??
      asNumber(time.createdAt) ??
      asNumber(time.start);
    if (created !== undefined) return created;
  }
  return (
    asNumber(message.createdAt) ??
    asNumber(message.created) ??
    asNumber(message.timestamp) ??
    asNumber(message.time)
  );
}

export function messageTerminal(message: unknown): boolean {
  if (!isRecord(message)) return false;
  if (isIntermediateToolStep(message)) return false;
  const time = message.time;
  if (
    isRecord(time) &&
    (asNumber(time.completed) !== undefined || time.completed === true)
  ) {
    return true;
  }
  if (message.completed === true) return true;
  if (asNumber(message.completedAt) !== undefined) return true;
  const status = asString(message.status) ?? asString(message.state);
  if (status && statusFromToken(status) !== undefined) return true;
  if (
    asString(message.finishReason) ||
    asString(message.stopReason) ||
    asString(message.finish)
  ) {
    return true;
  }
  return false;
}

/**
 * A native assistant step that ended because it requested tools is not the
 * terminal assistant answer, even when it carries a completed timestamp.
 */
export function isIntermediateToolStep(message: unknown): boolean {
  if (!isRecord(message)) return false;
  for (const key of [
    "finish",
    "finishReason",
    "finish_reason",
    "stopReason",
    "stop_reason",
    "status",
    "state",
  ]) {
    const value = message[key];
    if (typeof value !== "string") continue;
    if (isToolStepToken(value)) return true;
  }
  const nested = message.message;
  if (
    nested !== undefined &&
    nested !== message &&
    isIntermediateToolStep(nested)
  ) {
    return true;
  }
  return false;
}

function isToolStepToken(value: string): boolean {
  const normalized = value.toLowerCase().replace(/[\s_-]+/g, "-");
  return (
    normalized === "tool-calls" ||
    normalized === "tool-use" ||
    normalized === "tool" ||
    normalized === "tools"
  );
}

export function messageErrorText(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  const error = message.error;
  if (typeof error === "string") return error;
  if (isRecord(error)) {
    return (
      asString(error.message) ??
      asString(error.type) ??
      asString(error.name) ??
      JSON.stringify(error)
    );
  }
  return asString(message.errorMessage) ?? asString(message.failure);
}

export interface TerminalInfo {
  status: "succeeded" | "failed" | "interrupted";
  error?: string;
  source: "event" | "wait" | "message";
}

/** Derive a terminal status from a completed assistant message. */
export function terminalFromMessage(
  message: unknown,
): TerminalInfo | undefined {
  if (!messageTerminal(message)) return undefined;
  const error = messageErrorText(message);
  if (error) return { status: "failed", error, source: "message" };
  const token = isRecord(message)
    ? (asString(message.status) ?? asString(message.state))
    : undefined;
  const status = statusFromToken(token);
  if (status === "failed" || status === "interrupted") {
    return { status, source: "message" };
  }
  return { status: "succeeded", source: "message" };
}

/** Extract text from native message parts, content, or a plain field. */
export function messageText(message: unknown): string {
  if (!isRecord(message)) return "";
  const pieces: string[] = [];

  const appendText = (value: unknown) => {
    if (typeof value === "string") pieces.push(value);
  };

  appendText(message.text);
  appendText(message.content);
  const appendParts = (parts: unknown) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (typeof part === "string") {
        pieces.push(part);
        continue;
      }
      if (!isRecord(part)) continue;
      if (asString(part.type)?.toLowerCase() === "text") {
        appendText(part.text);
        appendText(part.content);
        appendText(part.value);
      }
    }
  };
  appendParts(message.parts);
  appendParts(message.content);
  if (isRecord(message.message)) {
    const nested = messageText(message.message);
    if (nested) pieces.push(nested);
  }
  return pieces.filter((piece) => piece.length > 0).join("");
}

export function messageTurnKeys(message: unknown): string[] {
  if (!isRecord(message)) return [];
  const keys: string[] = [];
  for (const key of [
    "parentID",
    "parentId",
    "turnID",
    "turnId",
    "userMessageID",
    "userMessageId",
    "receiptID",
    "receiptId",
    "inReplyTo",
  ]) {
    const value = asString(message[key]);
    if (value) keys.push(value);
  }
  return keys;
}

export interface MessageScope {
  sessionId: string;
  turnId: string;
  receiptId?: string;
  baselineIds: ReadonlySet<string>;
  baselineAt: number;
  acceptedAt: number;
}

/**
 * Select only assistant messages that can be attributed to this turn. Native
 * sessions are per agent, but a goal session can host several turns, so the
 * baseline ids, receipt association, and creation time matter.
 */
export function assistantMessagesForScope(
  messages: readonly JsonRecord[],
  scope: MessageScope,
): JsonRecord[] {
  const selected: JsonRecord[] = [];
  for (const message of messages) {
    if (!isAssistantMessage(message)) continue;
    const id = messageId(message);
    if (id && scope.baselineIds.has(id)) continue;

    const sessionID =
      asString(message.sessionID) ?? asString(message.sessionId);
    if (sessionID && sessionID !== scope.sessionId) continue;

    const turnKeys = messageTurnKeys(message);
    if (turnKeys.length > 0) {
      const matches =
        (scope.receiptId !== undefined && turnKeys.includes(scope.receiptId)) ||
        turnKeys.includes(scope.turnId);
      if (!matches) continue;
    } else {
      const created = messageCreatedAt(message);
      if (created === undefined) {
        // Without a turn link or creation time the message cannot be
        // attributed safely, especially during crash reconciliation.
        continue;
      }
      if (scope.acceptedAt <= 0) continue;
      if (created < scope.acceptedAt - 1) continue;
    }
    selected.push(message);
  }
  return selected;
}

export function combineAssistantText(messages: readonly JsonRecord[]): string {
  const ordered = [...messages].sort((a, b) => {
    const left = messageCreatedAt(a) ?? 0;
    const right = messageCreatedAt(b) ?? 0;
    return left - right;
  });
  return ordered.map((message) => messageText(message)).join("");
}

export interface NormalizedEvent {
  type: string;
  sessionID?: string;
  receiptID?: string;
  turnID?: string;
  messageID?: string;
  status?: string;
  httpStatus?: number;
  reason?: string;
  retryAfterMs?: number;
  text?: string;
  error?: string;
  time?: number;
  data: unknown;
}

export function normalizeEvent(
  parsed: unknown,
  eventName?: string,
): NormalizedEvent | undefined {
  if (!isRecord(parsed)) {
    const type = asString(eventName);
    if (!type) return undefined;
    return { type, data: parsed };
  }

  const properties = isRecord(parsed.properties)
    ? parsed.properties
    : undefined;
  const data = isRecord(parsed.data) ? parsed.data : undefined;
  const payload = properties ?? data ?? parsed;

  const type =
    asString(eventName) ??
    asString(parsed.type) ??
    asString(parsed.event) ??
    asString(parsed.name) ??
    asString(payload.type);
  if (!type) return undefined;

  const sessionID =
    asString(payload.sessionID) ??
    asString(payload.sessionId) ??
    (isRecord(payload.session)
      ? asString(payload.session.sessionID)
      : undefined) ??
    (isRecord(payload.session) ? asString(payload.session.id) : undefined) ??
    asString(parsed.sessionID) ??
    asString(parsed.sessionId);

  const receiptObject = isRecord(payload.receipt) ? payload.receipt : undefined;
  const receiptID =
    asString(receiptObject?.id) ??
    asString(payload.receiptID) ??
    asString(payload.receiptId) ??
    (typeof payload.receipt === "string" ? payload.receipt : undefined) ??
    asString(payload.userMessageID) ??
    asString(payload.userMessageId) ??
    asString(
      isRecord(payload.userMessage) ? payload.userMessage.id : undefined,
    );

  const turnID =
    asString(payload.turnID) ??
    asString(payload.turnId) ??
    asString(payload.turn);
  const messageID =
    asString(payload.messageID) ??
    asString(payload.messageId) ??
    asString(payload.assistantMessageID) ??
    asString(payload.assistantMessageId);

  const execution = isRecord(payload.execution) ? payload.execution : undefined;
  const errorObject = isRecord(payload.error) ? payload.error : undefined;
  const statusSource =
    payload.status ?? payload.state ?? execution?.status ?? execution?.state;
  const status = asString(statusSource);
  const httpStatus =
    asNumber(statusSource) ??
    asNumber(payload.statusCode) ??
    asNumber(payload.code) ??
    asNumber(errorObject?.status) ??
    asNumber(errorObject?.code);

  const reason =
    asString(payload.reason) ??
    asString(payload.rateLimitReason) ??
    asString(errorObject?.type);

  const retryAfterSeconds =
    asNumber(payload.retryAfterSeconds) ??
    asNumber(payload.retry_after_seconds);
  const retryAfterMs =
    asNumber(payload.retryAfterMs) ??
    asNumber(payload.retry_after_ms) ??
    (retryAfterSeconds !== undefined ? retryAfterSeconds * 1_000 : undefined) ??
    asNumber(payload.retryAfter) ??
    asNumber(payload.retry_after);

  const text =
    asString(payload.text) ??
    asString(isRecord(payload.message) ? payload.message.text : undefined) ??
    asString(
      isRecord(payload.assistantMessage)
        ? payload.assistantMessage.text
        : undefined,
    );

  const error =
    typeof payload.error === "string"
      ? payload.error
      : isRecord(payload.error)
        ? (asString(payload.error.message) ?? asString(payload.error.type))
        : asString(payload.errorMessage);

  let time: number | undefined;
  for (const candidate of [
    parsed.time,
    payload.time,
    parsed.timestamp,
    payload.timestamp,
  ]) {
    if (isRecord(candidate)) {
      time =
        asNumber(candidate.completed) ??
        asNumber(candidate.created) ??
        asNumber(candidate.start) ??
        asNumber(candidate.at);
    } else {
      time = asNumber(candidate);
    }
    if (time !== undefined) break;
  }

  return {
    type,
    sessionID,
    receiptID,
    turnID,
    messageID,
    status,
    httpStatus,
    reason,
    retryAfterMs,
    text,
    error,
    time,
    data: parsed,
  };
}

export type TerminalStatus = "succeeded" | "failed" | "interrupted";

export function statusFromToken(
  token: string | undefined,
): TerminalStatus | undefined {
  if (!token) return undefined;
  const value = token.toLowerCase();
  if (value.includes("fail") || value.includes("error")) return "failed";
  if (
    value.includes("interrupt") ||
    value.includes("cancel") ||
    value.includes("abort") ||
    value.includes("paused") ||
    value.includes("incomplete") ||
    value.includes("not complete") ||
    value.includes("not_complete")
  ) {
    return "interrupted";
  }
  if (
    value.includes("complete") ||
    value.includes("finish") ||
    value === "done" ||
    value === "idle" ||
    value.includes("succeed") ||
    value === "success" ||
    value.includes("ended")
  ) {
    return "succeeded";
  }
  return undefined;
}

/** Derive a terminal status from an SSE event, scoped to the current turn. */
export function terminalFromEvent(
  event: NormalizedEvent,
  scope: MessageScope,
): TerminalInfo | undefined {
  if (event.sessionID && event.sessionID !== scope.sessionId) return undefined;
  if (event.time !== undefined && event.time < scope.baselineAt - 1_000)
    return undefined;

  const explicitKeys = [event.receiptID, event.turnID].filter(
    (value): value is string => value !== undefined,
  );
  if (explicitKeys.length > 0) {
    const scoped =
      (scope.receiptId !== undefined &&
        explicitKeys.includes(scope.receiptId)) ||
      explicitKeys.includes(scope.turnId);
    if (!scoped) return undefined;
  } else if (event.messageID && scope.baselineIds.has(event.messageID)) {
    // An unscoped terminal event that names a message we already saw before
    // submission belongs to an older turn.
    return undefined;
  }

  if (event.type.startsWith("session.inbox.")) return undefined;

  const lower = event.type.toLowerCase();
  const lastSegment = lower.slice(lower.lastIndexOf(".") + 1);

  // Only an explicit session idle/error or a session.execution.* event may end
  // a turn. Arbitrary step/tool success events are intermediate progress.
  if (lower === "session.idle") {
    return {
      status: event.error ? "failed" : "succeeded",
      ...(event.error === undefined ? {} : { error: event.error }),
      source: "event",
    };
  }
  if (lower === "session.error") {
    return { status: "failed", error: event.error, source: "event" };
  }
  if (!lower.startsWith("session.execution.")) return undefined;
  if (
    lower.includes(".step.") ||
    lower.includes(".tool.") ||
    lastSegment === "step" ||
    lastSegment === "tool" ||
    isToolStepToken(lastSegment) ||
    (event.status !== undefined && isToolStepToken(event.status))
  ) {
    return undefined;
  }

  const status = statusFromToken(event.status) ?? statusFromToken(lastSegment);
  if (!status) return undefined;

  if (status === "succeeded" && event.error) {
    return { status: "failed", error: event.error, source: "event" };
  }
  return { status, error: event.error, source: "event" };
}

export function terminalFromWaitBody(value: unknown): TerminalInfo | undefined {
  const body = unwrapData(value);
  if (!isRecord(body)) return undefined;
  const error = body.error;
  if (error) {
    const message =
      typeof error === "string"
        ? error
        : isRecord(error)
          ? (asString(error.message) ?? asString(error.type))
          : undefined;
    return { status: "failed", error: message, source: "wait" };
  }
  const status =
    statusFromToken(asString(body.status)) ??
    statusFromToken(asString(body.state)) ??
    statusFromToken(
      asString(isRecord(body.execution) ? body.execution.status : undefined),
    ) ??
    (body.completed === true ? "succeeded" : undefined);
  if (!status) return undefined;
  return { status, error: asString(body.message), source: "wait" };
}

export interface RetryScheduledSignal {
  reason: RateLimitInfo["reason"];
  retryAfterMs?: number;
}

function isRateLimitReason(
  value: string | undefined,
): value is RateLimitInfo["reason"] {
  return (
    value === "concurrency" ||
    value === "rate" ||
    value === "quota" ||
    value === "unknown"
  );
}

/**
 * A native `retry.scheduled` event is an observation, not a new turn. Only
 * confirmed 429 signals are surfaced, and only as a provider event.
 */
export function retryScheduledFromEvent(
  event: NormalizedEvent,
): RetryScheduledSignal | undefined {
  if (!event.type.toLowerCase().includes("retry.scheduled")) return undefined;
  const status = (event.status ?? "").toLowerCase();
  const confirmed =
    event.httpStatus === 429 ||
    status.includes("429") ||
    status === "rate_limited" ||
    status === "too_many_requests";
  if (!confirmed) return undefined;

  const reason = isRateLimitReason(event.reason)
    ? event.reason
    : classifyRateLimit(
        event.data,
        `${event.error ?? ""} ${event.reason ?? ""} ${event.status ?? ""}`,
      ).reason;
  return {
    reason,
    ...(event.retryAfterMs !== undefined
      ? { retryAfterMs: event.retryAfterMs }
      : {}),
  };
}

export interface ModelListing {
  shape: "known" | "unknown";
  models: ModelRef[];
}

/** Best-effort parser for the official model catalogue endpoint. */
export function extractModelListing(value: unknown): ModelListing {
  const body = unwrapData(value);
  const models: ModelRef[] = [];
  let sawShape = false;

  const add = (model: ModelRef) => {
    if (!models.some((existing) => modelsEqual(existing, model)))
      models.push(model);
  };

  const visitEntry = (entry: unknown, providerHint?: string): boolean => {
    if (typeof entry === "string") {
      const parsed = tryParseModelRef(entry, "model listing");
      if (parsed) {
        add(parsed);
        return true;
      }
      if (providerHint) {
        add({ providerID: providerHint, id: entry });
        return true;
      }
      return false;
    }
    if (!isRecord(entry)) return false;
    const providerID =
      asString(entry.providerID) ??
      asString(entry.providerId) ??
      asString(entry.provider) ??
      providerHint;
    const id =
      asString(entry.id) ??
      asString(entry.modelID) ??
      asString(entry.modelId) ??
      asString(entry.name) ??
      asString(entry.model);
    if (providerID && id) {
      add({ providerID, id });
      return true;
    }
    return false;
  };

  if (Array.isArray(body)) {
    let known = 0;
    for (const entry of body) {
      if (visitEntry(entry)) known += 1;
    }
    return {
      shape: body.length === 0 || known === body.length ? "known" : "unknown",
      models,
    };
  }

  if (!isRecord(body)) return { shape: "unknown", models };

  const listCandidates: unknown[] = [
    body.models,
    body.items,
    body.data,
    body.list,
  ];
  for (const candidate of listCandidates) {
    if (!Array.isArray(candidate)) continue;
    sawShape = true;
    let known = 0;
    for (const entry of candidate) {
      if (visitEntry(entry)) known += 1;
    }
    if (known !== candidate.length) sawShape = false;
  }

  if (Array.isArray(body.providers)) {
    sawShape = true;
    for (const provider of body.providers) {
      if (!isRecord(provider)) {
        sawShape = false;
        continue;
      }
      const providerID =
        asString(provider.id) ??
        asString(provider.providerID) ??
        asString(provider.name);
      const providerModels = provider.models;
      if (!providerID || !Array.isArray(providerModels)) {
        sawShape = false;
        continue;
      }
      for (const entry of providerModels) {
        if (!visitEntry(entry, providerID)) sawShape = false;
      }
    }
  }

  return { shape: sawShape ? "known" : "unknown", models };
}

/** One concrete, directly usable model entry from an active-catalogue read. */
export interface ActiveModelOption {
  /** Exact `provider/id` string usable verbatim in agent/profile configuration. */
  id: string;
  provider: [string, string];
  label?: string;
  description?: string;
  default?: boolean;
  reasoningEfforts?: string[];
}

export interface ActiveProviderOption {
  id: string;
  name?: string;
  models: ActiveModelOption[];
}

export interface ActiveCatalogue {
  shape: "known" | "unknown";
  providers: ActiveProviderOption[];
  defaultModel?: string;
  /** Provider ids advertised as present but explicitly not connected/authenticated. */
  unconnected: string[];
}

const CONNECTED_KEYS = ["connected", "isConnected", "activated", "active"];
const AUTH_KEYS = [
  "authenticated",
  "isAuthenticated",
  "authorized",
  "authorised",
];
const EXPOSED_KEYS = ["exposed", "expose", "public", "enabled"];

function flag(
  record: JsonRecord,
  keys: readonly string[],
): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

/** Whether a provider description is explicitly advertised as connected. */
function connectedMarker(entry: JsonRecord): boolean | undefined {
  for (const key of [...CONNECTED_KEYS, ...AUTH_KEYS]) {
    const value = entry[key];
    if (typeof value === "boolean") return value;
  }
  if (asString(entry.source) === "config") return true;
  return undefined;
}

function excludedMarker(entry: JsonRecord): boolean {
  for (const key of EXPOSED_KEYS) {
    if (entry[key] === false) return true;
  }
  const connected = flag(entry, CONNECTED_KEYS);
  if (connected === false) return true;
  const authenticated = flag(entry, AUTH_KEYS);
  if (authenticated === false) return true;
  const origin = asString(entry.source) ?? asString(entry.origin);
  return origin === "models.dev" || origin === "public" || origin === "catalog";
}

function reasoningEfforts(info: JsonRecord): string[] | undefined {
  const efforts = info.reasoningEfforts ?? info.reasoningEffort ?? info.efforts;
  if (Array.isArray(efforts)) {
    const values = efforts
      .map((entry) =>
        isRecord(entry) ? asString(entry.name ?? entry.id) : asString(entry),
      )
      .filter((entry): entry is string => entry !== undefined);
    if (values.length > 0) return dedupeStrings(values);
  }
  // Models.dev-style variants are exposed in OpenCode as reasoning effort levels.
  const variants = info.variants;
  if (isRecord(variants)) {
    const keys = Object.keys(variants).filter((key) => key.length > 0);
    if (keys.length > 0) return dedupeStrings(keys);
  }
  return undefined;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/**
 * Parse the active model catalogue served by a local, authenticated endpoint.
 *
 * Unlike {@link extractModelListing} (a best-effort presence check), this keeps
 * presentation metadata and reports connectivity explicitly. Unconnected or
 * public inventory is collected in `unconnected` and never merged into
 * `providers`, so a caller cannot accidentally treat public inventory as active.
 */
export function extractActiveCatalogue(value: unknown): ActiveCatalogue {
  const body = unwrapData(value);
  const seen = new Set<string>();
  const providers: ActiveProviderOption[] = [];
  const unconnected: string[] = [];
  let shape: "known" | "unknown" = "unknown";

  const pushProvider = (entry: JsonRecord, providerHint?: string) => {
    const providerID =
      asString(entry.id) ??
      asString(entry.providerID) ??
      asString(entry.providerId) ??
      asString(entry.name) ??
      providerHint;
    if (!providerID) return;
    // An explicit connected/authenticated marker always wins. Otherwise a
    // provider that is explicitly unconnected or public inventory is recorded
    // as excluded and never surfaces as an active model.
    const excluded = connectedMarker(entry) === false || excludedMarker(entry);
    if (excluded) {
      if (!unconnected.includes(providerID)) unconnected.push(providerID);
      return;
    }
    const models = providerModels(entry);
    if (models === undefined) return;
    const options: ActiveModelOption[] = [];
    for (const model of models) {
      if (isRecord(model) && excludedMarker(model)) continue;
      const option = toActiveOption(providerID, model);
      if (!option) continue;
      if (seen.has(option.id)) continue;
      seen.add(option.id);
      options.push(option);
    }
    if (options.length === 0) return;
    providers.push({
      id: providerID,
      ...(asString(entry.name) ? { name: asString(entry.name) } : {}),
      models: options,
    });
  };

  const visitList = (list: readonly unknown[]): boolean => {
    let known = 0;
    for (const entry of list) {
      if (isRecord(entry) && providerModels(entry) !== undefined) {
        pushProvider(entry);
        known += 1;
        continue;
      }
      if (isRecord(entry)) {
        const option = toActiveOption(undefined, entry);
        if (option) {
          known += 1;
          if (excludedMarker(entry)) continue;
          const provider = option.provider[0];
          let target = providers.find((candidate) => candidate.id === provider);
          if (!target) {
            target = { id: provider, models: [] };
            providers.push(target);
          }
          if (!seen.has(option.id)) {
            seen.add(option.id);
            target.models.push(option);
          }
        }
      }
    }
    return list.length === 0 || known === list.length;
  };

  if (Array.isArray(body)) {
    shape = visitList(body) ? "known" : "unknown";
  } else if (isRecord(body)) {
    const lists: readonly unknown[] | undefined = Array.isArray(body.providers)
      ? body.providers
      : Array.isArray(body.models)
        ? body.models
        : undefined;
    if (lists) {
      shape = visitList(lists) ? "known" : "unknown";
    }
  }

  const defaultModel = readDefaultModel(value) ?? readDefaultModel(body);

  return {
    shape,
    providers,
    ...(defaultModel ? { defaultModel } : {}),
    unconnected,
  };
}

function providerModels(entry: JsonRecord): readonly unknown[] | undefined {
  for (const key of ["models", "items", "list"]) {
    const candidate = entry[key];
    if (Array.isArray(candidate)) return candidate;
    if (isRecord(candidate)) {
      return Object.entries(candidate).map(([id, model]) =>
        isRecord(model) ? { id, ...model } : model,
      );
    }
  }
  return undefined;
}

function toActiveOption(
  providerHint: string | undefined,
  entry: unknown,
): ActiveModelOption | undefined {
  if (typeof entry === "string") {
    if (!providerHint) return undefined;
    const info: JsonRecord = {};
    return buildOption(providerHint, entry, info);
  }
  if (!isRecord(entry)) return undefined;
  const providerID =
    asString(entry.providerID) ??
    asString(entry.providerId) ??
    asString(entry.provider) ??
    providerHint;
  const modelID =
    asString(entry.modelID) ?? asString(entry.modelId) ?? asString(entry.model);
  const id = asString(entry.id);
  let provider = providerID;
  let model = modelID;
  if (provider && !model && id) {
    const parsed = tryParseModelRef(id, "model catalogue");
    if (parsed && parsed.providerID === provider) {
      model = parsed.id;
    } else {
      model = id;
    }
  }
  if (!provider && id) {
    const parsed = tryParseModelRef(id, "model catalogue");
    if (parsed) {
      provider = parsed.providerID;
      model = parsed.id;
    }
  }
  if (!provider || !model) return undefined;
  return buildOption(provider, model, entry);
}

function buildOption(
  provider: string,
  model: string,
  info: JsonRecord,
): ActiveModelOption {
  const nameValue = asString(info.name) ?? asString(info.label);
  // Only use a display name when it differs from the raw id; otherwise there is
  // no human label worth carrying.
  const label = nameValue && nameValue !== model ? nameValue : undefined;
  const description = asString(info.description) ?? asString(info.summary);
  const efforts = reasoningEfforts(info);
  const isDefault =
    info.default === true ||
    info.isDefault === true ||
    info.is_default === true ||
    info.default === "true";
  return {
    id: `${provider}/${model}`,
    provider: [provider, model],
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
    ...(isDefault ? { default: true } : {}),
    ...(efforts ? { reasoningEfforts: efforts } : {}),
  };
}

function readDefaultModel(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value.defaultModel ?? value.default;
  if (typeof candidate === "string") {
    const parsed = tryParseModelRef(candidate, "defaultModel");
    return parsed ? modelToString(parsed) : undefined;
  }
  if (isRecord(candidate)) {
    const parsed = tryParseModelRef(candidate, "defaultModel");
    return parsed ? modelToString(parsed) : undefined;
  }
  return undefined;
}

export function classifyRateLimit(
  body: unknown,
  rawText: string,
): { reason: RateLimitInfo["reason"]; message?: string } {
  const text = `${rawText} ${JSON.stringify(body ?? "")}`.toLowerCase();
  let message: string | undefined;
  if (isRecord(body)) {
    const error = body.error;
    if (typeof error === "string") message = error;
    else if (isRecord(error))
      message = asString(error.message) ?? asString(error.type);
    message ??= asString(body.message);
  }
  const reason: RateLimitInfo["reason"] = text.includes("concurren")
    ? "concurrency"
    : text.includes("quota")
      ? "quota"
      : text.includes("rate limit") ||
          text.includes("too many requests") ||
          text.includes("rate_limit")
        ? "rate"
        : "unknown";
  return { reason, message };
}

export function parseRetryAfter(
  headers: Headers,
  now: number,
): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.round(seconds * 1_000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
