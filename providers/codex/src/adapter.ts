import {
  buildChildEnv,
  readSettings,
  resolveApprovalPolicy,
  resolveCodexCommand,
  resolveDirectory,
  resolveModel,
  resolveSandbox,
  resolveTimeouts,
} from "./config";
import { CodexConfigError, CodexProcessError } from "./errors";
import { asString, isRecord, JsonLineSplitter, type JsonRecord } from "./json";
import { fetchModelInventory } from "./models";
import type {
  AgentSpec,
  CancelRequest,
  CodexAdapterOptions,
  ModelInventoryAdapter,
  Profile,
  SendRequest,
  SessionConfiguration,
  SpawnLike,
  TurnRequest,
  TurnResult,
} from "./types";

const PENDING = "agentflow-codex-pending-";
const MAX_OUTPUT = 128 * 1024;
const NATIVE_THREAD = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const spawnNative: SpawnLike = (command, options) => {
  const child = Bun.spawn(command, {
    ...options,
    stdin: "pipe",
    stdout: "pipe",
    stderr: options.stderr ?? "ignore",
  });
  return {
    pid: child.pid,
    exited: child.exited,
    stdout: child.stdout,
    stderr: child.stderr ?? null,
    kill: (signal) => child.kill(signal),
    stdin: new WritableStream({
      write(bytes) {
        child.stdin.write(bytes);
        child.stdin.flush();
      },
      close() {
        child.stdin.end();
      },
    }),
  };
};

export class CodexAdapter implements ModelInventoryAdapter {
  readonly id: string;
  private readonly spawn: SpawnLike;
  private readonly active = new Map<string, AbortController>();
  private readonly initial = new Map<string, SessionConfiguration>();

  constructor(private readonly options: CodexAdapterOptions = {}) {
    this.id = options.id ?? "codex";
    this.spawn = options.spawn ?? spawnNative;
  }

  private command() {
    return resolveCodexCommand(Bun.env);
  }

  async listModels(profile: Profile) {
    const { command, argsPrefix } = this.command();
    return fetchModelInventory({
      source: {
        command,
        args: [...argsPrefix, "app-server"],
        cwd: resolveDirectory(profile, process.cwd()),
        env: buildChildEnv(Bun.env),
        spawn: this.spawn,
      },
      timeoutMs: resolveTimeouts(profile, this.options).modelsMs,
      maxPages: 12,
      pageSize: 100,
      collapseVariants: false,
    });
  }

  async doctor(profile: Profile) {
    const models = await this.listModels(profile);
    return { ok: true, modelCount: models.length };
  }

  async open(
    agent: AgentSpec,
    profile: Profile,
    session?: SessionConfiguration,
  ): Promise<string> {
    resolveModel(agent, profile);
    if (session?.permissions?.length) {
      throw new CodexConfigError(
        "Codex exec cannot apply AgentFlow's per-resource session permissions.",
      );
    }
    const token = PENDING + crypto.randomUUID();
    if (session !== undefined) this.initial.set(token, session);
    return token;
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    const { agent, profile, sessionId } = request;
    const initial = sessionId.startsWith(PENDING);
    if (!initial && !NATIVE_THREAD.test(sessionId)) {
      throw new CodexConfigError("Invalid native Codex thread ID.");
    }
    if (this.active.has(sessionId)) {
      return {
        status: "interrupted",
        error: "Another turn owns this Codex session.",
      };
    }
    const { command, argsPrefix } = this.command();
    const settings = readSettings(profile);
    const effort = agent.settings?.reasoningEffort ?? settings.reasoningEffort;
    if (
      effort !== undefined &&
      (typeof effort !== "string" || !/^[a-z0-9_-]+$/i.test(effort))
    ) {
      throw new CodexConfigError("Invalid Codex reasoning effort.");
    }
    const args = [
      ...argsPrefix,
      "--sandbox",
      resolveSandbox(profile, this.options),
      "--ask-for-approval",
      resolveApprovalPolicy(profile, this.options),
      ...(typeof effort === "string"
        ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`]
        : []),
      "exec",
      ...(!initial ? ["resume"] : []),
      "--json",
      "--model",
      resolveModel(agent, profile),
      ...(!initial ? [sessionId] : []),
      "-",
    ];
    const config = request.sessionConfiguration ?? this.initial.get(sessionId);
    if (config?.permissions?.length)
      throw new CodexConfigError(
        "Codex exec cannot apply session permissions.",
      );
    const prompt =
      initial && config?.instructions
        ? `${config.instructions}\n\nAgent task:\n${request.prompt}`
        : request.prompt;
    const controller = new AbortController();
    const limits = resolveTimeouts(profile, this.options);
    const deadline = AbortSignal.timeout(limits.turnMs);
    const signal = AbortSignal.any([
      controller.signal,
      deadline,
      ...(request.signal ? [request.signal] : []),
    ]);
    signal.throwIfAborted();
    const child = this.spawn([command, ...args], {
      cwd: agent.cwd,
      env: buildChildEnv(Bun.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.active.set(sessionId, controller);
    const keys = [sessionId];
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), limits.killGraceMs);
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    const send = async () => {
      const writer = child.stdin?.getWriter();
      if (!writer) throw new CodexProcessError("Codex stdin is unavailable.");
      await writer.write(new TextEncoder().encode(prompt));
      await writer.close();
    };
    let text: string | undefined;
    let complete = false;
    let seenThread: string | undefined;
    const consume = (event: JsonRecord) => {
      if (event.type === "thread.started") {
        const thread = asString(event.thread_id);
        if (
          !thread ||
          !NATIVE_THREAD.test(thread) ||
          (!initial && thread !== sessionId)
        ) {
          throw new CodexProcessError(
            "Codex returned an unexpected thread identity.",
          );
        }
        seenThread = thread;
        if (!this.active.has(thread)) {
          keys.push(thread);
          this.active.set(thread, controller);
        }
        request.onReceipt?.(thread, thread);
        this.initial.delete(sessionId);
      } else if (
        event.type === "item.completed" &&
        isRecord(event.item) &&
        event.item.type === "agent_message" &&
        typeof event.item.text === "string"
      ) {
        if (event.item.text.length > MAX_OUTPUT)
          throw new CodexProcessError(
            "Codex reply exceeded the retained output limit.",
          );
        text = event.item.text;
      } else if (event.type === "turn.completed") {
        complete = true;
      }
    };
    const read = async () => {
      if (!child.stdout)
        throw new CodexProcessError("Codex event stream is unavailable.");
      const splitter = new JsonLineSplitter();
      const decode = new TextDecoder();
      for await (const chunk of child.stdout) {
        for (const line of splitter.push(
          decode.decode(chunk, { stream: true }),
        ))
          consume(line);
      }
      for (const line of splitter.push(decode.decode())) consume(line);
      for (const line of splitter.flush()) consume(line);
    };
    try {
      const aborted = new Promise<never>((_, reject) => {
        if (signal.aborted)
          reject(new CodexProcessError("Codex turn was cancelled."));
        else
          signal.addEventListener(
            "abort",
            () => reject(new CodexProcessError("Codex turn was cancelled.")),
            { once: true },
          );
      });
      const [code] = await Promise.race([
        Promise.all([child.exited, read(), send()]),
        aborted,
      ]);
      if (
        signal.aborted ||
        code !== 0 ||
        !complete ||
        seenThread === undefined
      ) {
        return {
          status: "interrupted",
          error: "Codex did not report a conclusive completed turn.",
        };
      }
      let artifacts: Record<string, unknown> | undefined;
      try {
        const value: unknown = JSON.parse(text ?? "");
        if (isRecord(value) && isRecord(value.artifacts))
          artifacts = value.artifacts;
      } catch {
        // Plain assistant text is a valid result.
      }
      return {
        status: "succeeded",
        ...(text === undefined ? {} : { text }),
        ...(artifacts === undefined ? {} : { artifacts }),
      };
    } catch {
      controller.abort();
      await Promise.race([child.exited, Bun.sleep(limits.killGraceMs + 100)]);
      return {
        status: "interrupted",
        error: "Codex stopped before a verifiable result.",
      };
    } finally {
      signal.removeEventListener("abort", stop);
      if (killTimer !== undefined) clearTimeout(killTimer);
      for (const key of keys) this.active.delete(key);
    }
  }

  async send(_request: SendRequest): Promise<{ receipt?: string }> {
    throw new CodexConfigError(
      "Codex exec sessions cannot accept steering or queued messages outside a turn.",
    );
  }

  async cancel(request: CancelRequest): Promise<void> {
    this.active.get(request.sessionId)?.abort();
    this.initial.delete(request.sessionId);
  }
}

export function createCodexAdapter(
  options?: CodexAdapterOptions,
): CodexAdapter {
  return new CodexAdapter(options);
}
