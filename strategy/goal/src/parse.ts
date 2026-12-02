import { isRecord } from "./internal";
import { GOAL_PROTOCOL_END, GOAL_PROTOCOL_MARKER } from "./protocol";
import type { GoalReply, GoalStatus } from "./types";

export class GoalResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoalResponseError";
  }
}

function protocolError(message: string): never {
  throw new GoalResponseError(message);
}

function isGoalStatus(value: unknown): value is GoalStatus {
  return value === "continue" || value === "reached" || value === "blocked";
}

function validateReplyObject(parsed: unknown): GoalReply {
  if (!isRecord(parsed)) {
    protocolError("goal status block must be a JSON object");
  }

  if (!isGoalStatus(parsed.status)) {
    protocolError(
      'goal status must be exactly "continue", "reached" or "blocked"',
    );
  }

  let reason: string | undefined;
  if (parsed.reason !== undefined) {
    if (typeof parsed.reason !== "string") {
      protocolError('goal status "reason" must be a string');
    }
    if (parsed.reason.trim().length === 0) {
      protocolError('goal status "reason" must not be empty');
    }
    reason = parsed.reason;
  }

  if (parsed.status === "blocked" && reason === undefined) {
    protocolError('blocked goal status requires a non-empty "reason"');
  }

  const reply: GoalReply = { status: parsed.status };
  if (reason !== undefined) {
    reply.reason = reason;
  }
  if ("evidence" in parsed) {
    reply.evidence = parsed.evidence;
  }

  return reply;
}

function parsePayload(payload: string): GoalReply {
  let text = payload.trim();
  if (text.length === 0) {
    protocolError("goal status block is empty");
  }

  if (text.startsWith("```")) {
    const fenceLines = text.split(/\r?\n/);
    const opening = fenceLines[0]!.trim();
    const closing = fenceLines[fenceLines.length - 1]?.trim();
    if (!/^```[A-Za-z0-9_-]*$/.test(opening)) {
      protocolError("goal status block has an invalid code fence");
    }
    if (fenceLines.length < 2 || closing !== "```") {
      protocolError("goal status block has an unterminated code fence");
    }
    text = fenceLines.slice(1, -1).join("\n").trim();
    if (text.length === 0) {
      protocolError("goal status block is empty");
    }
  }

  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    protocolError("goal status block is not valid JSON");
  }

  return validateReplyObject(parsed);
}

function parseTaggedReply(text: string): GoalReply {
  const markerIndex = text.indexOf(GOAL_PROTOCOL_MARKER);
  if (
    markerIndex === -1 ||
    text.indexOf(GOAL_PROTOCOL_MARKER, markerIndex + 1) !== -1
  ) {
    protocolError(
      `goal reply must contain exactly one ${GOAL_PROTOCOL_MARKER}`,
    );
  }

  const endIndex = text.indexOf(GOAL_PROTOCOL_END);
  if (endIndex === -1 || text.indexOf(GOAL_PROTOCOL_END, endIndex + 1) !== -1) {
    protocolError(`goal reply must contain exactly one ${GOAL_PROTOCOL_END}`);
  }

  if (markerIndex >= endIndex) {
    protocolError("goal status block markers are out of order");
  }
  if (text.slice(endIndex + GOAL_PROTOCOL_END.length).trim().length > 0) {
    protocolError("goal status block must be the last content in the reply");
  }

  return parsePayload(
    text.slice(markerIndex + GOAL_PROTOCOL_MARKER.length, endIndex),
  );
}

/**
 * Compatibility fallback for a reply that is exactly a status word, a JSON
 * status object, or a fenced JSON status object. It is only used when the
 * tagged protocol markers are absent, so it cannot hide a malformed tagged
 * block.
 */
function parseLooseReply(text: string): GoalReply {
  if (text === "continue" || text === "reached") {
    return { status: text };
  }
  if (text === "blocked") {
    return {
      status: "blocked",
      reason: "goal reported a blocker without details",
    };
  }

  if (text.startsWith("```")) {
    return parsePayload(text);
  }

  let parsed: unknown = undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    protocolError("goal reply is not a recognized status response");
  }

  return validateReplyObject(parsed);
}

/**
 * Parse an untrusted model reply. The canonical form is a tagged block at the
 * end of the reply. A reply containing either marker must use the tagged form;
 * otherwise an exact status word or JSON status object is also accepted.
 */
export function parseGoalReply(text: unknown): GoalReply {
  if (typeof text !== "string") {
    protocolError("goal reply must be a string");
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    protocolError("goal reply is empty");
  }

  if (
    trimmed.includes(GOAL_PROTOCOL_MARKER) ||
    trimmed.includes(GOAL_PROTOCOL_END)
  ) {
    return parseTaggedReply(text);
  }

  return parseLooseReply(trimmed);
}
