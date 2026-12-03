import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import {
  allOptions,
  option,
  parseIntegerOption,
  requirePositional,
  type ParsedArgs,
} from "./args";
import { runBoardCommand, type BoardCommandOptions } from "./board-command";
import { resolveChatProjectDir, runChatCommand } from "./chat";
import { closeClient, connectClient } from "./client";
import {
  startServer,
  composeProviders,
  daemonLockPath,
  waitForLockRelease,
  type ComposeOptions,
  type ServerHandle,
} from "./compose";
import {
  assertShortSocketPath,
  loadConfig,
  profileSummaries,
  resolveDefaultProfile,
  resolveSocketPath,
  resolveStateDir,
  trustProjectConfig,
  type Env,
  type LoadedConfig,
} from "./config";
import {
  configTrustPath,
  discoverConfig,
  resolveAgentflowHome,
  type ConfigSource,
} from "./config-discovery";
import { runDoctor } from "./doctor";
import { listModelCatalogues } from "./models";
import {
  CliError,
  ConfigError,
  NotFoundError,
  TimeoutError,
  UsageError,
  exitCodeFor,
  formatError,
} from "./errors";
import { createFlow, normalizeWaves } from "./flow";
import { CLI_VERSION, renderCommandHelp, renderMainHelp } from "./help";
import { runInitCommand } from "./init";
import { inspectRuns, readRunLogs } from "./inspection";
import { stableStringify, writeJson } from "./json";
import {
  applyStateImport,
  planStateImport,
  StateImportError,
} from "./state-import";
import { emitArtifact } from "./output";
import {
  COMMAND_OPTION_DEFINITIONS,
  asUsageError,
  buildProgram,
  normalizeArgv,
  parsedArgsFromCommand,
} from "./program";
import {
  allocateIsolatedService,
  assertApproval,
  assertPositionalCount,
  createDebugSink,
  drainDaemon,
  isDrainTimeout,
  normalizeRuns as normalizeRunLookups,
  operationResult,
  parseConcurrency,
  parseDuration,
  parseRetrySelection,
  pollUntil,
  readJsonSource,
  readWorkflowInput,
  resolveRunReference,
  routeAmend,
  routeContinue,
  routeLimit,
  routePause,
  routeRetry,
  runScript,
  timeoutError,
  workflowTemplateSources,
  type DebugSink,
  type RoutedRuntime,
} from "./routing";
import { loadScript } from "./script";
import { runSkillCommand } from "./skills/command";
import { readUtf8 } from "./text";
import type { ClientLike, FlowFacade, WaveSpec, Writer } from "./types";
import {
  defaultGlobalRoot,
  runUpdate,
  type UpdateDependencies,
  resolveBunExecutable,
} from "./update";
import {
  discoverWorkflowTemplates,
  loadWorkflowTemplateModule,
  planWorkflowTemplate,
  type DiscoveredWorkflowTemplate,
} from "./workflow-templates";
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
  /** Trust an executable project config (`config trust`); tests override it. */
  trustConfig?: typeof trustProjectConfig;
  /** Read-only config discovery for `config show`. */
  discoverConfig?: typeof discoverConfig;
  /** Distribution commands; tests override them to avoid network or writes. */
  runSkillCommand?: typeof runSkillCommand;
  runUpdate?: typeof runUpdate;
  /** Update dependencies injected for `update` (fetch, Bun runner, global root). */
  updateDeps?: Partial<UpdateDependencies>;
  /** Workflow template helpers; absent modules report that they are unavailable. */
  discoverWorkflowTemplates?: typeof discoverWorkflowTemplates;
  planWorkflowTemplate?: typeof planWorkflowTemplate;
  /** Explicit project-scoped loader for the optional workflow strategy package. */
  loadWorkflowTemplateModule?: typeof loadWorkflowTemplateModule;
}

interface CommandContext {
  parsed: ParsedArgs;
  cwd: string;
  env: Env;
  stdout: Writer;
  stderr: Writer;
  compact: boolean;
  quiet: boolean;
  debug: DebugSink;
}

interface ConnectedContext {
  client: ClientLike;
  loaded: LoadedConfig;
  socketPath: string;
  defaultProfile?: string;
}

interface WorkflowCommandContext {
  cwd: string;
  env: Env;
  stdout: Writer;
  compact: boolean;
  deps: CliDeps;
  /** Connection helper: only `workflow run` needs a daemon. */
  withClient: <T>(
    fn: (connected: ConnectedContext) => Promise<T>,
  ) => Promise<T>;
}

export async function runCli(deps: CliDeps = {}): Promise<number> {
  const argv = normalizeArgv(deps.argv ?? []);
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? Bun.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const debug =
    env.AGENTFLOW_DEBUG === "1" || argv.some((token) => token === "--debug");
  const isTTY = deps.isTTY ?? process.stdin.isTTY === true;
  const io = { cwd, env, stdout, stderr, isTTY, deps, debug };
  let exitCode = 0;

  const program = buildProgram();
  program.action(function (this: Command) {
    const parsed = parsedArgsFromCommand(this, argv);
    if (parsed.flags.has("version")) {
      stdout.write(`agentflow ${CLI_VERSION}\n`);
      return;
    }
    if (parsed.flags.has("help")) {
      const topic = parsed.positionals[0];
      stdout.write(
        topic === undefined ? renderMainHelp() : renderCommandHelp(topic),
      );
      return;
    }
    if (parsed.positionals.length === 0) {
      stderr.write(renderMainHelp());
      exitCode = 2;
      return;
    }
    throw new UsageError(
      `unknown command "${parsed.positionals[0]}"`,
      "run agentflow --help",
    );
  });

  for (const name of Object.keys(COMMAND_OPTION_DEFINITIONS)) {
    const command = program.commands.find(
      (candidate) => candidate.name() === name,
    );
    if (!command) throw new Error(`missing command definition: ${name}`);
    command.action(async function (this: Command) {
      const parsed = parsedArgsFromCommand(this, argv);
      if (parsed.flags.has("version")) {
        stdout.write(`agentflow ${CLI_VERSION}\n`);
        return;
      }
      if (parsed.flags.has("help")) {
        stdout.write(renderCommandHelp(name));
        return;
      }
      exitCode = await executeCommand(parsed, io);
    });
  }

  const helpCommand = program.commands.find(
    (candidate) => candidate.name() === "help",
  );
  if (!helpCommand) throw new Error("missing help command definition");
  helpCommand.action(function (this: Command) {
    const parsed = parsedArgsFromCommand(this, argv);
    if (parsed.flags.has("version")) {
      stdout.write(`agentflow ${CLI_VERSION}\n`);
      return;
    }
    if (parsed.positionals.length > 1) {
      throw new UsageError("help accepts at most one command name");
    }
    const topic = parsed.positionals[0];
    stdout.write(
      topic === undefined || topic === "help"
        ? renderMainHelp()
        : renderCommandHelp(topic),
    );
  });

  try {
    await program.parseAsync(argv, { from: "user" });
    return exitCode;
  } catch (error) {
    const normalized = asUsageError(error);
    stderr.write(formatError(normalized, debug));
    return exitCodeFor(normalized);
  }
}

interface CommandIo {
  cwd: string;
  env: Env;
  stdout: Writer;
  stderr: Writer;
  isTTY: boolean;
  deps: CliDeps;
  /** `--debug` or AGENTFLOW_DEBUG=1, available even when parsing fails. */
  debug: boolean;
}

async function executeCommand(
  parsed: ParsedArgs,
  io: CommandIo,
): Promise<number> {
  const { cwd, env, stdout, stderr, isTTY, deps } = io;
  const command = parsed.command;
  const debug = createDebugSink(
    stderr,
    io.debug || parsed.flags.has("debug"),
    deps.now ?? Date.now,
  );
  const context: CommandContext = {
    parsed,
    cwd,
    env,
    stdout,
    stderr,
    compact: parsed.flags.has("compact"),
    quiet: parsed.flags.has("quiet"),
    debug,
  };
  debug("cli", "command.start", { command });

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
      ...(deps.randomUUID !== undefined ? { randomUUID: deps.randomUUID } : {}),
    });

  switch (command) {
    case "serve": {
      const loaded = await getConfig();
      selectedProfile(loaded);
      const isolate = parsed.flags.has("isolate");
      if (
        isolate &&
        (option(parsed, "socket") !== undefined ||
          option(parsed, "state-dir") !== undefined)
      ) {
        throw new UsageError(
          "--isolate allocates its own state directory and socket; do not combine it with --socket or --state-dir",
        );
      }
      const isolated = isolate ? allocateIsolatedService({ env }) : undefined;
      const stateDir =
        isolated?.stateDir ??
        resolveStateDir(loaded.config, {
          cwd,
          env,
          flag: option(parsed, "state-dir"),
        });
      const socketPath = isolated?.socketPath ?? socketFor(loaded);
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
      // One safe startup record on stdout so a caller can address this daemon
      // without guessing a shared default path. Diagnostics stay on stderr.
      writeJson(
        context.stdout,
        {
          pid: process.pid,
          socketPath: handle.socketPath,
          stateDir: handle.stateDir,
          defaultProfile: handle.defaultProfile,
          profiles: Object.keys(loaded.config.profiles).sort(),
          isolated: isolate,
        },
        context.compact,
      );
      context.debug("serve", "ready", {
        pid: process.pid,
        socketPath: handle.socketPath,
        stateDir: handle.stateDir,
        defaultProfile: handle.defaultProfile,
        isolated: isolate,
      });
      if (!context.quiet) {
        context.stderr.write(`agentflow: serving on ${handle.socketPath}\n`);
      }
      if (deps.startServer === undefined) {
        installServerSignals(handle, { stderr: context.stderr });
      }
      return 0;
    }

    case "run": {
      const scriptPath = requirePositional(parsed, 0, "script path");
      if (parsed.positionals.length > 1) {
        throw new UsageError(`unexpected argument "${parsed.positionals[1]}"`);
      }
      const name = option(parsed, "name");
      if (name !== undefined && name.trim().length === 0) {
        throw new UsageError("--name cannot be empty");
      }
      const loader = deps.loadScript ?? loadScript;
      let runExitCode = 0;
      await withClient(
        async ({ client, loaded, socketPath, defaultProfile }) => {
          const invocationId =
            deps.randomUUID !== undefined
              ? deps.randomUUID()
              : crypto.randomUUID();
          const runIds: string[] = [];
          // The main invocation identity is known before the script runs, so a
          // debug caller can tail `logs` while work is still starting. It is
          // diagnostics only: stdout stays reserved for the result.
          context.debug("run", "invocation.start", { invocationId });
          const stateDirForInfo = (): string =>
            resolveStateDir(loaded.config, {
              cwd,
              env,
              flag: option(parsed, "state-dir"),
            });
          let outcome: Awaited<ReturnType<typeof runScript>>;
          try {
            outcome = await runScript({
              scriptPath,
              cwd,
              client,
              invocationId,
              runIds,
              ...(name !== undefined ? { name } : {}),
              load: loader,
              flowOptions: {
                cwd,
                ...(defaultProfile !== undefined ? { defaultProfile } : {}),
                ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
                ...(deps.now !== undefined ? { now: deps.now } : {}),
                ...(deps.randomUUID !== undefined
                  ? { randomUUID: deps.randomUUID }
                  : {}),
              },
            });
          } catch (error) {
            // A regular run keeps the uncaught-error contract. Opting into
            // --service-info asks for one machine record even when the script
            // started work and then failed.
            if (!parsed.flags.has("service-info")) throw error;
            const code = safeErrorCode(error);
            writeJson(
              context.stdout,
              {
                invocationId,
                runIds,
                socketPath,
                stateDir: stateDirForInfo(),
                result: null,
                status: "failed",
                error: { code, status: "failed" },
              },
              context.compact,
            );
            context.debug("run", "service-info.error", {
              invocationId,
              runIds,
              code,
            });
            runExitCode = exitCodeFor(error);
            return;
          }
          const { result, provenance } = outcome;
          if (parsed.flags.has("service-info")) {
            // One envelope, one JSON document: the script result stays intact
            // (including an array) under `result`.
            writeJson(
              context.stdout,
              {
                invocationId,
                runIds,
                socketPath,
                stateDir: stateDirForInfo(),
                result: result === undefined ? null : result,
              },
              context.compact,
            );
            context.debug("run", "service-info", {
              invocationId,
              runIds,
              socketPath,
              stateDir: stateDirForInfo(),
            });
            return;
          }
          if (result !== undefined) {
            writeJson(context.stdout, result, context.compact);
            context.debug("run", "complete", {
              invocationId,
              runIds,
              resultType: Array.isArray(result) ? "array" : typeof result,
            });
            return;
          }
          // No script result: still report the applied naming/provenance so a
          // named run is discoverable from the output.
          if (
            provenance.defaults instanceof Array &&
            provenance.defaults.length > 0 &&
            !context.quiet
          ) {
            context.stderr.write(
              `${stableStringify(provenance, context.compact)}\n`,
            );
          }
          context.debug("run", "complete", {
            invocationId,
            runIds,
            resultType: "undefined",
          });
        },
      );
      return runExitCode;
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
        writeJson(context.stdout, await client.status(runId), context.compact);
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
      const waves = normalizeWaves(await readAppendPayload(parsed, cwd, deps));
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

    case "stop":
    case "pause": {
      const runId = requirePositional(parsed, 0, "run ID");
      assertPositionalCount(parsed.positionals, 1, command);
      await withClient(async ({ client }) => {
        const operation = await routePause({ client, runId });
        writeJson(
          context.stdout,
          operationResult(command, operation),
          context.compact,
        );
      });
      return 0;
    }

    case "continue": {
      const runId = requirePositional(parsed, 0, "run ID");
      assertPositionalCount(parsed.positionals, 1, "continue");
      await withClient(async ({ client }) => {
        const operation = await routeContinue({ client, runId });
        writeJson(
          context.stdout,
          operationResult("continue", operation),
          context.compact,
        );
      });
      return 0;
    }

    case "retry": {
      const runId = requirePositional(parsed, 0, "run ID");
      assertPositionalCount(parsed.positionals, 1, "retry");
      const selection = parseRetrySelection(parsed.flags);
      await withClient(async ({ client }) => {
        const operation = await routeRetry({ client, runId, selection });
        writeJson(
          context.stdout,
          operationResult("retry", operation),
          context.compact,
        );
      });
      return 0;
    }

    case "limit": {
      const runId = requirePositional(parsed, 0, "run ID");
      assertPositionalCount(parsed.positionals, 1, "limit");
      const maxConcurrent = parseConcurrency(option(parsed, "concurrency"));
      await withClient(async ({ client }) => {
        const operation = await routeLimit({ client, runId, maxConcurrent });
        writeJson(
          context.stdout,
          operationResult("limit", operation, { maxConcurrent }),
          context.compact,
        );
      });
      return 0;
    }

    case "amend": {
      const runId = requirePositional(parsed, 0, "run ID");
      assertPositionalCount(parsed.positionals, 1, "amend");
      const apply = parsed.flags.has("apply");
      const newRunId = option(parsed, "new-run-id");
      if (newRunId !== undefined && !apply) {
        throw new UsageError(
          "--new-run-id requires --apply; a preview creates nothing",
        );
      }
      const input = await readJsonSource({
        inline: option(parsed, "json"),
        file: option(parsed, "plan"),
        readStdin: deps.readStdin ?? defaultReadStdin,
        readFile: (path) => readFileOrThrow(resolve(cwd, path), "plan"),
        label: "amend",
      });
      await withClient(async ({ client }) => {
        const operation = await routeAmend({
          client,
          runId,
          amendment: {
            input,
            ...(newRunId !== undefined ? { newRunId } : {}),
            apply,
          },
        });
        writeJson(
          context.stdout,
          operationResult("amend", operation, {
            applied: apply,
            ...(newRunId !== undefined ? { newRunId } : {}),
          }),
          context.compact,
        );
      });
      return 0;
    }

    case "shutdown": {
      const graceMs = parseDuration(option(parsed, "grace"), "--grace");
      return await withClient(async ({ client }) => {
        const report = await drainDaemon(client, graceMs);
        writeJson(context.stdout, report, context.compact);
        // A grace deadline is a timeout, not a success: admitted or uncertain
        // work was preserved for reconciliation.
        return isDrainTimeout(report) ? 4 : 0;
      });
    }

    case "restart": {
      const graceMs = parseDuration(option(parsed, "grace"), "--grace");
      const waitMs = parseDuration(option(parsed, "wait"), "--wait") ?? 30_000;
      const runtime: RoutedRuntime = {
        ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      };
      const loaded = await getConfig();
      selectedProfile(loaded);
      const stateDir = resolveStateDir(loaded.config, {
        cwd,
        env,
        flag: option(parsed, "state-dir"),
      });
      const socketPath = socketFor(loaded);

      // 1. Drain the running daemon. An unreachable socket means there is no
      //    old generation to stop; a drain that times out still has to release
      //    its lock before a replacement starts, so keep waiting for it.
      let drainReport: unknown = null;
      let connected = false;
      try {
        const client = await connect({ socketPath });
        connected = true;
        try {
          drainReport = await drainDaemon(client, graceMs);
        } finally {
          await closeClient(client);
        }
      } catch (error) {
        if (!isConnectionFailure(error)) throw error;
        connected = false;
        drainReport = { outcome: "absent", reason: message(error) };
      }

      // 2. Never start while the previous generation still owns the lock.
      if (connected) {
        const released = await waitForLockRelease(stateDir, {
          timeoutMs: waitMs,
          ...runtime,
        });
        if (!released) {
          throw timeoutError(
            `release of ${daemonLockPath(stateDir)} before restart`,
            waitMs,
          );
        }
      }

      // 3. Start the replacement with the same config, home, state and socket.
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
        installServerSignals(handle, { stderr: context.stderr });
      }
      writeJson(
        context.stdout,
        {
          restarted: true,
          socketPath: handle.socketPath,
          stateDir: handle.stateDir,
          defaultProfile: handle.defaultProfile,
          previous: drainReport,
        },
        context.compact,
      );
      return 0;
    }

    case "inspect":
    case "logs": {
      assertPositionalCount(parsed.positionals, 1, command);
      const { config } = await getConfig();
      const stateDir = resolveStateDir(config, {
        cwd,
        env,
        flag: option(parsed, "state-dir"),
      });
      const shared = {
        stateDir,
        out: context.stdout,
        err: context.stderr,
        json: parsed.flags.has("json") || context.compact,
        agent: option(parsed, "agent"),
        after: option(parsed, "after"),
        limit: option(parsed, "limit"),
        follow: parsed.flags.has("follow"),
      };
      if (command === "inspect") {
        await inspectRuns({
          ...shared,
          selector: parsed.positionals[0],
          project: option(parsed, "project"),
          phase: option(parsed, "phase"),
          round: option(parsed, "round"),
          failed: parsed.flags.has("failed"),
        });
      } else {
        const page = await readRunLogs({
          ...shared,
          run: requirePositional(
            parsed,
            0,
            "run id, invocation id or attempt id",
          ),
          step: option(parsed, "step"),
          level: option(parsed, "level"),
        });
        context.debug("logs", "page", {
          scope: page.scope,
          runId: page.runId,
          runIds: page.runIds,
          records: page.records.length,
          hasNext: page.nextCursor !== null,
          atEnd: page.atEnd,
        });
      }
      return 0;
    }

    case "state": {
      assertPositionalCount(parsed.positionals, 1, "state");
      if (parsed.positionals[0] !== "import") {
        throw new UsageError("state requires the import subcommand");
      }
      const from = option(parsed, "from");
      if (from === undefined)
        throw new UsageError("state import requires --from");
      if (parsed.flags.has("apply") && parsed.flags.has("dry-run")) {
        throw new UsageError("choose either --apply or --dry-run");
      }
      const { config } = await getConfig();
      const to =
        option(parsed, "to") ??
        resolveStateDir(config, {
          cwd,
          env,
          flag: option(parsed, "state-dir"),
        });
      try {
        const migrate = parsed.flags.has("apply")
          ? applyStateImport
          : planStateImport;
        const result = migrate({
          from: resolve(cwd, from),
          to: resolve(cwd, to),
        });
        writeJson(context.stdout, result, context.compact);
        return result.ok ? 0 : 1;
      } catch (error) {
        if (error instanceof StateImportError && error.code === "not_found") {
          throw new NotFoundError(error.message);
        }
        throw error;
      }
    }

    case "config": {
      return await runConfigCommand(parsed, {
        cwd,
        env,
        stdout: context.stdout,
        stderr: context.stderr,
        compact: context.compact,
        deps,
      });
    }

    case "init": {
      const result = await runInitCommand({ args: parsed, cwd });
      writeJson(context.stdout, result, context.compact);
      return result.ok ? 0 : 1;
    }

    case "workflow": {
      return await runWorkflowCommand(parsed, {
        cwd,
        env,
        stdout: context.stdout,
        compact: context.compact,
        deps,
        withClient,
      });
    }

    case "skill": {
      const runSkill = deps.runSkillCommand ?? runSkillCommand;
      const result = await runSkill({
        args: parsed,
        cwd,
        env,
        version: CLI_VERSION,
      });
      writeJson(context.stdout, result, context.compact);
      // A skill command that planned or refused to change files is not a
      // failure; only an install that reported an error is.
      return result.ok ? 0 : 1;
    }

    case "update": {
      const runUpdateImpl = deps.runUpdate ?? runUpdate;
      const result = await runUpdateImpl({
        ...(option(parsed, "version") !== undefined
          ? { version: option(parsed, "version") }
          : {}),
        ...(parsed.flags.has("check") ? { check: true } : {}),
        cwd,
        env,
        entrypoint: process.argv[1],
        minimumBun: "1.4.5",
        deps: updateDependencies(deps, env),
      });
      writeJson(
        context.stdout,
        {
          ...result,
          ...(result.action === "installed" && parsed.flags.has("with-skills")
            ? { skills: await updateSkills(parsed, { cwd, env, deps }) }
            : {}),
        },
        context.compact,
      );
      return result.ok ? 0 : 1;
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

    case "models": {
      assertPositionalCount(parsed.positionals, 0, "models");
      const loaded = await getConfig();
      const requested = option(parsed, "profile");
      const all = parsed.flags.has("all");
      if (all && requested !== undefined)
        throw new UsageError("models accepts --all or --profile");
      const configured = selectedProfile(loaded);
      const ids =
        all || configured === undefined
          ? Object.keys(loaded.config.profiles).sort()
          : [configured];
      const profiles = Object.fromEntries(
        ids.map((id) => [id, loaded.config.profiles[id]!]),
      );
      const providers = await composeProviders({
        config: { ...loaded.config, profiles, defaultProfile: undefined },
        cwd,
        env,
        ...(ids[0] === undefined ? {} : { profile: ids[0] }),
      });
      const result = await listModelCatalogues(providers, configured);
      writeJson(context.stdout, result, context.compact);
      return result.ok ? 0 : 5;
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
        writeJson(context.stdout, filterLimits(limits, group), context.compact);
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

    case "connect": {
      // Local chat is independent of the daemon and providers. It only needs
      // the selected project's config and state directory.
      const projectFlag = option(parsed, "project");
      const projectCwd =
        projectFlag === undefined
          ? cwd
          : resolveChatProjectDir(projectFlag, cwd, env);
      const { config } =
        projectFlag === undefined
          ? await getConfig()
          : await (deps.loadConfig ?? loadConfig)({
              cwd: projectCwd,
              env,
              explicitPath: option(parsed, "config"),
            });
      const stateDir = resolveStateDir(config, {
        cwd: projectCwd,
        env,
        flag: option(parsed, "state-dir"),
      });
      return await runChatCommand({
        args: parsed,
        cwd: projectCwd,
        stateDir,
        stdout: context.stdout,
        stderr: context.stderr,
        compact: context.compact,
        quiet: context.quiet,
        ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      });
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

/**
 * A run record from the `runs` listing. Kept structural and loose on purpose:
 * the command preserves legacy wire shapes and only sorts by known timestamps,
 * so it must not pretend every listing entry is a typed `RunSnapshot`.
 */
type RunListingRecord = {
  id?: unknown;
  runId?: unknown;
  startedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  [key: string]: unknown;
};

function normalizeRuns(value: unknown): RunListingRecord[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    if (Array.isArray(value.runs)) return value.runs.filter(isRecord);
    if (typeof value.id === "string" || typeof value.runId === "string") {
      return [value];
    }
    return Object.values(value).filter(isRecord);
  }
  return [];
}

function compareRuns(left: RunListingRecord, right: RunListingRecord): number {
  const timeComparison = compareTime(timeOf(left), timeOf(right));
  if (timeComparison !== 0) return timeComparison;
  return String(runIdOf(left) ?? "").localeCompare(
    String(runIdOf(right) ?? ""),
  );
}

function timeOf(run: RunListingRecord): unknown {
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

function runIdOf(run: RunListingRecord): string | undefined {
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

/**
 * Graceful stop for `serve`. SIGINT/SIGTERM drain the embedded core handle so
 * admitted steps settle and checkpoints commit; the exit code and stderr
 * report what actually happened. A drain error is never turned into success.
 */
function installServerSignals(
  handle: ServerHandle,
  options: { graceMs?: number; stderr?: Writer } = {},
): void {
  let stopping = false;
  const stop = async (signal: NodeJS.Signals): Promise<number> => {
    const stderr = options.stderr ?? process.stderr;
    try {
      if (typeof handle.drain === "function") {
        const report = await handle.drain(
          options.graceMs === undefined ? {} : { graceMs: options.graceMs },
        );
        if (isRecord(report) && isDrainTimeout(report as { outcome: string })) {
          stderr.write(
            `agentflow: ${signal} drain reached its grace deadline; admitted or uncertain work was preserved for reconciliation\n`,
          );
          return 4;
        }
      } else {
        // Older host handles only expose close(); report the weaker path.
        stderr.write(
          `agentflow: ${signal} stopping without a bounded drain (handle has no drain())\n`,
        );
        await handle.close();
      }
      return 0;
    } catch (error) {
      stderr.write(`agentflow: ${signal} drain failed: ${message(error)}\n`);
      return 1;
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    void stop(signal).then(
      (code) => process.exit(code),
      (error: unknown) => {
        process.stderr.write(
          `agentflow: ${signal} drain failed: ${message(error)}\n`,
        );
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));
}

/** Treat an unreachable socket as "no old daemon" for `restart` only. */
function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof CliError &&
    error.message.startsWith("cannot connect to local AgentFlow daemon")
  ) {
    return true;
  }
  return (
    "code" in error &&
    error.code === "ipc" &&
    error.message.startsWith("could not connect to ")
  );
}

async function readFileOrThrow(path: string, label: string): Promise<string> {
  try {
    return await readUtf8(Bun.file(path));
  } catch (error) {
    if (isNotFound(error))
      throw new NotFoundError(`${label} file not found: ${path}`);
    throw new CliError(`cannot read ${label} file ${path}: ${message(error)}`);
  }
}

interface ConfigCommandContext {
  cwd: string;
  env: Env;
  stdout: Writer;
  stderr: Writer;
  compact: boolean;
  deps: CliDeps;
}

/**
 * `agentflow config trust [path] | show`.
 *
 * `trust` records a grant for one exact file hash; `show` reports the read-only
 * discovery plan. Neither subcommand executes the config.
 */
async function runConfigCommand(
  parsed: ParsedArgs,
  context: ConfigCommandContext,
): Promise<number> {
  const subcommand = parsed.positionals[0];
  const target = parsed.positionals[1];
  if (parsed.positionals.length > 2) {
    throw new UsageError(`unexpected argument "${parsed.positionals[2]}"`);
  }
  const { cwd, env, stdout, compact, deps } = context;

  if (subcommand === "trust") {
    const trust = deps.trustConfig ?? trustProjectConfig;
    const path = target ?? option(parsed, "config");
    if (path === undefined) {
      throw new UsageError(
        "config trust needs a config path",
        "run `agentflow config trust ./agentflow.ts`",
      );
    }
    const result = await trust(path, { env });
    writeJson(stdout, result, compact);
    if (!result.trusted) {
      throw new ConfigError(
        `refusing to trust ${result.path}: ${result.reason}`,
      );
    }
    return 0;
  }

  if (subcommand === "show") {
    const discover = deps.discoverConfig ?? discoverConfig;
    const plan = await discover({
      cwd,
      env,
      ...(option(parsed, "config") !== undefined
        ? { configFlag: option(parsed, "config") }
        : {}),
    });
    const sources: ConfigSource[] = plan.sources;
    writeJson(
      stdout,
      {
        effective: plan.effective?.path ?? null,
        sources: sources.map((source) => ({
          layer: source.layer,
          path: source.path,
          origin: source.origin,
          format: source.format,
          loader: source.loader,
          trust: source.trust,
          ...(source.reason !== undefined ? { reason: source.reason } : {}),
        })),
        warnings: plan.warnings ?? [],
        trustStore: configTrustPath(env),
      },
      compact,
    );
    return 0;
  }

  throw new UsageError(
    subcommand === undefined
      ? "config needs a subcommand: trust or show"
      : `unknown config subcommand "${subcommand}"`,
    "use `agentflow config trust <path>` or `agentflow config show`",
  );
}

/**
 * `agentflow workflow list|plan|run`.
 *
 * Templates are JSON data: `list` and `plan` never connect to a daemon and
 * never execute template source. Only `run` admits the same plan the preview
 * showed, and only after an optional `--approve` digest check.
 */
async function runWorkflowCommand(
  parsed: ParsedArgs,
  context: WorkflowCommandContext,
): Promise<number> {
  const { cwd, env, stdout, compact, deps } = context;
  const subcommand = parsed.positionals[0];
  const readStdin = deps.readStdin ?? defaultReadStdin;
  const sources = workflowTemplateSources({
    cwd,
    home: resolveAgentflowHome(env),
    ...(option(parsed, "dir") !== undefined
      ? { dir: option(parsed, "dir") as string }
      : {}),
  });

  if (subcommand === "list") {
    assertPositionalCount(parsed.positionals, 1, "workflow list");
    const loadModule =
      deps.loadWorkflowTemplateModule ?? loadWorkflowTemplateModule;
    const module = await loadModule({ cwd });
    const discover =
      deps.discoverWorkflowTemplates ?? discoverWorkflowTemplates;
    const templates = discover(sources, module);
    writeJson(
      stdout,
      {
        sources,
        templates,
        invalid: templates.filter(
          (entry: DiscoveredWorkflowTemplate) => entry.invalid !== undefined,
        ),
      },
      compact,
    );
    return 0;
  }

  if (subcommand === "plan" || subcommand === "run") {
    const name = parsed.positionals[1];
    if (name === undefined) {
      throw new UsageError(
        `workflow ${subcommand} needs a template name`,
        "run `agentflow workflow list` to see available templates",
      );
    }
    assertPositionalCount(parsed.positionals, 2, `workflow ${subcommand}`);
    const loadModule =
      deps.loadWorkflowTemplateModule ?? loadWorkflowTemplateModule;
    const module = await loadModule({ cwd });
    const plan = deps.planWorkflowTemplate ?? planWorkflowTemplate;
    const input = await readWorkflowInput({
      value: option(parsed, "input"),
      cwd,
      readFile: (path: string) => readFileOrThrow(path, "workflow input"),
      readStdin,
    });
    const preview = plan({ sources, name, input, module });
    const approve = option(parsed, "approve");
    if (subcommand === "plan") {
      if (approve !== undefined) {
        throw new UsageError(
          "--approve only applies to `workflow run`",
          "run `agentflow workflow run <name> --approve <digest>`",
        );
      }
      writeJson(stdout, preview, compact);
      return 0;
    }
    // The previewed digest is the only thing an approval binds to; an edited
    // template produces a different digest and refuses the stale approval.
    assertApproval(preview.planDigest, approve);
    return await context.withClient(async ({ client, defaultProfile }) => {
      // The `workflow` strategy takes an already validated RunPlan as its
      // input, so `run` admits exactly the plan the preview returned.
      let started: unknown;
      try {
        started = await client.start({
          strategy: "workflow",
          input: preview.plan,
          name,
          projectDir: cwd,
          ...(defaultProfile !== undefined ? { profile: defaultProfile } : {}),
        });
      } catch (error) {
        throw workflowStrategyError(error);
      }
      writeJson(
        stdout,
        {
          template: name,
          planDigest: preview.planDigest,
          approved: approve !== undefined,
          run: started,
        },
        compact,
      );
      return 0;
    });
  }

  throw new UsageError(
    subcommand === undefined
      ? "workflow needs a subcommand: list, plan or run"
      : `unknown workflow subcommand "${subcommand}"`,
    "use `agentflow workflow list`, `plan <name>` or `run <name>`",
  );
}

/**
 * A daemon started without the optional workflow strategy reports a plain
 * registration error. Add the explicit setup step so `workflow run` is
 * actionable without making the CLI import strategy packages itself.
 */
function workflowStrategyError(error: unknown): unknown {
  const text = message(error);
  if (!text.includes("strategy workflow is not registered")) return error;
  return new ConfigError(
    "the daemon has no workflow strategy registered",
    "install @nones/agentflow-strategy-workflow and register strategies: [workflowStrategy] in the trusted TS/JS config, then restart the daemon",
  );
}

/**
 * `update --with-skills` reinstalls the packaged skills after a successful
 * package change. A skill failure is reported alongside the update result and
 * never turns a successful install into a reported failure.
 */
async function updateSkills(
  parsed: ParsedArgs,
  context: { cwd: string; env: Env; deps: CliDeps },
): Promise<unknown> {
  const runSkill = context.deps.runSkillCommand ?? runSkillCommand;
  const target = option(parsed, "target");
  const scope = option(parsed, "scope");
  const options: Map<string, string[]> = new Map();
  if (target !== undefined) options.set("target", [target]);
  if (scope !== undefined) options.set("scope", [scope]);
  const skillArgs: ParsedArgs = {
    command: "skill",
    positionals: ["install"],
    options,
    flags: new Set(["all"]),
    raw: parsed.raw,
  };
  try {
    const result = await runSkill({
      args: skillArgs,
      cwd: context.cwd,
      env: context.env,
      version: CLI_VERSION,
    });
    return result;
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

/**
 * Defaults for `update`. Bun is run with an exact argv array and a fixed
 * cwd/env; `--check` never reaches `run` because core only installs on apply.
 */
function updateDependencies(deps: CliDeps, env: Env): UpdateDependencies {
  const injected = deps.updateDeps ?? {};
  return {
    fetch:
      injected.fetch ??
      ((url: string, signal: AbortSignal) => globalThis.fetch(url, { signal })),
    run:
      injected.run ??
      (async (
        argv: readonly string[],
        options: { cwd: string; env: Record<string, string | undefined> },
      ) => {
        const child = Bun.spawn({
          cmd:
            argv[0] === "add" ? [resolveBunExecutable(), ...argv] : [...argv],
          cwd: options.cwd,
          env: options.env as Record<string, string>,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { code, stdout, stderr };
      }),
    resolveGlobalRoot:
      injected.resolveGlobalRoot ?? (() => defaultGlobalRoot(env)),
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}

/** Bounded, payload-free error code for a machine service record. */
function safeErrorCode(error: unknown): string {
  const candidate =
    error instanceof CliError
      ? error.code
      : (error as { code?: unknown } | undefined)?.code;
  return typeof candidate === "string" &&
    /^[A-Za-z0-9_.-]{1,64}$/.test(candidate)
    ? candidate
    : "RUNTIME";
}

export type { WaveSpec };
