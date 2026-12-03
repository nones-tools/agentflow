import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalProjectId } from "@nones/agentflow-core";
import {
  allOptions,
  option,
  parseIntegerOption,
  type ParsedArgs,
} from "./args";
import { expandHome, type Env } from "./config";
import { ConfigError, UsageError } from "./errors";
import { stableStringify, writeJsonLine } from "./json";
import type { Writer } from "./types";

/**
 * Local, project-scoped chat channels for independent CLI sessions.
 *
 * This is deliberately a small SQLite mailbox, not a workflow service: each
 * invocation opens the owner-only database under the discovered AgentFlow state
 * directory, writes or reads one project, and exits. There is no socket, daemon
 * or provider dependency. Message bodies are stored and returned as data and
 * are never evaluated.
 */

export const DEFAULT_CHANNEL = "general";
export const DEFAULT_RECEIVE_WAIT_MS = 0;
export const MAX_RECEIVE_WAIT_MS = 10 * 60_000;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_STDIO_INPUT_BYTES = MAX_MESSAGE_BYTES + 4 * 1024;
export const DEFAULT_RECEIVE_LIMIT = 100;
export const MAX_RECEIVE_LIMIT = 500;
export const STREAM_POLL_MS = 250;
export const STREAM_WAIT_MS = 500;
export const MAX_DISPLAY_CHARS = 2_000;

const CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SCHEMA_VERSION = 1;

const encoder = new TextEncoder();

export interface ChatMessageRecord {
  readonly type: "message";
  readonly seq: number;
  readonly channel: string;
  readonly from: string;
  readonly to: string | null;
  readonly message: string;
  readonly at: string;
}

export interface ChatReceiptRecord {
  readonly type: "receipt";
  /**
   * Monotonic sequence of this message. This is not a receive cursor: unread
   * targeted messages may have lower sequence numbers, so resume reads from a
   * batch cursor, never from a send receipt.
   */
  readonly seq: number;
  readonly channel: string;
  readonly from: string;
  readonly to: string | null;
  readonly at: string;
}

export interface ChatBatch {
  readonly type: "batch";
  readonly channel: string;
  readonly as: string;
  readonly after: number;
  readonly cursor: number;
  readonly count: number;
  readonly messages: readonly ChatMessageRecord[];
}

export interface ChatSendInput {
  readonly channel: string;
  readonly from: string;
  readonly to?: string | null;
  readonly message: string;
}

export interface ChatReadInput {
  readonly channel: string;
  readonly as: string;
  readonly after?: number;
  readonly limit?: number;
}

export interface ChatStore {
  readonly projectId: string;
  readonly databasePath: string;
  send(input: ChatSendInput): ChatReceiptRecord;
  read(input: ChatReadInput): ChatMessageRecord[];
  close(): void;
}

export interface ChatStoreOptions {
  readonly stateDir: string;
  readonly projectDir: string;
}

export interface ChatReceiveOptions extends ChatReadInput {
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

interface ChatRow {
  seq: number;
  channel: string;
  sender: string;
  recipient: string | null;
  body: string;
  created_at: number;
}

export function normalizeChannel(value: string | undefined): string {
  const channel =
    value === undefined || value.length === 0 ? DEFAULT_CHANNEL : value;
  if (!CHANNEL_PATTERN.test(channel)) {
    throw new UsageError(
      `invalid channel "${channel}"`,
      "channels are 1-64 characters: letters, digits, dot, underscore or dash",
    );
  }
  return channel;
}

export function validateIdentity(
  value: string | undefined,
  label: string,
): string {
  if (value === undefined || value.length === 0) {
    throw new UsageError(`missing required ${label}`);
  }
  if (!IDENTITY_PATTERN.test(value)) {
    throw new UsageError(
      `invalid ${label} "${value}"`,
      "identities are 1-128 characters: letters, digits, dot, underscore, colon or dash",
    );
  }
  return value;
}

export function validateMessageBody(value: string): string {
  if (value.trim().length === 0) {
    throw new UsageError("message cannot be empty");
  }
  // Bound the JSON-encoded body, not only the raw UTF-8 size: control
  // characters expand under JSON escaping, so this keeps every machine record
  // bounded by a predictable ceiling too.
  const bytes = encoder.encode(value).byteLength;
  const encodedBytes = encoder.encode(JSON.stringify(value)).byteLength;
  if (bytes > MAX_MESSAGE_BYTES || encodedBytes > MAX_MESSAGE_BYTES) {
    throw new UsageError(
      `message is too large (${Math.max(bytes, encodedBytes)} bytes encoded; maximum ${MAX_MESSAGE_BYTES})`,
    );
  }
  return value;
}

/** Canonical project identity: the workspace scope of a channel database. */
export function chatProjectId(projectDir: string): string {
  return canonicalProjectId(resolve(projectDir));
}

/**
 * Resolve `--project` against the invoking directory and expand `~`.
 *
 * The path is lexical, not realpath-resolved: two worktrees join one channel by
 * passing the same project path, rather than by sharing a filesystem identity.
 */
export function resolveChatProjectDir(
  value: string,
  cwd: string,
  env: Env = Bun.env,
): string {
  const resolved = resolve(cwd, expandHome(value, env));
  let stat;
  try {
    stat = statSync(resolved);
  } catch (error) {
    if (isNotFound(error)) {
      throw new ConfigError(`project directory not found: ${resolved}`);
    }
    throw new ConfigError(
      `cannot inspect project directory ${resolved}: ${message(error)}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new ConfigError(`project path is not a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * One database per canonical project inside `<state>/chat/`.
 *
 * The project identity is hashed so no user-provided channel or directory name
 * becomes a path segment; the full identity is additionally stored in the
 * database metadata and checked on open.
 */
export function chatDatabasePath(stateDir: string, projectDir: string): string {
  const digest = new Bun.CryptoHasher("sha256")
    .update(chatProjectId(projectDir))
    .digest("hex");
  return join(resolve(stateDir), "chat", `${digest}.sqlite`);
}

function ensurePrivateChatDirectory(directory: string): void {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ConfigError(
      `cannot create chat state directory ${directory}: ${message(error)}`,
    );
  }
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ConfigError(
      `refusing chat state path ${directory}: not a directory`,
    );
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new ConfigError(
      `refusing chat state directory ${directory}: owned by another user`,
    );
  }
  chmodSync(directory, 0o700);
}

function assertPrivateFile(path: string, label: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (isNotFound(error)) return;
    throw new ConfigError(
      `cannot inspect chat ${label} ${path}: ${message(error)}`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ConfigError(`refusing chat ${label} ${path}: not a regular file`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new ConfigError(
      `refusing chat ${label} ${path}: owned by another user`,
    );
  }
}

const DATABASE_SIDECARS = ["", "-wal", "-shm", "-journal"] as const;

/** Validate the database and every SQLite sidecar before opening or chmodding it. */
function assertPrivateDatabaseFiles(path: string): void {
  for (const suffix of DATABASE_SIDECARS) {
    assertPrivateFile(
      `${path}${suffix}`,
      suffix === "" ? "database" : `database sidecar ${suffix}`,
    );
  }
}

function secureDatabaseFiles(path: string): void {
  assertPrivateDatabaseFiles(path);
  for (const suffix of DATABASE_SIDECARS) {
    try {
      chmodSync(`${path}${suffix}`, 0o600);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
}

export function openChatStore(options: ChatStoreOptions): ChatStore {
  const projectId = chatProjectId(options.projectDir);
  const databasePath = chatDatabasePath(options.stateDir, options.projectDir);
  ensurePrivateChatDirectory(join(resolve(options.stateDir), "chat"));
  assertPrivateDatabaseFiles(databasePath);

  const db = new Database(databasePath, { create: true });
  try {
    // Busy handling must be in place before any schema or journal work. Keep
    // SQLite's default rollback journal: forcing WAL here would take a mode
    // conversion lock that ignores the busy handler under concurrent starts.
    db.exec("PRAGMA busy_timeout = 10000");
    db.exec("PRAGMA synchronous = NORMAL");

    // One immediate write transaction makes first-start initialization atomic:
    // concurrent processes serialize on the lock, then all verify the same
    // project scope. Never SELECT project_id before the upsert.
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          channel TEXT NOT NULL,
          sender TEXT NOT NULL,
          recipient TEXT,
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chat_messages_channel_seq
          ON chat_messages (channel, seq);
      `);

      const schema = db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get();
      const currentSchema = schema?.user_version ?? 0;
      if (currentSchema > SCHEMA_VERSION) {
        throw new ConfigError(
          `chat database schema ${currentSchema} is newer than this CLI supports (${SCHEMA_VERSION})`,
          "update AgentFlow or use a different --state-dir",
        );
      }

      db.query(
        "INSERT INTO chat_meta (key, value) VALUES ('project_id', ?) ON CONFLICT(key) DO NOTHING",
      ).run(projectId);
      const existing = db
        .query<{ value: string }, []>(
          "SELECT value FROM chat_meta WHERE key = 'project_id'",
        )
        .get();
      if (
        existing === null ||
        existing === undefined ||
        existing.value !== projectId
      ) {
        throw new ConfigError(
          "chat database scope does not match this project",
          "use a different --state-dir or remove the conflicting chat database",
        );
      }

      if (currentSchema < SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Report the original initialization failure.
      }
      throw error;
    }

    secureDatabaseFiles(databasePath);

    const insert = db.transaction(
      (
        channel: string,
        sender: string,
        recipient: string | null,
        body: string,
        createdAt: number,
      ): ChatRow => {
        const row = db
          .query<ChatRow, [string, string, string | null, string, number]>(
            `INSERT INTO chat_messages (channel, sender, recipient, body, created_at)
             VALUES (?, ?, ?, ?, ?)
             RETURNING seq, channel, sender, recipient, body, created_at`,
          )
          .get(channel, sender, recipient, body, createdAt);
        if (row === null || row === undefined) {
          throw new ConfigError("chat message insert returned no receipt");
        }
        return row;
      },
    );

    const select = db.query<ChatRow, [string, number, string, string, number]>(
      `SELECT seq, channel, sender, recipient, body, created_at
       FROM chat_messages
       WHERE channel = ? AND seq > ? AND sender <> ?
         AND (recipient IS NULL OR recipient = ?)
       ORDER BY seq ASC
       LIMIT ?`,
    );

    return {
      projectId,
      databasePath,
      send(input: ChatSendInput): ChatReceiptRecord {
        const channel = normalizeChannel(input.channel);
        const from = validateIdentity(input.from, "sender");
        const to =
          input.to === undefined || input.to === null || input.to.length === 0
            ? null
            : validateIdentity(input.to, "recipient");
        if (to === from) {
          throw new UsageError("cannot send a message to yourself");
        }
        const body = validateMessageBody(input.message);
        const createdAt = Date.now();
        const row = insert(channel, from, to, body, createdAt);
        secureDatabaseFiles(databasePath);
        return {
          type: "receipt",
          seq: row.seq,
          channel: row.channel,
          from: row.sender,
          to: row.recipient,
          at: new Date(row.created_at).toISOString(),
        };
      },
      read(input: ChatReadInput): ChatMessageRecord[] {
        const channel = normalizeChannel(input.channel);
        const as = validateIdentity(input.as, "reader");
        const after = normalizeCursor(input.after);
        const limit = normalizeLimit(input.limit);
        const rows = select.all(channel, after, as, as, limit);
        return rows.map(toMessageRecord);
      },
      close(): void {
        db.close();
      },
    };
  } catch (error) {
    try {
      db.close();
    } catch {
      // Report the original failure.
    }
    throw error;
  }
}

function toMessageRecord(row: ChatRow): ChatMessageRecord {
  return {
    type: "message",
    seq: row.seq,
    channel: row.channel,
    from: row.sender,
    to: row.recipient,
    message: row.body,
    at: new Date(row.created_at).toISOString(),
  };
}

function normalizeCursor(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new UsageError("cursor must be a non-negative integer");
  }
  return value;
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RECEIVE_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new UsageError("receive limit must be a positive integer");
  }
  return Math.min(value, MAX_RECEIVE_LIMIT);
}

/**
 * Read one bounded batch, optionally waiting for a message to appear.
 *
 * The cursor is always explicit: when nothing arrives it stays at `after`, so
 * a caller can persist it and resume later without guessing. A bounded wait
 * that expires is a successful empty batch, not a timeout error.
 */
export async function receiveChatBatch(
  store: ChatStore,
  options: ChatReceiveOptions,
): Promise<ChatBatch> {
  const channel = normalizeChannel(options.channel);
  const as = validateIdentity(options.as, "reader");
  const after = normalizeCursor(options.after);
  const limit = normalizeLimit(options.limit);
  const waitMs = options.waitMs ?? DEFAULT_RECEIVE_WAIT_MS;
  if (
    !Number.isSafeInteger(waitMs) ||
    waitMs < 0 ||
    waitMs > MAX_RECEIVE_WAIT_MS
  ) {
    throw new UsageError(
      `--wait must be between 0 and ${MAX_RECEIVE_WAIT_MS} milliseconds`,
    );
  }
  const pollMs = Math.max(1, options.pollMs ?? STREAM_POLL_MS);
  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now ?? Date.now;
  const deadline = now() + waitMs;

  let messages = store.read({ channel, as, after, limit });
  while (
    messages.length === 0 &&
    waitMs > 0 &&
    options.signal?.aborted !== true
  ) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
    if (options.signal?.aborted) break;
    messages = store.read({ channel, as, after, limit });
  }

  const cursor = messages.at(-1)?.seq ?? after;
  return {
    type: "batch",
    channel,
    as,
    after,
    cursor,
    count: messages.length,
    messages,
  };
}

/** Escape untrusted text so terminal control bytes cannot act on the terminal. */
export function escapeForTerminal(text: string): string {
  let result = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (character === "\\") result += "\\\\";
    else if (character === "\n") result += "\\n";
    else if (character === "\r") result += "\\r";
    else if (character === "\t") result += "\\t";
    else if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      result += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      result += character;
    }
  }
  return result;
}

/** Human-readable, bounded and injection-safe rendering of one message. */
export function formatMessageForHuman(message: ChatMessageRecord): string {
  const escaped = escapeForTerminal(message.message);
  const body =
    escaped.length > MAX_DISPLAY_CHARS
      ? `${escaped.slice(0, MAX_DISPLAY_CHARS)}… [truncated ${
          escaped.length - MAX_DISPLAY_CHARS
        } chars]`
      : escaped;
  const target = message.to === null ? "" : ` -> ${message.to}`;
  return `#${message.channel} ${message.from}${target} [${message.seq}] ${body}\n`;
}

export interface ParsedHumanInput {
  readonly to: string | null;
  readonly message: string;
}

/**
 * Parse one typed interactive line.
 *
 * `@peer text` targets a peer, `@all text` and `@@text` broadcast (the latter
 * sends the leading `@` literally), and anything else broadcasts.
 */
export function parseHumanChatInput(
  line: string,
  self: string,
): ParsedHumanInput | null {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (text.trim().length === 0) return null;
  if (text.startsWith("@@")) {
    return { to: null, message: validateMessageBody(text.slice(1).trim()) };
  }
  const match = /^@([^\s]+)(?:\s+([\s\S]*))?$/.exec(text.trimStart());
  if (match === null) {
    return { to: null, message: validateMessageBody(text.trim()) };
  }
  const target = match[1] as string;
  const body = (match[2] ?? "").trim();
  if (target === "all" || target === "*") {
    return { to: null, message: validateMessageBody(body) };
  }
  const to = validateIdentity(target, "recipient");
  if (to === self) {
    throw new UsageError("cannot send a message to yourself");
  }
  return { to, message: validateMessageBody(body) };
}

export type StdioInput =
  | {
      readonly type: "send";
      readonly to: string | null;
      readonly message: string;
    }
  | { readonly type: "stop" }
  | { readonly type: "invalid"; readonly message: string };

/** Parse one newline-delimited JSON stdin record. */
export function parseStdioChatInput(line: string): StdioInput {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (text.trim().length === 0)
    return { type: "invalid", message: "empty record" };
  if (encoder.encode(text).byteLength > MAX_STDIO_INPUT_BYTES) {
    return {
      type: "invalid",
      message: `record exceeds ${MAX_STDIO_INPUT_BYTES} bytes`,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { type: "invalid", message: `invalid JSON: ${message(error)}` };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { type: "invalid", message: "record must be a JSON object" };
  }
  const record = value as Record<string, unknown>;
  if (record.type === "stop") return { type: "stop" };
  if (record.type !== undefined && record.type !== "send") {
    return { type: "invalid", message: 'type must be "send" or "stop"' };
  }
  if (typeof record.message !== "string") {
    return { type: "invalid", message: "send requires a string message" };
  }
  if (
    record.to !== undefined &&
    record.to !== null &&
    typeof record.to !== "string"
  ) {
    return { type: "invalid", message: "to must be a string or null" };
  }
  const to =
    typeof record.to === "string" && record.to.length > 0 ? record.to : null;
  return { type: "send", to, message: record.message };
}

export interface ChatStreamOptions {
  readonly store: ChatStore;
  readonly channel: string;
  readonly as: string;
  readonly mode: "interactive" | "stdio";
  readonly after?: number;
  readonly input: AsyncIterable<string>;
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly signal: AbortSignal;
  readonly quiet?: boolean;
  readonly pollMs?: number;
  readonly waitMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Lets the command close a blocking input source if polling fails. */
  readonly onFatal?: () => void;
}

/**
 * Stream incoming messages while accepting typed stdin.
 *
 * Interactive mode writes escaped human lines to stdout and send confirmations
 * to stderr. Stdio mode writes one bounded JSON record per line to stdout and
 * diagnostics to stderr. Message bodies are data in both modes.
 */
export async function runChatStream(
  options: ChatStreamOptions,
): Promise<{ cursor: number }> {
  const channel = normalizeChannel(options.channel);
  const as = validateIdentity(options.as, "reader");
  let cursor = normalizeCursor(options.after);
  let stopped = false;
  let failure: unknown;

  if (options.mode === "interactive" && options.quiet !== true) {
    options.stderr.write(
      `agentflow: connected to #${channel} as ${as}; type text to broadcast, @peer text to target, Ctrl-D to exit\n`,
    );
  }

  const polling = (async (): Promise<void> => {
    while (!stopped && !options.signal.aborted) {
      const batch = await receiveChatBatch(options.store, {
        channel,
        as,
        after: cursor,
        waitMs: options.waitMs ?? STREAM_WAIT_MS,
        ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
        signal: options.signal,
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      if (stopped || options.signal.aborted) break;
      for (const message of batch.messages) {
        cursor = message.seq;
        if (options.mode === "interactive") {
          options.stdout.write(formatMessageForHuman(message));
        } else {
          writeJsonLine(options.stdout, message);
        }
      }
    }
  })().catch((error: unknown) => {
    failure = error;
    stopped = true;
    options.onFatal?.();
  });

  try {
    for await (const line of options.input) {
      if (stopped || options.signal.aborted) break;
      if (options.mode === "stdio") {
        const parsed = parseStdioChatInput(line);
        if (parsed.type === "invalid") {
          writeJsonLine(options.stderr, {
            type: "error",
            code: "usage",
            message: parsed.message,
          });
          continue;
        }
        if (parsed.type === "stop") break;
        try {
          const receipt = options.store.send({
            channel,
            from: as,
            to: parsed.to,
            message: parsed.message,
          });
          writeJsonLine(options.stdout, receipt);
        } catch (error) {
          writeJsonLine(options.stderr, {
            type: "error",
            code: error instanceof UsageError ? "usage" : "runtime",
            message: message(error),
          });
        }
        continue;
      }

      let parsed: ParsedHumanInput | null;
      try {
        parsed = parseHumanChatInput(line, as);
      } catch (error) {
        options.stderr.write(`agentflow: ${message(error)}\n`);
        continue;
      }
      if (parsed === null) continue;
      try {
        const receipt = options.store.send({
          channel,
          from: as,
          to: parsed.to,
          message: parsed.message,
        });
        options.stderr.write(
          `agentflow: sent #${channel} seq=${receipt.seq} to ${
            receipt.to ?? "all"
          }\n`,
        );
      } catch (error) {
        options.stderr.write(`agentflow: ${message(error)}\n`);
      }
    }
  } finally {
    stopped = true;
    await polling;
  }

  if (failure !== undefined) throw failure;
  return { cursor };
}

export interface ChatCommandOptions {
  readonly args: ParsedArgs;
  readonly cwd: string;
  readonly stateDir: string;
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly compact?: boolean;
  readonly quiet?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** Test hook: replace process stdin with a finite line source. */
  readonly inputLines?: AsyncIterable<string>;
  /** Test hook: do not install SIGINT/SIGTERM handlers. */
  readonly installSignals?: boolean;
}

/** `agentflow connect <channel> --as <id> ...` command runner. */
export async function runChatCommand(
  options: ChatCommandOptions,
): Promise<number> {
  const { args, cwd, stateDir, stdout, stderr } = options;
  if (args.positionals.length > 1) {
    throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
  }
  const channel = normalizeChannel(args.positionals[0]);
  const as = validateIdentity(option(args, "as"), "--as identity");
  const toValue = option(args, "to");
  const to =
    toValue === undefined ? null : validateIdentity(toValue, "recipient");
  if (to === as) throw new UsageError("cannot send a message to yourself");

  const messages = allOptions(args, "message");
  if (messages.length > 1) {
    throw new UsageError("connect accepts only one --message");
  }
  const message = messages[0];
  const receive = args.flags.has("receive");
  const stdio = args.flags.has("stdio");
  const after = parseIntegerOption(option(args, "after"), "--after", {
    min: 0,
  });
  const waitMs = parseIntegerOption(option(args, "wait"), "--wait", {
    min: 0,
    max: MAX_RECEIVE_WAIT_MS,
  });

  if (message !== undefined && receive) {
    throw new UsageError("choose either --message or --receive");
  }
  if (message !== undefined && after !== undefined) {
    throw new UsageError(
      "--after only applies to --receive or a streaming session",
    );
  }
  if (stdio && (message !== undefined || receive)) {
    throw new UsageError(
      "--stdio cannot be combined with --message or --receive",
    );
  }
  if (to !== null && message === undefined) {
    throw new UsageError("--to requires --message");
  }
  if (waitMs !== undefined && !receive) {
    throw new UsageError("--wait requires --receive");
  }
  if (message !== undefined) validateMessageBody(message);

  // Open the database before registering signal handlers. If opening fails,
  // no handler can leak; once it succeeds, the try/finally below always closes
  // the store and removes every handler.
  const store = openChatStore({ stateDir, projectDir: cwd });
  const controller = new AbortController();
  let removeSignals = () => {};

  try {
    if (options.installSignals !== false) {
      removeSignals = installChatSignals(controller);
    }

    if (message !== undefined) {
      const receipt = store.send({ channel, from: as, to, message });
      stdout.write(`${stableStringify(receipt, options.compact === true)}\n`);
      return 0;
    }

    if (receive) {
      const batch = await receiveChatBatch(store, {
        channel,
        as,
        after: after ?? 0,
        waitMs: waitMs ?? DEFAULT_RECEIVE_WAIT_MS,
        signal: controller.signal,
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      stdout.write(`${stableStringify(batch, options.compact === true)}\n`);
      if (controller.signal.aborted) return 130;
      return 0;
    }

    const input = options.inputLines ?? processStdinLines(controller.signal);
    const result = await runChatStream({
      store,
      channel,
      as,
      mode: stdio ? "stdio" : "interactive",
      after: after ?? 0,
      input,
      stdout,
      stderr,
      signal: controller.signal,
      ...(options.quiet !== undefined ? { quiet: options.quiet } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      // A failed poll unblocks stdin; the failure itself is rethrown below.
      onFatal: () => controller.abort(),
    });
    if (controller.signal.aborted) {
      stderr.write(`agentflow: interrupted at cursor ${result.cursor}\n`);
      return 130;
    }
    return 0;
  } finally {
    removeSignals();
    store.close();
  }
}

async function* processStdinLines(signal: AbortSignal): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = Bun.stdin.stream().getReader();
  // A blocking stdin read is not abort-aware; cancelling the reader settles it
  // so SIGINT can close the session instead of leaving it waiting for input.
  const cancel = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        yield line.endsWith("\r") ? line.slice(0, -1) : line;
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      yield buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed by EOF or a signal.
    }
  }
}

function installChatSignals(controller: AbortController): () => void {
  const abort = (): void => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  return () => {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  };
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
