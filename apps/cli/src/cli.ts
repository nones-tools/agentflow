import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  allOptions,
  assertKnownOptions,
  option,
  parseArgv,
  parseIntegerOption,
  requirePositional,
  type CommandOptionSpec,
  type ParsedArgs,
} from "./args";
import { runBoardCommand, type BoardCommandOptions } from "./board-command";
import { closeClient, connectClient } from "./client";
import { startServer, type ComposeOptions, type ServerHandle } from "./compose";
import {
  assertShortSocketPath,
  loadConfig,
  profileSummaries,
  resolveDefaultProfile,
  resolveSocketPath,
  resolveStateDir,
  type Env,
  type LoadedConfig,
} from "./config";
import { runDoctor } from "./doctor";
import {
  CliError,
  NotFoundError,
  UsageError,
  exitCodeFor,
  formatError,
} from "./errors";
import { createFlow, normalizeWaves } from "./flow";
import { CLI_VERSION, renderCommandHelp, renderMainHelp } from "./help";
import { stableStringify, writeJson } from "./json";
import { emitArtifact } from "./output";
import { loadScript } from "./script";
import { readUtf8 } from "./text";
import type {
  ClientLike,
  FlowFacade,
  RunSnapshot,
  WaveSpec,
  Writer,
} from "./types";
import { watchRun } from "./watch";

export interface CliDeps {
  argv?: readonly string[];
  cwd?: string;
  env?: Env;
  stdout?: Writer;
  stderr?: Writer;
  loadConfig?: typeof loadConfig;
  connect?: (options: { socketPath: string }) => Promise<ClientLike>;
  startServer?: (options: ComposeOptions) => Promise<ServerHandle>;
  loadScript?: typeof loadScript;
  boardCommand?: (options: BoardCommandOptions) => Promise<unknown>;
  runDoctor?: typeof runDoctor;
  readStdin?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomUUID?: () => string;
  isTTY?: boolean;
}

const COMMAND_SPECS: Record<string, CommandOptionSpec> = {
  serve: {},
  run: {},
  runs: { values: ["limit"] },
  status: {},
  watch: {
    values: ["after", "agent", "timeout", "interval"],
    flags: ["once", "follow"],
  },
  attach: {
    values: ["after", "agent", "timeout", "interval", "delivery"],
    flags: ["once", "follow", "interactive"],
  },
  append: {
    values: ["json", "file", "plan"],
    flags: ["wait"],
  },
  send: {
    values: ["message", "prompt", "from-run", "delivery", "message-id"],
    flags: ["stdin"],
  },
  seal: {},
  cancel: {},
  resume: { values: ["message"] },
  providers: {},
  doctor: { flags: ["no-provider", "require-server"] },
  limits: { values: ["group"] },
  board: {
    values: [
      "cwd",
      "limit",
      "run",
      "agent",
      "state",
      "dependency",
      "reason",
      "evidence",
    ],
  },
  output: { values: ["to", "out"] },
};

interface CommandContext {
  parsed: ParsedArgs;
  cwd: string;
  env: Env;
  stdout: Writer;
  stderr: Writer;
  compact: boolean;
  quiet: boolean;
}

interface ConnectedContext {
  client: ClientLike;
  loaded: LoadedConfig;
  socketPath: string;
  defaultProfile?: string;
}

export async function runCli(deps: CliDeps = {}): Promise<number> {
  const argv = deps.argv ?? [];
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? Bun.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const debug = env.AGENTFLOW_DEBUG === "1";
  const isTTY = deps.isTTY ?? process.stdin.isTTY === true;
  const debugWriter = stderr;

  let parsed: ParsedArgs;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    debugWriter.write(formatError(error, debug));
    return exitCodeFor(error);
  }

  try {
    if (parsed.flags.has("version")) {
      stdout.write(`agentflow ${CLI_VERSION}\n`);
      return 0;
    }

    if (parsed.flags.has("help") || parsed.command === "help") {
      const topic =
        parsed.command === "help" ? parsed.positionals[0] : parsed.command;
      if (parsed.command === "help" && parsed.positionals.length > 1) {
        throw new UsageError("help accepts at most one command name");
      }
      stdout.write(
        topic === undefined || topic === "help"
          ? renderMainHelp()
          : renderCommandHelp(topic),
      );
      return 0;
    }

    if (parsed.command === undefined) {
      stderr.write(renderMainHelp());
      return 2;
    }

    const command = parsed.command;
    const spec = COMMAND_SPECS[command];
    if (!spec) {
      throw new UsageError(
        `unknown command "${command}"`,
        "run agentflow --help",
      );
    }
    assertKnownOptions(parsed, spec);

    const context: CommandContext = {
      parsed,
      cwd,
      env,
      stdout,
      stderr,
      compact: parsed.flags.has("compact"),
      quiet: parsed.flags.has("quiet"),
    };

    let configPromise: Promise<LoadedConfig> | undefined;
    const getConfig = (): Promise<LoadedConfig> => {
      if (!configPromise) {
        const loader = deps.loadConfig ?? loadConfig;
        configPromise = loader({
          cwd,
          env,
          explicitPath: option(parsed, "config"),
        });
      }
      return configPromise;
    };

    const selectedProfile = (loaded: LoadedConfig): string | undefined =>
      resolveDefaultProfile(loaded.config, {
        flag: option(parsed, "profile"),
        env,
      });

    const socketFor = (loaded: LoadedConfig): string => {
      const socketPath = resolveSocketPath(loaded.config, {
        cwd,
        env,
        flag: option(parsed, "socket"),
      });
      assertShortSocketPath(socketPath);
      return socketPath;
    };

    const connect = deps.connect ?? connectClient;
    const withClient = async <T>(
      fn: (connected: ConnectedContext) => Promise<T>,
    ): Promise<T> => {
      const loaded = await getConfig();
      const defaultProfile = selectedProfile(loaded);
      const socketPath = socketFor(loaded);
      const client = await connect({ socketPath });
      try {
        return await fn({ client, loaded, socketPath, defaultProfile });
      } finally {
        await closeClient(client);
      }
    };

    const flowFor = (client: ClientLike, defaultProfile?: string): FlowFacade =>
      createFlow(client, {
        cwd,
        ...(defaultProfile !== undefined ? { defaultProfile } : {}),
        ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
        ...(deps.now !== undefined ? { now: deps.now } : {}),
        ...(deps.randomUUID !== undefined
          ? { randomUUID: deps.randomUUID }
          : {}),
      });

    switch (command) {
      case "serve": {
        const loaded = await getConfig();
        selectedProfile(loaded);
        const stateDir = resolveStateDir(loaded.config, {
          cwd,
          env,
          flag: option(parsed, "state-dir"),
        });
        const socketPath = socketFor(loaded);
        const start = deps.startServer ?? startServer;
        const handle = await start({
          config: loaded.config,
          ...(loaded.path !== undefined ? { configPath: loaded.path } : {}),
          cwd,
          env,
          ...(option(parsed, "profile") !== undefined
            ? { profile: option(parsed, "profile") }
            : {}),
          socketPath,
          stateDir,
        });
        if (!context.quiet) {
          context.stderr.write(`agentflow: serving on ${handle.socketPath}\n`);
        }
        if (deps.startServer === undefined) {
          installServerSignals(handle);
        }
        return 0;
      }

      case "run": {
        const scriptPath = requirePositional(parsed, 0, "script path");
        if (parsed.positionals.length > 1) {
          throw new UsageError(
            `unexpected argument "${parsed.positionals[1]}"`,
          );
        }
        const loader = deps.loadScript ?? loadScript;
        const script = await loader(scriptPath, cwd);
        await withClient(async ({ client, defaultProfile }) => {
          const flow = flowFor(client, defaultProfile);
          const result = await script.fn(flow);
          if (result !== undefined) {
            writeJson(context.stdout, result, context.compact);
          }
        });
        return 0;
      }

      case "runs": {
        const limit = parseIntegerOption(option(parsed, "limit"), "--limit", {
          min: 1,
          max: 100_000,
        });
        await withClient(async ({ client }) => {
          const runs = normalizeRuns(await client.runs());
          runs.sort(compareRuns);
          const selected = limit === undefined ? runs : runs.slice(0, limit);
          writeJson(context.stdout, selected, context.compact);
        });
        return 0;
      }

      case "status": {
        const runId = requirePositional(parsed, 0, "run ID");
        await withClient(async ({ client }) => {
          writeJson(
            context.stdout,
            await client.status(runId),
            context.compact,
          );
        });
        return 0;
      }

      case "watch": {
        const runId = requirePositional(parsed, 0, "run ID");
        const after = parseIntegerOption(option(parsed, "after"), "--after", {
          min: 0,
        });
        const timeoutMs = parseIntegerOption(
          option(parsed, "timeout"),
          "--timeout",
          { min: 0 },
        );
        const pollMs = parseIntegerOption(
          option(parsed, "interval"),
          "--interval",
          { min: 1 },
        );
        await withClient(async ({ client }) => {
          await watchRun({
            client,
            runId,
            ...(after !== undefined ? { after } : {}),
            ...(option(parsed, "agent") !== undefined
              ? { agentId: option(parsed, "agent") }
              : {}),
            once: parsed.flags.has("once"),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(pollMs !== undefined ? { pollMs } : {}),
            ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
            ...(deps.now !== undefined ? { now: deps.now } : {}),
            write: context.stdout,
          });
        });
        return 0;
      }

      case "attach": {
        const runId = requirePositional(parsed, 0, "run ID");
        const agentId = option(parsed, "agent") ?? parsed.positionals[1];
        const after = parseIntegerOption(option(parsed, "after"), "--after", {
          min: 0,
        });
        const timeoutMs = parseIntegerOption(
          option(parsed, "timeout"),
          "--timeout",
          { min: 0 },
        );
        const pollMs = parseIntegerOption(
          option(parsed, "interval"),
          "--interval",
          { min: 1 },
        );
        const delivery = parseDelivery(option(parsed, "delivery"));

        if (parsed.flags.has("interactive")) {
          if (!isTTY) {
            throw new UsageError("--interactive requires a TTY");
          }
          if (!agentId) {
            throw new UsageError("interactive attach requires an agent ID");
          }
          await withClient(async ({ client }) => {
            await interactiveAttach({
              client,
              runId,
              agentId,
              delivery,
              after,
              timeoutMs,
              pollMs,
              stdout: context.stdout,
              stderr: context.stderr,
              deps,
            });
          });
          return 0;
        }

        await withClient(async ({ client }) => {
          await watchRun({
            client,
            runId,
            ...(after !== undefined ? { after } : {}),
            ...(agentId !== undefined ? { agentId } : {}),
            once: parsed.flags.has("once"),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(pollMs !== undefined ? { pollMs } : {}),
            ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
            ...(deps.now !== undefined ? { now: deps.now } : {}),
            write: context.stdout,
          });
        });
        return 0;
      }

      case "append": {
        const runId = requirePositional(parsed, 0, "run ID");
        const waves = normalizeWaves(
          await readAppendPayload(parsed, cwd, deps),
        );
        await withClient(async ({ client, defaultProfile }) => {
          const result = await client.append(runId, { waves });
          if (parsed.flags.has("wait")) {
            const flow = flowFor(client, defaultProfile);
            for (const wave of waves) {
              if (typeof wave.id === "string" && wave.id.length > 0) {
                await flow.waitWave(runId, wave.id);
              }
            }
            writeJson(
              context.stdout,
              await client.status(runId),
              context.compact,
            );
            return;
          }
          writeJson(
            context.stdout,
            result ?? { runId, waves: waves.map((wave) => wave.id) },
            context.compact,
          );
        });
        return 0;
      }

      case "send": {
        const runId = requirePositional(parsed, 0, "run ID");
        const agentId = requirePositional(parsed, 1, "agent ID");
        const prompt = await resolveMessage(parsed, deps);
        const delivery = parseDelivery(option(parsed, "delivery")) ?? "queue";
        const messageId =
          option(parsed, "message-id") ??
          (deps.randomUUID ? deps.randomUUID() : crypto.randomUUID());
        const fromRun = option(parsed, "from-run");
        await withClient(async ({ client }) => {
          const result = await client.send(runId, agentId, {
            prompt,
            delivery,
            messageId,
            ...(fromRun !== undefined ? { fromRun } : {}),
          });
          const receipt =
            result && typeof result === "object" && "receipt" in result
              ? (result as { receipt?: unknown }).receipt
              : undefined;
          writeJson(
            context.stdout,
            {
              runId,
              agentId,
              delivery,
              messageId,
              receipt: receipt ?? null,
            },
            context.compact,
          );
        });
        return 0;
      }

      case "seal": {
        const runId = requirePositional(parsed, 0, "run ID");
        await withClient(async ({ client }) => {
          const result = await client.seal(runId);
          writeJson(
            context.stdout,
            result ?? { runId, sealed: true },
            context.compact,
          );
        });
        return 0;
      }

      case "cancel": {
        const runId = requirePositional(parsed, 0, "run ID");
        await withClient(async ({ client }) => {
          const result = await client.cancel(runId);
          writeJson(
            context.stdout,
            result ?? { runId, cancelled: true },
            context.compact,
          );
        });
        return 0;
      }

      case "resume": {
        const runId = requirePositional(parsed, 0, "run ID");
        const agentId = requirePositional(parsed, 1, "agent ID");
        const prompt = option(parsed, "message");
        if (prompt !== undefined && prompt.length === 0) {
          throw new UsageError("--message cannot be empty");
        }
        await withClient(async ({ client }) => {
          const result = await client.resume(
            runId,
            agentId,
            prompt !== undefined ? { prompt } : {},
          );
          writeJson(
            context.stdout,
            result ?? { runId, agentId, resumed: true },
            context.compact,
          );
        });
        return 0;
      }

      case "providers": {
        const loaded = await getConfig();
        const defaultProfile = selectedProfile(loaded);
        const summaries = profileSummaries(loaded.config, defaultProfile, env);
        writeJson(
          context.stdout,
          {
            config: loaded.path ?? null,
            defaultProfile: defaultProfile ?? null,
            profiles: summaries,
          },
          context.compact,
        );
        return 0;
      }

      case "doctor": {
        const loaded = await getConfig();
        const doctor = deps.runDoctor ?? runDoctor;
        const result = await doctor({
          config: loaded.config,
          ...(loaded.path !== undefined ? { configPath: loaded.path } : {}),
          cwd,
          env,
          ...(option(parsed, "profile") !== undefined
            ? { profile: option(parsed, "profile") }
            : {}),
          ...(option(parsed, "socket") !== undefined
            ? { socket: option(parsed, "socket") }
            : {}),
          requireServer: parsed.flags.has("require-server"),
          noProvider: parsed.flags.has("no-provider"),
          connect,
        });
        writeJson(context.stdout, result, context.compact);
        return result.ok ? 0 : 5;
      }

      case "limits": {
        const group = option(parsed, "group");
        await withClient(async ({ client }) => {
          const limits = await client.limits();
          writeJson(
            context.stdout,
            filterLimits(limits, group),
            context.compact,
          );
        });
        return 0;
      }

      case "board": {
        const boardCommand = deps.boardCommand ?? runBoardCommand;
        // Board stays independent of config loading and the daemon. It scopes
        // itself to the selected local repository and owns its linkage file.
        const result = await boardCommand({ args: parsed, cwd, env });
        writeJson(
          context.stdout,
          result === undefined ? { ok: true } : result,
          context.compact,
        );
        return 0;
      }

      case "output": {
        const runId = requirePositional(parsed, 0, "run ID");
        const artifactId = requirePositional(parsed, 1, "artifact ID");
        const destination = option(parsed, "to") ?? option(parsed, "out");
        await withClient(async ({ client }) => {
          const result = await client.output(runId, artifactId);
          await emitArtifact(result, {
            stdout: context.stdout,
            ...(destination === undefined ? {} : { to: destination }),
            cwd,
            compact: context.compact,
          });
        });
        return 0;
      }

      default:
        throw new UsageError(
          `unknown command "${command}"`,
          "run agentflow --help",
        );
    }
  } catch (error) {
    stderr.write(formatError(error, debug));
    return exitCodeFor(error);
  }
}

function parseDelivery(
  value: string | undefined,
): "steer" | "queue" | undefined {
  if (value === undefined) return undefined;
  if (value !== "steer" && value !== "queue") {
    throw new UsageError('--delivery must be "steer" or "queue"');
  }
  return value;
}

function normalizeRuns(value: unknown): RunSnapshot[] {
  if (Array.isArray(value)) return value.filter(isRecord) as RunSnapshot[];
  if (isRecord(value)) {
    if (Array.isArray(value.runs))
      return value.runs.filter(isRecord) as RunSnapshot[];
    if (typeof value.id === "string" || typeof value.runId === "string") {
      return [value as RunSnapshot];
    }
    return Object.values(value).filter(isRecord) as RunSnapshot[];
  }
  return [];
}

function compareRuns(left: RunSnapshot, right: RunSnapshot): number {
  const timeComparison = compareTime(timeOf(left), timeOf(right));
  if (timeComparison !== 0) return timeComparison;
  return String(runIdOf(left) ?? "").localeCompare(
    String(runIdOf(right) ?? ""),
  );
}

function timeOf(run: RunSnapshot): unknown {
  return run.startedAt ?? run.createdAt ?? run.updatedAt;
}

function compareTime(left: unknown, right: unknown): number {
  if (typeof left === "number" && typeof right === "number")
    return left - right;
  if (typeof left === "string" && typeof right === "string")
    return left.localeCompare(right);
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return String(left).localeCompare(String(right));
}

function runIdOf(run: RunSnapshot): string | undefined {
  if (typeof run.id === "string") return run.id;
  if (typeof run.runId === "string") return run.runId;
  return undefined;
}

async function readAppendPayload(
  parsed: ParsedArgs,
  cwd: string,
  deps: CliDeps,
): Promise<unknown> {
  const jsonValue = option(parsed, "json");
  const fileOptions = [
    ...allOptions(parsed, "file"),
    ...allOptions(parsed, "plan"),
  ];
  const positionalFile = parsed.positionals[1];
  if (parsed.positionals.length > 2) {
    throw new UsageError(`unexpected argument "${parsed.positionals[2]}"`);
  }
  if (fileOptions.length > 1) {
    throw new UsageError("use only one of --file or --plan");
  }
  const sources = [jsonValue, fileOptions[0], positionalFile].filter(
    (value): value is string => value !== undefined,
  );
  if (sources.length === 0) {
    throw new UsageError(
      "append requires --json, --file, --plan or a file path",
    );
  }
  if (sources.length > 1) {
    throw new UsageError("append accepts exactly one wave source");
  }

  let text: string;
  if (jsonValue !== undefined) {
    text = jsonValue;
  } else {
    const path = sources[0] as string;
    if (path === "-") {
      text = await (deps.readStdin ?? defaultReadStdin)();
    } else {
      const resolved = resolve(cwd, path);
      try {
        text = await readUtf8(Bun.file(resolved));
      } catch (error) {
        if (isNotFound(error))
          throw new NotFoundError(`waves file not found: ${resolved}`);
        throw new CliError(
          `cannot read waves file ${resolved}: ${message(error)}`,
        );
      }
    }
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`append payload is not valid JSON: ${message(error)}`);
  }
  return payload;
}

async function resolveMessage(
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<string> {
  const messageValues = allOptions(parsed, "message");
  const promptValues = allOptions(parsed, "prompt");
  if (messageValues.length > 0 && promptValues.length > 0) {
    throw new UsageError("use only one of --message or --prompt");
  }
  const flagText =
    messageValues.length > 0
      ? messageValues[messageValues.length - 1]
      : promptValues[0];
  const positionalText = parsed.positionals[2];
  const useStdin = parsed.flags.has("stdin");
  const provided = [flagText, positionalText, useStdin ? "" : undefined].filter(
    (value) => value !== undefined,
  );
  if (provided.length === 0) {
    throw new UsageError(
      "send requires --message, --prompt, --stdin or a message argument",
    );
  }
  if (provided.length > 1) {
    throw new UsageError("send accepts exactly one message source");
  }

  const text = useStdin
    ? await (deps.readStdin ?? defaultReadStdin)()
    : (flagText ?? positionalText ?? "");
  const normalized = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  if (normalized.trim().length === 0) {
    throw new UsageError("message cannot be empty");
  }
  return normalized;
}

async function defaultReadStdin(): Promise<string> {
  return readUtf8(Bun.stdin);
}

interface InteractiveAttachOptions {
  client: ClientLike;
  runId: string;
  agentId: string;
  delivery?: "steer" | "queue";
  after?: number;
  timeoutMs?: number;
  pollMs?: number;
  stdout: Writer;
  stderr: Writer;
  deps: CliDeps;
}

async function interactiveAttach(
  options: InteractiveAttachOptions,
): Promise<void> {
  let stopped = false;
  let failure: unknown;
  const watching = watchRun({
    client: options.client,
    runId: options.runId,
    ...(options.after !== undefined ? { after: options.after } : {}),
    agentId: options.agentId,
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.deps.sleep !== undefined ? { sleep: options.deps.sleep } : {}),
    ...(options.deps.now !== undefined ? { now: options.deps.now } : {}),
    write: options.stdout,
    shouldStop: () => stopped,
  }).catch((error) => {
    failure = error;
    stopped = true;
  });

  const readline = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    for await (const line of readline) {
      if (line.trim().length === 0) continue;
      const messageId = options.deps.randomUUID
        ? options.deps.randomUUID()
        : crypto.randomUUID();
      const result = await options.client.send(options.runId, options.agentId, {
        prompt: line,
        delivery: options.delivery ?? "queue",
        messageId,
      });
      const receipt =
        result && typeof result === "object" && "receipt" in result
          ? (result as { receipt?: unknown }).receipt
          : undefined;
      options.stderr.write(
        `${stableStringify({ agentId: options.agentId, messageId, receipt: receipt ?? null }, true)}\n`,
      );
    }
  } finally {
    stopped = true;
    readline.close();
    await watching;
  }
  if (failure !== undefined) throw failure;
}

function filterLimits(value: unknown, group: string | undefined): unknown {
  if (group === undefined || !isRecord(value)) return value;
  const raw = value as Record<string, unknown>;
  if (Array.isArray(raw.groups)) {
    return {
      ...raw,
      groups: raw.groups.filter((entry) => {
        if (!isRecord(entry)) return false;
        return (
          entry.id === group || entry.group === group || entry.name === group
        );
      }),
    };
  }
  if (isRecord(raw.groups)) {
    const groupValue = (raw.groups as Record<string, unknown>)[group];
    if (groupValue === undefined) return raw;
    return isRecord(groupValue)
      ? { group, ...groupValue }
      : { group, value: groupValue };
  }
  return raw;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isNotFound(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ENOENT",
  );
}

function installServerSignals(handle: ServerHandle): void {
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } catch {
      // The daemon may already have been torn down.
    }
  };
  const onSignal = (): void => {
    void shutdown().finally(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

export type { WaveSpec };
