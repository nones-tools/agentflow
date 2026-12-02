import {
  readSettings,
  resolveConnection,
  resolveDirectory,
  resolveModel,
  resolveTurnDelivery,
  tryResolveModel,
  type ResolvedConnection,
} from "./config";
import {
  OpenCodeAmbiguousAdmissionError,
  OpenCodeConfigError,
  OpenCodeHttpError,
  OpenCodeRateLimitError,
  OpenCodeTimeoutError,
  OpenCodeTransportError,
} from "./errors";
import { HttpClient, combineSignals, type HttpResult } from "./http";
import {
  asString,
  assistantMessagesForScope,
  classifyRateLimit,
  combineAssistantText,
  errorMessage,
  extractActiveCatalogue,
  extractMessages,
  extractModelListing,
  extractSession,
  extractSessionId,
  extractSessionModel,
  isRecord,
  isUserMessage,
  isIntermediateToolStep,
  messageCreatedAt,
  messageErrorText,
  messageId,
  normalizeEvent,
  modelToString,
  parseRetryAfter,
  retryScheduledFromEvent,
  sessionModelMatches,
  terminalFromEvent,
  terminalFromMessage,
  terminalFromWaitBody,
  unwrapData,
  type JsonRecord,
  type MessageScope,
  type NormalizedEvent,
  type TerminalInfo,
} from "./normalize";
import { bindHistoryCapability } from "./provider-history";
import { SseParser, type SseMessage } from "./sse";
import {
  parseTranscriptPage,
  type TranscriptPage,
  type TranscriptPageRequest,
} from "./transcript";
import type {
  ActiveModel,
  AgentSpec,
  CancelRequest,
  ModelRef,
  OpenCodeAdapterOptions,
  Profile,
  ProviderAdapter,
  ProviderEvent,
  SendRequest,
  SessionConfiguration,
  TurnRequest,
  TurnResult,
} from "./types";

interface MutableScope extends MessageScope {
  receiptId?: string;
  baselineIds: Set<string>;
}

function assistantArtifacts(text: string): Record<string, unknown> | undefined {
  if (!text.trimStart().startsWith("{")) return undefined;
  try {
    const response: unknown = JSON.parse(text);
    if (isRecord(response) && isRecord(response.artifacts))
      return response.artifacts;
  } catch {
    // Plain assistant text stays available in the turn result.
  }
  return undefined;
}

type SubmitOutcome =
  | { kind: "accepted"; receipt?: string }
  | { kind: "rate_limited"; result: TurnResult }
  | { kind: "failed"; result: TurnResult }
  | { kind: "interrupted"; result: TurnResult };

interface WaitOutcome {
  ok: boolean;
  idle: boolean;
  terminal?: TerminalInfo;
  messages?: JsonRecord[];
}

interface ObserverOptions {
  sessionId: string;
  scope: MutableScope;
  signal?: AbortSignal;
  onEvent?: (event: ProviderEvent) => void;
  onTerminal: (terminal: TerminalInfo) => void;
  onError?: (error: unknown) => void;
}

interface EventObserver {
  close: () => Promise<void>;
  refresh: () => void;
}

export class OpenCodeAdapter implements ProviderAdapter {
  readonly id: string;
  private readonly options: OpenCodeAdapterOptions;
  private readonly http: HttpClient;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly useWaitEndpoint: boolean;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.options = options;
    this.id = options.id ?? "opencode";
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? Bun.sleep;
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 100);
    this.useWaitEndpoint = options.useWaitEndpoint ?? true;
    const fetchImpl =
      options.fetch ??
      ((input: string, init: RequestInit) => globalThis.fetch(input, init));
    this.http = new HttpClient(fetchImpl, this.now);
  }

  async open(
    agent: AgentSpec,
    profile: Profile,
    session?: SessionConfiguration,
  ): Promise<string> {
    const connection = await resolveConnection(profile, this.options);
    const model = resolveModel(agent, profile);
    const permissions = session?.permissions ?? [];

    const response = await this.request(connection, {
      method: "POST",
      path: "/api/session",
      body: {
        title: agent.id || "agentflow",
        location: { directory: agent.cwd },
        model,
        ...(permissions.length === 0 ? {} : { permissions }),
      },
    });
    if (!response.ok) throw this.httpError(response, "POST /api/session", true);

    const sessionId = extractSessionId(response.body);
    if (!sessionId) {
      throw new OpenCodeHttpError(
        "OpenCode created a session but did not return a session id.",
        response.status,
        response.body,
      );
    }

    await this.awaitConcreteModel(connection, sessionId, model);

    const instructions = session?.instructions?.trim();
    if (instructions !== undefined && instructions !== "") {
      // Session-only instructions, attached before the first prompt. This is
      // deliberately not provider-wide or global configuration.
      const attached = await this.request(connection, {
        method: "PUT",
        path: `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/agentflow_modules`,
        body: { value: instructions },
      });
      if (!attached.ok) {
        throw this.httpError(attached, "PUT module instructions", false);
      }
    }
    return sessionId;
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    const connection = await resolveConnection(request.profile, this.options);
    const settings = readSettings(request.profile);
    const scope: MutableScope = {
      sessionId: request.sessionId,
      turnId: request.turnId,
      receiptId: request.receipt,
      baselineIds: new Set<string>(),
      baselineAt: this.now(),
      acceptedAt: this.now(),
    };

    // Establish a baseline so older assistant messages and terminal events are
    // never attributed to this turn. A failed baseline read is not fatal.
    try {
      const baseline = await this.fetchMessages(connection, request.sessionId);
      for (const message of baseline) {
        const id = messageId(message);
        if (id) scope.baselineIds.add(id);
      }
      scope.baselineAt = this.now();
    } catch {
      // Continue; receipt and creation-time scoping still apply.
    }

    let eventTerminal: TerminalInfo | undefined;
    const waitController = new AbortController();
    let waitTask: Promise<void> | undefined;
    let waitOutcome: WaitOutcome | undefined;
    let sessionIdle = false;
    let observer: EventObserver | undefined;
    let messages: JsonRecord[] = [];
    let terminal: TerminalInfo | undefined;
    let lastError: string | undefined;

    try {
      observer =
        settings.eventStream === false
          ? undefined
          : this.startEventObserver(connection, {
              sessionId: request.sessionId,
              scope,
              signal: request.signal,
              onEvent: request.onEvent,
              onTerminal: (value) => {
                eventTerminal ??= value;
              },
              onError: () => {
                // Message/wait polling remains the fallback.
              },
            });

      let receipt = request.receipt;
      if (!receipt) {
        const outcome = await this.submitPrompt(
          connection,
          request.sessionId,
          request.prompt,
          resolveTurnDelivery(settings),
          request.signal,
        );
        if (outcome.kind === "rate_limited") return outcome.result;
        if (outcome.kind === "failed") return outcome.result;
        if (outcome.kind === "interrupted") return outcome.result;
        receipt = outcome.receipt;
        if (receipt) {
          scope.receiptId = receipt;
          request.onReceipt?.(receipt);
        }
        scope.acceptedAt = this.now();
        // Events observed between subscription and the admission response may
        // now become attributable to this receipt.
        observer?.refresh();
      }

      if (this.useWaitEndpoint) {
        waitTask = this.waitOnce(
          connection,
          request.sessionId,
          combineSignals([request.signal, waitController.signal]),
        )
          .then((outcome) => {
            waitOutcome = outcome;
            if (outcome.idle && !outcome.terminal) sessionIdle = true;
          })
          .catch(() => {
            // The wait endpoint is experimental; polling below is authoritative.
          });
      }

      const deadline = this.now() + connection.timeouts.turnMs;

      for (;;) {
        terminal = eventTerminal ?? waitOutcome?.terminal;
        if (terminal) break;

        if (request.signal?.aborted) {
          terminal = {
            status: "interrupted",
            error: "Turn aborted.",
            source: "message",
          };
          break;
        }
        if (this.now() >= deadline) {
          terminal = {
            status: "interrupted",
            error: `Turn timed out after ${connection.timeouts.turnMs}ms.`,
            source: "message",
          };
          break;
        }

        await this.sleep(this.pollIntervalMs);

        terminal = eventTerminal ?? waitOutcome?.terminal;
        if (terminal) break;

        try {
          messages = await this.fetchMessages(connection, request.sessionId);
          this.alignScopeToReceipt(messages, scope);
          const scoped = assistantMessagesForScope(messages, scope);
          const errors = scoped
            .map(messageErrorText)
            .filter((value): value is string => !!value);
          if (errors.length > 0) lastError = errors.join("; ");

          const completed = scoped
            .map((message) => terminalFromMessage(message))
            .find((value): value is TerminalInfo => value !== undefined);
          if (completed) {
            terminal =
              completed.error || !lastError
                ? completed
                : { ...completed, error: lastError };
            break;
          }

          if (
            sessionIdle &&
            scoped.length > 0 &&
            !scoped.some((message) => isIntermediateToolStep(message))
          ) {
            terminal = {
              status: errors.length > 0 ? "failed" : "succeeded",
              error: lastError,
              source: "wait",
            };
            break;
          }
        } catch (error) {
          lastError = errorMessage(error);
        }

        if (waitOutcome?.messages) {
          messages = waitOutcome.messages;
        }
      }
    } finally {
      // Abort both observers first, then await every tracked task so no
      // rejecting or detached promise survives the turn. `waitOnce` and the
      // event observer both swallow their own cancellation errors; these
      // catches are a final safety net.
      waitController.abort();
      const observerClose = observer?.close();
      if (waitTask) {
        try {
          await waitTask;
        } catch {
          // Cancellation must never surface as an unhandled rejection.
        }
      }
      if (observerClose) {
        try {
          await observerClose;
        } catch {
          // Cancellation must never surface as an unhandled rejection.
        }
      }
    }

    if (!terminal) {
      terminal = {
        status: "interrupted",
        error: "Turn ended without a scoped terminal event.",
        source: "message",
      };
    }

    try {
      messages = await this.fetchMessages(connection, request.sessionId);
      this.alignScopeToReceipt(messages, scope);
    } catch (error) {
      if (messages.length === 0 && waitOutcome?.messages)
        messages = waitOutcome.messages;
      lastError ??= errorMessage(error);
    }

    const scoped = assistantMessagesForScope(messages, scope);
    const text = combineAssistantText(scoped);
    const messageErrors = scoped
      .map(messageErrorText)
      .filter((value): value is string => !!value);
    if (messageErrors.length > 0) lastError = messageErrors.join("; ");

    const finalStatus: TerminalInfo["status"] =
      terminal.status === "succeeded" && messageErrors.length > 0
        ? "failed"
        : terminal.status;
    const artifacts =
      finalStatus === "succeeded" ? assistantArtifacts(text) : undefined;

    return {
      status: finalStatus,
      ...(text.length > 0 ? { text } : {}),
      ...(artifacts === undefined ? {} : { artifacts }),
      ...(terminal.error || lastError
        ? { error: terminal.error ?? lastError }
        : {}),
    };
  }

  async reconcile(request: TurnRequest): Promise<TurnResult | undefined> {
    if (!request.receipt) return undefined;
    const connection = await resolveConnection(request.profile, this.options);
    const messages = await this.fetchMessages(connection, request.sessionId);
    const receiptMessage = messages.find(
      (message) =>
        messageId(message) === request.receipt && isUserMessage(message),
    );
    const acceptedAt = receiptMessage
      ? (messageCreatedAt(receiptMessage) ?? 0)
      : 0;
    const scope: MessageScope = {
      sessionId: request.sessionId,
      turnId: request.turnId,
      receiptId: request.receipt,
      baselineIds: new Set<string>(),
      baselineAt: 0,
      acceptedAt,
    };
    const scoped = assistantMessagesForScope(messages, scope);
    if (scoped.length === 0) return undefined;
    const terminal = scoped
      .map((message) => terminalFromMessage(message))
      .find((value): value is TerminalInfo => value !== undefined);
    if (!terminal) return undefined;

    const text = combineAssistantText(scoped);
    if (terminal.status !== "succeeded") {
      return {
        status: terminal.status,
        ...(text.length > 0 ? { text } : {}),
        ...(terminal.error ? { error: terminal.error } : {}),
      };
    }
    const artifacts = assistantArtifacts(text);
    return {
      status: "succeeded",
      ...(text.length > 0 ? { text } : {}),
      ...(artifacts === undefined ? {} : { artifacts }),
    };
  }

  async send(request: SendRequest): Promise<{ receipt?: string }> {
    const connection = await resolveConnection(request.profile, this.options);
    let response: HttpResult;
    try {
      response = await this.request(connection, {
        method: "POST",
        path: `/api/session/${encodeURIComponent(request.sessionId)}/prompt`,
        body: { text: request.prompt, delivery: request.delivery },
      });
    } catch (error) {
      if (error instanceof OpenCodeConfigError) throw error;
      throw new OpenCodeAmbiguousAdmissionError(
        `Message admission is ambiguous: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    if (response.status === 429) {
      const { reason, message } = classifyRateLimit(
        response.body,
        response.text,
      );
      throw new OpenCodeRateLimitError(
        message ?? "OpenCode rejected the message with HTTP 429.",
        response.status,
        response.body,
        {
          reason,
          retryAfterMs: this.retryAfterMs(response),
          safeToRetry: true,
        },
      );
    }
    if (!response.ok) throw this.httpError(response, "POST prompt", false);
    return { receipt: this.extractReceipt(response.body) };
  }

  async cancel(request: CancelRequest): Promise<void> {
    const connection = await resolveConnection(request.profile, this.options);
    const response = await this.request(connection, {
      method: "POST",
      path: `/api/session/${encodeURIComponent(request.sessionId)}/interrupt`,
      body: {},
    });
    if (response.ok || response.status === 404 || response.status === 410)
      return;
    throw this.httpError(response, "POST interrupt", false);
  }

  async doctor(profile: Profile): Promise<unknown> {
    const limitations: string[] = [];
    const directory = resolveDirectory(profile, this.options);
    const base = {
      adapter: this.id,
      profile: profile.id,
      endpoint: undefined as string | undefined,
      directory,
      reachable: false,
      configuredModel: undefined as string | undefined,
      modelListing: "unavailable" as "available" | "unavailable" | "unknown",
      modelAvailable: undefined as boolean | undefined,
      ok: false,
      limitations,
    };

    let connection: ResolvedConnection;
    try {
      connection = await resolveConnection(profile, this.options);
      base.endpoint = connection.endpoint;
    } catch (error) {
      base.limitations.push(errorMessage(error));
      return base;
    }

    const agent: AgentSpec = {
      id: profile.id,
      prompt: "",
      cwd: directory ?? ".",
    };
    const configuredModel = tryResolveModel(agent, profile);
    if (!configuredModel) {
      base.limitations.push(
        "No concrete default model is configured for this profile; a session cannot be opened safely.",
      );
    } else {
      base.configuredModel = modelToString(configuredModel);
    }

    let response: HttpResult;
    try {
      response = await this.request(connection, {
        method: "GET",
        path: this.modelCataloguePath(directory),
      });
    } catch (error) {
      base.limitations.push(`Endpoint unreachable: ${errorMessage(error)}`);
      return base;
    }

    base.reachable = true;
    if (!response.ok) {
      base.modelListing = "unavailable";
      if (response.status === 401 || response.status === 403) {
        base.ok = false;
        base.limitations.push(
          `OpenCode rejected authentication with HTTP ${response.status}; the profile cannot be verified.`,
        );
      } else {
        base.limitations.push(
          `The endpoint is reachable but /api/model returned HTTP ${response.status}; the model catalogue could not be verified.`,
        );
        base.ok = configuredModel !== undefined;
      }
      return base;
    }

    const listing = extractModelListing(response.body);
    const catalogueEmpty =
      listing.shape === "known" && listing.models.length === 0;
    base.modelListing =
      listing.shape !== "known"
        ? "unknown"
        : catalogueEmpty
          ? "unavailable"
          : "available";
    if (listing.shape !== "known") {
      base.limitations.push(
        "The /api/model response shape was not recognised; configured model availability was not verified.",
      );
    }
    if (catalogueEmpty) {
      base.limitations.push(
        directory
          ? `The /api/model catalogue returned no models for location "${directory}"; configured model availability was not verified.`
          : "The /api/model catalogue returned no models and no location was supplied; configured model availability was not verified.",
      );
    }
    if (configuredModel) {
      if (listing.shape === "known" && !catalogueEmpty) {
        base.modelAvailable = listing.models.some(
          (candidate) =>
            candidate.providerID === configuredModel.providerID &&
            candidate.id === configuredModel.id,
        );
        if (!base.modelAvailable) {
          base.limitations.push(
            `Configured model "${base.configuredModel}" is not present in the endpoint model catalogue.`,
          );
        }
      } else if (listing.shape !== "known") {
        base.limitations.push(
          "Configured model presence could not be confirmed because the catalogue shape is unknown.",
        );
      }
    }

    if (listing.shape === "known") {
      base.ok =
        configuredModel !== undefined &&
        !catalogueEmpty &&
        base.modelAvailable === true;
    } else {
      // Reachable and configuration-valid, but the catalogue itself was not
      // verified. The limitation above makes that distinction explicit.
      base.ok = configuredModel !== undefined;
    }
    return base;
  }

  /**
   * List the models the connected local endpoint currently exposes.
   *
   * Resolution reuses the same authenticated connection as the rest of the
   * adapter, so the catalogue reflects only providers this endpoint has
   * configured or authenticated. Providers explicitly advertised as
   * unconnected or as public inventory are excluded and never returned.
   *
   * Failure reporting is deliberate: an unreachable endpoint, an HTTP rejection
   * (including 401/403) or an unrecognised catalogue throws. A verified,
   * authenticated catalogue with no active models resolves to an empty array.
   * This lets callers tell a concrete error from a true empty catalogue.
   */
  async listModels(profile: Profile): Promise<readonly ActiveModel[]> {
    const connection = await resolveConnection(profile, this.options);
    const directory = resolveDirectory(profile, this.options);
    let response: HttpResult;
    try {
      response = await this.request(connection, {
        method: "GET",
        path: this.modelCataloguePath(directory),
      });
    } catch (error) {
      throw new OpenCodeTransportError(
        `OpenCode model catalogue is unreachable: ${errorMessage(error)}`,
        { cause: error },
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new OpenCodeHttpError(
        `OpenCode rejected authentication for the model catalogue with HTTP ${response.status}; no active models can be listed.`,
        response.status,
        response.body,
      );
    }
    if (!response.ok) {
      throw new OpenCodeHttpError(
        this.httpMessage(response, "GET /api/model"),
        response.status,
        response.body,
      );
    }

    const catalogue = extractActiveCatalogue(response.body);
    if (catalogue.shape !== "known") {
      throw new OpenCodeConfigError(
        "The /api/model response shape was not recognised; active model listing requires an explicit catalogue.",
      );
    }

    const defaultModel = catalogue.defaultModel;
    const models: ActiveModel[] = [];
    for (const provider of catalogue.providers) {
      for (const option of provider.models) {
        const isDefault = option.default === true || option.id === defaultModel;
        models.push({
          id: option.id,
          ...(option.label ? { label: option.label } : {}),
          provider: provider.id,
          ...(option.description ? { description: option.description } : {}),
          ...(isDefault ? { default: true } : {}),
          ...(option.reasoningEfforts
            ? { reasoningEfforts: option.reasoningEfforts }
            : {}),
        });
      }
    }
    return models;
  }

  createHistory(profile: Profile) {
    return bindHistoryCapability(this, profile, { options: this.options });
  }

  /**
   * Optional read-only history slice. It uses only the already-supported
   * `GET /api/session/{id}/message` contract and never submits a prompt.
   * Pagination metadata is reported when the endpoint returns it; otherwise the
   * page status says so and callers must not follow a cursor.
   */
  async inspectTranscript(
    profile: Profile,
    sessionId: string,
    request: TranscriptPageRequest & { signal?: AbortSignal } = {},
  ): Promise<TranscriptPage> {
    const connection = await resolveConnection(profile, this.options);
    const params = new URLSearchParams();
    if (request.cursor !== undefined) params.set("cursor", request.cursor);
    if (request.limit !== undefined)
      params.set("limit", String(Math.floor(request.limit)));
    const query = params.toString();
    const response = await this.request(connection, {
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/message${query ? `?${query}` : ""}`,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    const capturedAt = this.now();
    if (!response.ok) {
      throw this.httpError(response, `GET message ${sessionId}`, false);
    }
    return parseTranscriptPage(response.body, request, capturedAt);
  }

  private async awaitConcreteModel(
    connection: ResolvedConnection,
    sessionId: string,
    expected: ModelRef,
  ): Promise<void> {
    const deadline = this.now() + connection.timeouts.sessionReadyMs;
    let lastObservation: string | undefined;
    for (;;) {
      const response = await this.request(connection, {
        method: "GET",
        path: `/api/session/${encodeURIComponent(sessionId)}`,
      });

      if (response.ok) {
        const session =
          extractSession(response.body) ?? unwrapData(response.body);
        const observed = extractSessionModel(session);
        if (observed !== undefined) {
          const matches = sessionModelMatches(observed, expected);
          if (matches === false) {
            lastObservation =
              typeof observed === "string" ? observed : modelToString(observed);
            throw new OpenCodeConfigError(
              `OpenCode session "${sessionId}" resolved model "${lastObservation}" instead of requested "${modelToString(expected)}".`,
            );
          }
          return;
        }
      } else if (response.status !== 404) {
        throw this.httpError(response, `GET session ${sessionId}`, false);
      }

      if (this.now() >= deadline) {
        throw new OpenCodeTimeoutError(
          `OpenCode session "${sessionId}" did not expose a concrete model within ${connection.timeouts.sessionReadyMs}ms${lastObservation ? ` (last observed ${lastObservation})` : ""}.`,
        );
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  private async submitPrompt(
    connection: ResolvedConnection,
    sessionId: string,
    prompt: string,
    delivery: "queue" | "steer",
    signal?: AbortSignal,
  ): Promise<SubmitOutcome> {
    let response: HttpResult;
    try {
      response = await this.request(connection, {
        method: "POST",
        path: `/api/session/${encodeURIComponent(sessionId)}/prompt`,
        body: { text: prompt, delivery },
        signal,
      });
    } catch (error) {
      if (error instanceof OpenCodeConfigError) throw error;
      // A transport failure after the request may have left the server with an
      // admitted turn. Never retry automatically; expose it as interrupted.
      return {
        kind: "interrupted",
        result: {
          status: "interrupted",
          error: `Admission is ambiguous: ${errorMessage(error)}`,
        },
      };
    }

    if (response.status === 429) {
      const { reason, message } = classifyRateLimit(
        response.body,
        response.text,
      );
      return {
        kind: "rate_limited",
        result: {
          status: "rate_limited",
          error: message ?? "OpenCode rejected the prompt with HTTP 429.",
          rateLimit: {
            reason,
            retryAfterMs: this.retryAfterMs(response),
            safeToRetry: true,
          },
        },
      };
    }
    if (!response.ok) {
      return {
        kind: "failed",
        result: {
          status: "failed",
          error: this.httpMessage(response, "POST prompt"),
        },
      };
    }
    return { kind: "accepted", receipt: this.extractReceipt(response.body) };
  }

  private async waitOnce(
    connection: ResolvedConnection,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<WaitOutcome> {
    let response: HttpResult;
    try {
      response = await this.request(connection, {
        method: "POST",
        path: `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`,
        body: {},
        signal,
      });
    } catch {
      return { ok: false, idle: false };
    }
    if (!response.ok) return { ok: false, idle: false };
    const terminal = terminalFromWaitBody(response.body);
    const messages = extractMessages(response.body);
    return {
      ok: true,
      idle: terminal === undefined,
      terminal,
      ...(messages.length > 0 ? { messages } : {}),
    };
  }

  private alignScopeToReceipt(
    messages: readonly JsonRecord[],
    scope: MutableScope,
  ): void {
    if (!scope.receiptId) return;
    const receipt = messages.find(
      (message) =>
        messageId(message) === scope.receiptId && isUserMessage(message),
    );
    const created = receipt ? messageCreatedAt(receipt) : undefined;
    if (created !== undefined) scope.acceptedAt = created;
  }

  private async fetchMessages(
    connection: ResolvedConnection,
    sessionId: string,
  ): Promise<JsonRecord[]> {
    const response = await this.request(connection, {
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionId)}/message`,
    });
    if (!response.ok) throw this.httpError(response, "GET messages", false);
    return extractMessages(response.body);
  }

  private startEventObserver(
    connection: ResolvedConnection,
    options: ObserverOptions,
  ): EventObserver {
    const controller = new AbortController();
    const signal = combineSignals([options.signal, controller.signal]);
    let reader:
      | Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">
      | undefined;
    const pending: NormalizedEvent[] = [];
    let closed = false;

    const report = (error: unknown) => {
      try {
        options.onError?.(error);
      } catch {
        // The observer's error hook must never reject the stream task.
      }
    };
    const emit = (event: ProviderEvent) => {
      try {
        options.onEvent?.(event);
      } catch (error) {
        report(error);
      }
    };
    const emitTerminal = (value: TerminalInfo) => {
      try {
        options.onTerminal(value);
      } catch (error) {
        report(error);
      }
    };

    const handle = (message: SseMessage) => {
      if (!message.data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        return;
      }
      const event = normalizeEvent(parsed, message.event);
      if (!event) return;
      if (event.sessionID && event.sessionID !== options.sessionId) return;
      emit({ type: event.type, data: parsed });

      // A confirmed native retry.scheduled is an observation about the active
      // session, not a new turn. Surface it as a provider event only.
      const retry = retryScheduledFromEvent(event);
      if (retry) emit({ type: "provider.rate_limit", data: retry });

      // Keep a small replay window so an event that arrives before the
      // admission response can be rescoped once the receipt is known.
      pending.push(event);
      if (pending.length > 100) pending.shift();

      const terminal = terminalFromEvent(event, options.scope);
      if (terminal) emitTerminal(terminal);
    };

    const cancelReader = async () => {
      const current = reader;
      if (!current) return;
      try {
        await current.cancel();
      } catch {
        // Stream already closed.
      }
    };

    const run = (async () => {
      try {
        const response = await this.http.stream(
          connection,
          "/api/event",
          signal,
        );
        if (!response.ok || !response.body) {
          report(new Error(`Event stream returned HTTP ${response.status}.`));
          return;
        }
        const current = response.body.getReader();
        reader = current;
        if (closed) await cancelReader();
        const decoder = new TextDecoder();
        const parser = new SseParser();
        for (;;) {
          const { done, value } = await current.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          for (const message of parser.push(chunk)) handle(message);
        }
        for (const message of parser.flush()) handle(message);
      } catch (error) {
        if (!controller.signal.aborted && !signal.aborted) report(error);
      } finally {
        try {
          await reader?.cancel();
        } catch {
          // Stream already closed.
        }
      }
    })();

    // The stream task is deliberately backgrounded, but never left without a
    // rejection handler. close() additionally awaits it.
    void run.catch(() => undefined);

    return {
      close: async () => {
        if (closed) return;
        closed = true;
        controller.abort();
        await cancelReader();
        try {
          await run;
        } catch {
          // Cancellation is expected; the turn result must not be affected.
        }
      },
      refresh: () => {
        for (const event of pending) {
          const terminal = terminalFromEvent(event, options.scope);
          if (terminal) {
            emitTerminal(terminal);
            break;
          }
        }
      },
    };
  }

  private request(
    connection: ResolvedConnection,
    options: Parameters<HttpClient["request"]>[1],
  ) {
    return this.http.request(connection, options);
  }

  /** The shared `/api/model` path, with the optional location query. */
  private modelCataloguePath(directory: string | undefined): string {
    const params = new URLSearchParams();
    if (directory) params.set("location[directory]", directory);
    const query = params.toString();
    return `/api/model${query ? `?${query}` : ""}`;
  }

  private extractReceipt(body: unknown): string | undefined {
    const value = unwrapData(body);
    if (isRecord(value)) {
      const receipt = value.receipt;
      if (typeof receipt === "string") return receipt;
      if (isRecord(receipt)) {
        const id = asString(receipt.id);
        if (id) return id;
      }
      const message = value.message;
      if (isRecord(message)) {
        const id = asString(message.id);
        if (id) return id;
      }
      return (
        asString(value.id) ??
        asString(value.receiptID) ??
        asString(value.receiptId) ??
        asString(value.messageID) ??
        asString(value.messageId)
      );
    }
    return undefined;
  }

  private retryAfterMs(response: {
    headers: Headers;
    body: unknown;
  }): number | undefined {
    const fromHeader = parseRetryAfter(response.headers, this.now());
    if (fromHeader !== undefined) return fromHeader;
    const body = unwrapData(response.body);
    if (isRecord(body)) {
      const direct = body.retryAfterMs;
      if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0)
        return direct;
      const seconds = body.retryAfter;
      if (
        typeof seconds === "number" &&
        Number.isFinite(seconds) &&
        seconds >= 0
      ) {
        return Math.round(seconds * 1_000);
      }
    }
    return undefined;
  }

  private httpMessage(
    response: { status: number; text: string; body: unknown },
    action: string,
  ) {
    const body = unwrapData(response.body);
    let detail = "";
    if (isRecord(body)) {
      const error = body.error;
      if (typeof error === "string") detail = error;
      else if (isRecord(error))
        detail = asString(error.message) ?? asString(error.type) ?? "";
      detail ||= asString(body.message) ?? "";
    }
    if (!detail && response.text) detail = response.text.slice(0, 500);
    return `${action} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
  }

  private httpError(
    response: { status: number; text: string; body: unknown; headers: Headers },
    action: string,
    safeToRetry: boolean,
  ): OpenCodeHttpError {
    const message = this.httpMessage(response, action);
    if (response.status === 429) {
      const { reason } = classifyRateLimit(response.body, response.text);
      return new OpenCodeRateLimitError(
        message,
        response.status,
        response.body,
        {
          reason,
          retryAfterMs: this.retryAfterMs(response),
          safeToRetry,
        },
      );
    }
    return new OpenCodeHttpError(message, response.status, response.body);
  }
}

export function createOpenCodeAdapter(
  options: OpenCodeAdapterOptions = {},
): OpenCodeAdapter {
  return new OpenCodeAdapter(options);
}
