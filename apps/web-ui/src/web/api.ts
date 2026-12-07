import { isRecord } from "./model";

export class ApiError extends Error {
  readonly status?: number;
  readonly network: boolean;

  constructor(message: string, status?: number, network = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.network = network;
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "Unexpected request failure";
}

export function errorStatus(error: unknown): number | undefined {
  return error instanceof ApiError ? error.status : undefined;
}

function isEnvelope(
  value: unknown,
): value is { ok: boolean; data?: unknown; error?: unknown } {
  return isRecord(value) && typeof value.ok === "boolean";
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(
      response.ok
        ? "The daemon returned a non-JSON response"
        : `HTTP ${response.status} ${response.statusText}`.trim(),
      response.status,
    );
  }
}

export async function getJson(
  path: string,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError("Cannot reach the AgentFlow daemon", undefined, true);
  }
  const payload = await readJson(response);
  if (isEnvelope(payload)) {
    if (!payload.ok) {
      throw new ApiError(
        typeof payload.error === "string" && payload.error.trim() !== ""
          ? payload.error
          : `Request failed with HTTP ${response.status}`,
        response.status,
      );
    }
    return payload.data;
  }
  if (!response.ok) {
    throw new ApiError(
      `HTTP ${response.status} ${response.statusText}`.trim(),
      response.status,
    );
  }
  return payload;
}

function pagePath(path: string, cursor?: string, limit = 100): string {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("limit", String(limit));
  if (cursor) url.searchParams.set("after", cursor);
  return `${url.pathname}${url.search}`;
}

export const api = {
  bootstrap(signal?: AbortSignal): Promise<unknown> {
    return getJson("/api/bootstrap", signal);
  },
  runs(signal?: AbortSignal): Promise<unknown> {
    return getJson("/api/runs", signal);
  },
  run(id: string, signal?: AbortSignal): Promise<unknown> {
    return getJson(`/api/runs/${encodeURIComponent(id)}`, signal);
  },
  activity(
    id: string,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return getJson(
      pagePath(`/api/runs/${encodeURIComponent(id)}/activity`, cursor),
      signal,
    );
  },
  history(
    id: string,
    agentId: string,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return getJson(
      pagePath(
        `/api/runs/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}/history`,
        cursor,
      ),
      signal,
    );
  },
  board(signal?: AbortSignal): Promise<unknown> {
    return getJson("/api/board", signal);
  },
  boardTask(id: string, signal?: AbortSignal): Promise<unknown> {
    return getJson(`/api/board/${encodeURIComponent(id)}`, signal);
  },
  runTasks(
    runId: string,
    agentId?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = new URL(
      `/api/runs/${encodeURIComponent(runId)}/tasks`,
      window.location.origin,
    );
    url.searchParams.set("limit", "200");
    if (agentId) url.searchParams.set("agent", agentId);
    return getJson(`${url.pathname}${url.search}`, signal);
  },
  module(id: string, signal?: AbortSignal): Promise<unknown> {
    return getJson(`/api/modules/${encodeURIComponent(id)}`, signal);
  },
};
