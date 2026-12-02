import type { AgentSpec, Profile } from "../src/types";

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  searchParams: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
}

export type MockHandler = (
  request: RecordedRequest,
) => Response | Promise<Response>;

interface Route {
  method: string;
  path: string | RegExp;
  handler: MockHandler;
}

function headersToRecord(
  headers: HeadersInit | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  const normalized = new Headers(headers);
  normalized.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

export class MockFetch {
  readonly calls: RecordedRequest[] = [];
  private readonly routes: Route[] = [];

  on(method: string, path: string | RegExp, handler: MockHandler): this {
    this.routes.push({ method: method.toUpperCase(), path, handler });
    return this;
  }

  handler = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    const searchParams: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      searchParams[key] = value;
    });
    const request: RecordedRequest = {
      method,
      path: url.pathname,
      query: url.search,
      searchParams,
      url: url.toString(),
      headers: headersToRecord(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      signal: init.signal ?? undefined,
    };
    this.calls.push(request);

    for (const route of this.routes) {
      if (route.method !== method) continue;
      const matches =
        typeof route.path === "string"
          ? route.path === url.pathname
          : route.path.test(url.pathname);
      if (matches) return route.handler(request);
    }
    return jsonResponse(
      { error: { message: `unexpected ${method} ${url.pathname}` } },
      404,
    );
  };

  count(method: string, path: string | RegExp): number {
    return this.calls.filter((call) => {
      if (call.method !== method.toUpperCase()) return false;
      return typeof path === "string"
        ? call.path === path
        : path.test(call.path);
    }).length;
  }
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(
  text: string,
  status = 200,
  headers?: HeadersInit,
): Response {
  return new Response(text, {
    status,
    headers: { "content-type": "text/plain", ...headers },
  });
}

export function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

export interface OpenSseResponse {
  response: Response;
  enqueue: (chunk: string) => void;
  close: () => void;
  canceled: () => boolean;
  cancelled: Promise<void>;
}

/**
 * A real Bun ReadableStream that stays open until the client cancels it. This
 * exercises production cancellation paths instead of an already-closed mock.
 */
export function openSseResponse(
  initialChunks: readonly string[] = [],
): OpenSseResponse {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let resolveCancelled!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    resolveCancelled = resolve;
  });
  let closed = false;
  let canceled = false;

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      for (const chunk of initialChunks) {
        streamController.enqueue(encoder.encode(chunk));
      }
    },
    cancel() {
      canceled = true;
      closed = true;
      resolveCancelled();
    },
  });

  return {
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    enqueue(chunk) {
      if (!controller || closed) return;
      try {
        controller.enqueue(encoder.encode(chunk));
      } catch {
        closed = true;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        controller?.close();
      } catch {
        // Already closed or cancelled.
      }
    },
    canceled: () => canceled,
    cancelled,
  };
}

export function sseEvent(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function makeProfile(overrides: Partial<Profile> = {}): Profile {
  const settings = {
    endpoint: "http://127.0.0.1:4096",
    ...(overrides.settings ?? {}),
  };
  return {
    id: "opencode-local",
    adapter: "opencode",
    model: "openai/gpt-4.1",
    ...overrides,
    settings,
  };
}

export function makeAgent(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: "agent-1",
    prompt: "Do the thing",
    cwd: "/tmp/work",
    ...overrides,
  };
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
