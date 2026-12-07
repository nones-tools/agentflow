import { statSync } from "node:fs";
import { AgentFlowError, createClient } from "@nones/agentflow-core";
import type { RunStatus } from "@nones/agentflow-core";
import { resolvePresentationMap } from "./presentation";
import {
  listRuns,
  readActivity,
  readHistory,
  readRun,
  resolveRunScope,
} from "./read-store";
import {
  readBoard,
  readBoardIssue,
  readLinkedTasks,
  BoardIssueNotFoundError,
} from "./boards";
import { loadModuleData, moduleDescriptor } from "./modules";
import { QueryError, boundedQuery, checkRequest, safeError } from "./security";
import type { AssetSource } from "./assets";
import type { DemoData } from "./fixtures";
import type {
  WebUiBootstrap,
  WebUiEnvelope,
  WebUiHealth,
  WebUiModulePayload,
  WebUiRuntime,
} from "./types";

export interface WebUiApiOptions {
  runtime: WebUiRuntime;
  assets: AssetSource;
  demo?: DemoData;
}

const CACHE_MS = 2_000;
const DAEMON_PROBE_MS = 500;
const RUN_STATUSES = new Set([
  "idle",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const);

/**
 * One dispatcher for the fixed read-only JSON API and the browser assets.
 * Requests cannot select a workspace, config, command, module or filesystem
 * path; the runtime already fixed all of them when the process started.
 */
export class WebUiApi {
  private readonly runtime: WebUiRuntime;
  private readonly assets: AssetSource;
  private readonly demo?: DemoData;
  private daemonCache?: { at: number; value: WebUiHealth["daemon"] };
  private boardCache?: {
    at: number;
    value: Awaited<ReturnType<typeof readBoard>>;
  };
  private readonly moduleCache = new Map<
    string,
    { at: number; value: WebUiModulePayload }
  >();

  constructor(options: WebUiApiOptions) {
    this.runtime = options.runtime;
    this.assets = options.assets;
    this.demo = options.demo;
  }

  async handle(
    request: Request,
    origin: string,
    port: number,
  ): Promise<Response> {
    const guard = checkRequest(request, port);
    if (!guard.ok) {
      return envelope(
        { ok: false, error: guard.error },
        guard.status,
        request.method === "HEAD",
      );
    }

    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return this.asset(request, url);
    }

    try {
      const response = await this.api(url, origin, port);
      return envelope(
        response.data,
        response.status,
        request.method === "HEAD",
      );
    } catch (error) {
      return envelope(
        { ok: false, error: safeError(error) },
        statusFor(error),
        request.method === "HEAD",
      );
    }
  }

  private async api(
    url: URL,
    origin: string,
    port: number,
  ): Promise<{ data: WebUiEnvelope<unknown>; status: number }> {
    const segments = url.pathname.split("/").filter((part) => part.length > 0);
    if (segments[0] !== "api") throw new QueryError("unknown route");
    const route = segments[1];

    if (route === "health" && segments.length === 2)
      return ok(await this.health(origin, port));
    if (route === "bootstrap" && segments.length === 2)
      return ok(this.bootstrap());
    if (route === "runs") return this.runs(url, segments);
    if (route === "board" && segments.length <= 3) return this.board(segments);
    if (route === "modules" && segments.length === 3)
      return this.modules(segments);
    throw new QueryError("unknown route");
  }

  private bootstrap(): WebUiBootstrap {
    if (this.demo !== undefined) return this.demo.bootstrap;
    return {
      project: this.runtime.projectDir,
      presentation: resolvePresentationMap(
        this.runtime.config.strategies ?? [],
        this.runtime.config.presentationConfiguration,
      ),
      modules: this.runtime.modules.map(moduleDescriptor),
      demo: false,
    };
  }

  private async health(origin: string, port: number): Promise<WebUiHealth> {
    const persistence = await this.persistence();
    return {
      status: "ok",
      version: this.runtime.version,
      project: this.runtime.projectDir,
      demo: this.demo !== undefined,
      readOnly: true,
      port,
      url: origin,
      daemon: this.demo !== undefined ? "offline" : await this.daemon(),
      persistence,
    };
  }

  private async runs(
    url: URL,
    segments: string[],
  ): Promise<{ data: WebUiEnvelope<unknown>; status: number }> {
    const runRef = segments[2] === undefined ? undefined : decode(segments[2]);
    if (runRef === undefined) {
      if (segments.length !== 2) throw new QueryError("unknown route");
      const status = runStatusFilter(url);
      const limit = boundedQuery(url, "limit", 100, 1, 200);
      if (this.demo !== undefined) {
        const runs =
          status === undefined
            ? this.demo.runs
            : this.demo.runs.filter((run) => run.status === status);
        return ok(runs.slice(0, limit));
      }
      if (!(await this.persistencePresent())) return ok([]);
      const result = await listRuns(
        this.runtime.databasePath as string,
        this.runtime.projectDir,
        { limit, ...(status === undefined ? {} : { status }) },
      );
      return ok(result.runs);
    }

    const third = segments[3] === undefined ? undefined : decode(segments[3]);
    if (third === "activity") {
      if (segments.length !== 4) throw new QueryError("unknown route");
      return ok(await this.activity(url, runRef));
    }
    if (third === "tasks") {
      if (segments.length !== 4) throw new QueryError("unknown route");
      return ok(await this.tasks(url, runRef));
    }
    if (third === "agents") {
      if (segments.length !== 6) throw new QueryError("unknown route");
      const agentRef =
        segments[4] === undefined ? undefined : decode(segments[4]);
      if (agentRef === undefined || decode(segments[5] ?? "") !== "history")
        throw new QueryError("unknown route");
      return ok(await this.history(url, runRef, agentRef));
    }
    if (third !== undefined) throw new QueryError("unknown route");
    if (segments.length !== 3) throw new QueryError("unknown route");

    if (this.demo !== undefined) {
      const detail = this.demo.details.get(runRef);
      if (detail === undefined) throw new Error(`no run matches ${runRef}`);
      return ok(detail);
    }
    if (!(await this.persistencePresent())) {
      throw new AgentFlowError("not_found", "no AgentFlow state database");
    }
    const presentation = resolvePresentationMap(
      this.runtime.config.strategies ?? [],
      this.runtime.config.presentationConfiguration,
    );
    const limit = boundedQuery(url, "limit", 100, 1, 500);
    return ok(
      await readRun(
        this.runtime.databasePath as string,
        this.runtime.projectDir,
        runRef,
        presentation,
        { limit },
      ),
    );
  }

  private async activity(url: URL, runRef: string) {
    const limit = boundedQuery(url, "limit", 100, 1, 500);
    const after = optionalString(url.searchParams.get("after"), 4096);
    const agent = optionalString(url.searchParams.get("agent"), 200);
    const step = optionalString(url.searchParams.get("step"), 200);
    const level = optionalString(url.searchParams.get("level"), 20);
    const errors =
      url.searchParams.get("errors") === "1" ||
      url.searchParams.get("errors") === "true";
    if (this.demo !== undefined) {
      const page = this.demo.activity.get(runRef);
      if (page !== undefined) return page;
      const detail = this.demo.details.get(runRef);
      if (detail === undefined) throw new Error(`no run matches ${runRef}`);
      return emptyActivity(runRef, limit);
    }
    if (!(await this.persistencePresent())) {
      throw new AgentFlowError("not_found", "no AgentFlow state database");
    }
    return readActivity(
      this.runtime.databasePath as string,
      this.runtime.projectDir,
      runRef,
      {
        limit,
        ...(after === undefined ? {} : { after }),
        ...(agent === undefined ? {} : { agent }),
        ...(step === undefined ? {} : { step }),
        ...(level === undefined ? {} : { level }),
        ...(errors ? { errorsOnly: true } : {}),
      },
    );
  }

  private async history(url: URL, runRef: string, agentRef: string) {
    const limit = boundedQuery(url, "limit", 100, 1, 500);
    const after = boundedQuery(url, "after", 0, 0, Number.MAX_SAFE_INTEGER);
    if (this.demo !== undefined) {
      const detail = this.demo.details.get(runRef);
      if (detail === undefined) throw new Error(`no run matches ${runRef}`);
      if (!detail.agents.some((agent) => agent.agentId === agentRef))
        throw new Error(`no agent ${agentRef} in run ${runRef}`);
      const key = `${runRef}/${agentRef}`;
      return (
        this.demo.history.get(key) ?? {
          state: "empty" as const,
          runId: runRef,
          agentId: agentRef,
          messages: [],
          reasoning: { present: false, parts: 0 },
          truncated: false,
          total: 0,
          hasOmissions: false,
          reason: "no messages recorded yet",
        }
      );
    }
    if (!(await this.persistencePresent())) {
      throw new AgentFlowError("not_found", "no AgentFlow state database");
    }
    return readHistory(
      this.runtime.databasePath as string,
      this.runtime.projectDir,
      runRef,
      agentRef,
      { limit, after },
    );
  }

  private async tasks(url: URL, runRef: string) {
    const limit = boundedQuery(url, "limit", 100, 1, 200);
    const agent = optionalString(url.searchParams.get("agent"), 200);
    if (this.demo !== undefined) {
      const detail = this.demo.details.get(runRef);
      if (detail === undefined) throw new Error(`no run matches ${runRef}`);
      if (
        agent !== undefined &&
        !detail.agents.some((entry) => entry.agentId === agent)
      )
        throw new Error(`no agent ${agent} in run ${runRef}`);
      return {
        state: "available" as const,
        runId: runRef,
        ...(agent === undefined ? {} : { agent }),
        tasks: this.demo.board.issues
          .filter(
            ({ linkage }) =>
              linkage !== null &&
              typeof linkage === "object" &&
              "runId" in linkage &&
              linkage.runId === runRef &&
              (agent === undefined ||
                ("agentId" in linkage && linkage.agentId === agent)),
          )
          .slice(0, limit),
      };
    }
    if (!(await this.persistencePresent())) {
      throw new AgentFlowError("not_found", "no AgentFlow state database");
    }
    const scope = await resolveRunScope(
      this.runtime.databasePath as string,
      this.runtime.projectDir,
      runRef,
      agent,
    );
    return readLinkedTasks(
      this.runtime.projectDir,
      scope.runId,
      scope.agentId,
      limit,
      this.runtime.loadBoard,
    );
  }

  private async board(segments: string[]) {
    const issueId = segments[2] === undefined ? undefined : decode(segments[2]);
    if (this.demo !== undefined) {
      if (issueId === undefined) return ok(this.demo.board);
      const issue = this.demo.board.issues.find(
        (entry) => entry.id === issueId,
      );
      if (issue === undefined)
        throw new BoardIssueNotFoundError("board issue not found");
      return ok({ state: "available" as const, issue });
    }
    if (issueId === undefined) {
      const now = this.runtime.now();
      if (this.boardCache !== undefined && now - this.boardCache.at < CACHE_MS)
        return ok(this.boardCache.value);
      const value = await readBoard(
        this.runtime.projectDir,
        this.runtime.loadBoard,
      );
      this.boardCache = { at: now, value };
      return ok(value);
    }
    return ok(
      await readBoardIssue(
        this.runtime.projectDir,
        issueId,
        this.runtime.loadBoard,
      ),
    );
  }

  private async modules(segments: string[]) {
    const id = segments[2] === undefined ? undefined : decode(segments[2]);
    if (id === undefined) throw new QueryError("module id is required");
    const modules =
      this.demo !== undefined ? this.demo.modules : this.runtime.modules;
    const module = modules.find((entry) => entry.id === id);
    if (module === undefined) throw new QueryError("module not available");
    const now = this.runtime.now();
    const cached = this.moduleCache.get(id);
    if (cached !== undefined && now - cached.at < CACHE_MS)
      return ok(cached.value);
    const value = await loadModuleData(module, {
      projectDir: this.runtime.projectDir,
      url: this.runtime.url,
    });
    this.moduleCache.set(id, { at: now, value });
    return ok(value);
  }

  private async persistence(): Promise<WebUiHealth["persistence"]> {
    return (await this.persistencePresent()) ? "present" : "absent";
  }

  private async persistencePresent(): Promise<boolean> {
    if (this.runtime.databasePath === undefined) return false;
    return Bun.file(this.runtime.databasePath).exists();
  }

  private async daemon(): Promise<WebUiHealth["daemon"]> {
    const now = this.runtime.now();
    if (this.daemonCache !== undefined && now - this.daemonCache.at < CACHE_MS)
      return this.daemonCache.value;
    const value =
      this.runtime.probeDaemon === undefined
        ? await probeDaemon(this.runtime.socketPath)
        : await this.runtime.probeDaemon(this.runtime.socketPath).then(
            (online) => (online ? "online" : "offline"),
            () => "unknown" as const,
          );
    this.daemonCache = { at: now, value };
    return value;
  }

  private async asset(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return envelope(
        {
          ok: false,
          error: "read-only server: only GET and HEAD are supported",
        },
        405,
        request.method === "HEAD",
      );
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return html(await this.assets.indexHtml(), request.method === "HEAD");
    }
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }
    const response = await this.assets.read(url.pathname);
    if (response !== undefined) {
      return request.method === "HEAD"
        ? new Response(null, {
            status: response.status,
            headers: response.headers,
          })
        : response;
    }
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

function ok(data: unknown): { data: WebUiEnvelope<unknown>; status: number } {
  return { data: { ok: true, data }, status: 200 };
}

function envelope(
  body: WebUiEnvelope<unknown>,
  status: number,
  head: boolean,
): Response {
  return new Response(head ? null : JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
      "x-frame-options": "DENY",
    },
  });
}

function html(body: string, head: boolean): Response {
  return new Response(head ? null : body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new QueryError("malformed path");
  }
}

function optionalString(value: string | null, max: number): string | undefined {
  if (value === null || value === "") return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Additive bounded run-list filter used to find current executions without
 * changing the default `/api/runs` creation-order contract. `active=running`
 * is accepted as a convenient alias for `status=running`.
 */
function runStatusFilter(url: URL): RunStatus | undefined {
  const raw = url.searchParams.get("status");
  if (raw !== null && raw !== "") {
    if (!RUN_STATUSES.has(raw as RunStatus)) {
      throw new QueryError(
        "status must be idle, running, paused, completed, failed or cancelled",
      );
    }
    return raw as RunStatus;
  }
  const active = url.searchParams.get("active");
  if (active === null || active === "") return undefined;
  if (active === "running" || active === "1" || active === "true")
    return "running";
  throw new QueryError("active only accepts running");
}

function emptyActivity(runId: string, limit: number) {
  return {
    snapshotVersion: 1,
    readOnly: true as const,
    runId,
    limit,
    truncated: false,
    nextCursor: null,
    highWaterMark: 0,
    atEnd: true,
    records: [],
    projectionErrors: [],
  };
}

export function statusFor(error: unknown): number {
  if (error instanceof QueryError) return 400;
  if (error instanceof BoardIssueNotFoundError) return 404;
  if (error instanceof AgentFlowError) {
    switch (error.code) {
      case "not_found":
        return 404;
      case "validation":
        return 400;
      case "conflict":
        return 409;
      default:
        return 500;
    }
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === "NOT_FOUND" || code === "not_found") return 404;
  if (code === "USAGE" || code === "CONFIG" || code === "validation")
    return 400;
  return 500;
}

export async function probeDaemon(
  socketPath: string | undefined,
): Promise<WebUiHealth["daemon"]> {
  if (socketPath === undefined) return "offline";
  try {
    const stat = statSync(socketPath);
    if (!stat.isSocket() && !stat.isFile()) return "offline";
  } catch {
    return "offline";
  }
  const client = createClient({ socketPath, timeoutMs: DAEMON_PROBE_MS });
  try {
    await client.limits();
    return "online";
  } catch {
    return "offline";
  } finally {
    await client.close().catch(() => undefined);
  }
}

export { readBoard };
