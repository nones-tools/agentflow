import type { ResolvedConnection } from "./config";
import { OpenCodeTimeoutError, OpenCodeTransportError } from "./errors";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpResult {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
  body: unknown;
}

export interface HttpRequestOptions {
  method: "GET" | "POST" | "PUT";
  path: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function combineSignals(
  signals: readonly (AbortSignal | undefined)[],
): AbortSignal {
  const present = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  if (present.length === 0) return new AbortController().signal;
  if (present.length === 1) return present[0];
  const anySignal = (
    AbortSignal as unknown as {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof anySignal === "function")
    return anySignal.call(AbortSignal, present);

  const controller = new AbortController();
  const abort = (signal: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const signal of present) {
    if (signal.aborted) {
      abort(signal);
      break;
    }
    signal.addEventListener("abort", () => abort(signal), { once: true });
  }
  return controller.signal;
}

export function joinUrl(endpoint: string, path: string): string {
  return `${endpoint.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

function parseBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!(
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('"')
  )) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export class HttpClient {
  constructor(
    private readonly fetchImpl: FetchLike,
    private readonly now: () => number,
  ) {}

  async request(
    connection: ResolvedConnection,
    options: HttpRequestOptions,
  ): Promise<HttpResult> {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? connection.timeouts.requestMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = combineSignals([options.signal, controller.signal]);
    const headers: Record<string, string> = {
      accept: "application/json",
      ...connection.headers,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    try {
      const response = await this.fetchImpl(
        joinUrl(connection.endpoint, options.path),
        {
          method: options.method,
          headers,
          body,
          signal,
          redirect: "error",
        },
      );
      const text = await response.text();
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text,
        body: parseBody(text),
      };
    } catch (error) {
      if (options.signal?.aborted) {
        throw new OpenCodeTransportError("Request aborted by caller.", {
          cause: error,
        });
      }
      if (controller.signal.aborted) {
        throw new OpenCodeTimeoutError(
          `OpenCode request timed out after ${timeoutMs}ms: ${options.method} ${options.path}`,
          { cause: error },
        );
      }
      throw new OpenCodeTransportError(
        `OpenCode transport failure for ${options.method} ${options.path}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async stream(
    connection: ResolvedConnection,
    path: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "text/event-stream",
      ...connection.headers,
    };
    try {
      return await this.fetchImpl(joinUrl(connection.endpoint, path), {
        method: "GET",
        headers,
        signal,
        redirect: "error",
      });
    } catch (error) {
      if (signal.aborted) {
        throw new OpenCodeTransportError("Event stream aborted.", {
          cause: error,
        });
      }
      throw new OpenCodeTransportError(
        `OpenCode event stream failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  nowMs(): number {
    return this.now();
  }
}
