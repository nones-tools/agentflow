import { join } from "node:path";
import {
  INSPECTION_DEFAULT_LIMIT,
  INSPECTION_MAX_LIMIT,
  InspectionReader,
  type InspectOptions,
  type InspectionPage,
  type InspectionSummary,
  type LogsPage,
  type ReadLogsOptions,
  type RunHeader,
  type RunListItem,
  type StepSummary,
} from "@nones/agentflow-core/inspection";
import { writeJson, writeJsonLine } from "./json";
import { CliError, NotFoundError, UsageError } from "./errors";
import { AgentFlowError } from "@nones/agentflow-core";
import type { Writer } from "./types";

/**
 * `agentflow inspect` / `agentflow logs` — offline, read-only SQLite readers.
 *
 * Both commands open `<stateDir>/state.db` with `bun:sqlite` in `readonly` mode
 * and never connect to a daemon, so they answer while AgentFlow is stopped.
 * Every list is keyset-paginated with a bounded page size and each record's
 * payload is bounded and redacted before it reaches stdout.
 */

export interface InspectionDeps {
  /** Absolute or resolved state directory holding `state.db`. */
  stateDir: string;
  /** Override the database file path (defaults to `<stateDir>/state.db`). */
  databasePath?: string;
  out: Writer;
  err?: Writer;
  json?: boolean;
  /** Override for tests: returns the reader used for the query. */
  open?: (path: string) => InspectionReader;
}

export interface InspectCommandOptions extends InspectionDeps {
  selector?: string;
  project?: string;
  phase?: string;
  round?: string | number;
  agent?: string;
  failed?: boolean;
  after?: string;
  limit?: string | number;
  follow?: boolean;
  /** Follow poll interval. */
  intervalMs?: number;
  /** Stop following after this many polls (tests and non-interactive use). */
  once?: boolean;
}

export interface LogsCommandOptions extends InspectionDeps {
  run: string;
  agent?: string;
  step?: string;
  level?: string;
  errors?: boolean;
  after?: string;
  limit?: string | number;
  follow?: boolean;
  intervalMs?: number;
  once?: boolean;
}

export function defaultDatabasePath(stateDir: string): string {
  return join(stateDir, "state.db");
}

function openReader(options: InspectionDeps, path: string): InspectionReader {
  if (options.open !== undefined) return options.open(path);
  try {
    return new InspectionReader(path);
  } catch (error) {
    throw asCliInspectionError(error);
  }
}

/**
 * Map a core inspection failure onto the CLI's error taxonomy. `CliError`
 * already carries the right exit code; a core `not_found` (missing run or
 * missing state database) becomes `NotFoundError` with exit code 3; an
 * invalid or conflicting request stays a usage/config error.
 */
function asCliInspectionError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const code =
    error instanceof AgentFlowError
      ? error.code
      : (error as { code?: unknown } | undefined)?.code;
  const message =
    error instanceof Error ? error.message || error.name : String(error);
  if (code === "not_found") return new NotFoundError(message);
  if (code === "validation") return new UsageError(message);
  if (code === "conflict") return new CliError(message, { code: "CONFIG" });
  return new CliError(message, { code: "RUNTIME" });
}

function parseLimit(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > INSPECTION_MAX_LIMIT
  ) {
    throw new UsageError(
      `--limit must be an integer between 1 and ${INSPECTION_MAX_LIMIT}`,
    );
  }
  return parsed;
}

function parseRound(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UsageError("--round must be a non-negative integer");
  }
  return parsed;
}

export async function inspectRuns(
  options: InspectCommandOptions,
): Promise<InspectionPage> {
  const limit = parseLimit(options.limit);
  const inspectOptions: InspectOptions = {
    ...(options.selector === undefined ? {} : { selector: options.selector }),
    ...(options.project === undefined ? {} : { project: options.project }),
    ...(options.phase === undefined ? {} : { phase: options.phase }),
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.failed === true ? { failed: true } : {}),
    ...(options.after === undefined ? {} : { after: options.after }),
    ...(limit === undefined ? {} : { limit }),
  };
  const round = parseRound(options.round);
  if (round !== undefined) inspectOptions.round = round;

  const path = options.databasePath ?? defaultDatabasePath(options.stateDir);
  const reader = openReader(options, path);
  try {
    const page = reader.inspect(inspectOptions);
    if (options.json === true) {
      writeJson(options.out, page);
    } else {
      options.out.write(
        page.mode === "runs"
          ? renderRunsPage(page)
          : renderSnapshotPage(page, round !== undefined),
      );
    }
    if (options.follow === true) {
      await followRuns(reader, inspectOptions, page, options);
    }
    return page;
  } catch (error) {
    throw asCliInspectionError(error);
  } finally {
    reader.close();
  }
}

export async function readRunLogs(
  options: LogsCommandOptions,
): Promise<LogsPage> {
  if (typeof options.run !== "string" || options.run.length === 0) {
    throw new UsageError("logs requires a run id or name");
  }
  const limit = parseLimit(options.limit);
  const logsOptions: ReadLogsOptions = {
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.step === undefined ? {} : { step: options.step }),
    ...(options.level === undefined ? {} : { level: options.level }),
    ...(options.errors === true ? { errorsOnly: true } : {}),
    ...(options.after === undefined ? {} : { after: options.after }),
    ...(limit === undefined ? {} : { limit }),
  };
  const path = options.databasePath ?? defaultDatabasePath(options.stateDir);
  const reader = openReader(options, path);
  try {
    const page = reader.readRunLogs(options.run, logsOptions);
    if (options.json === true) {
      writeJson(options.out, page);
    } else {
      options.out.write(renderLogsPage(page));
    }
    if (options.follow === true) {
      await followLogs(reader, options.run, logsOptions, page, options);
    }
    return page;
  } catch (error) {
    throw asCliInspectionError(error);
  } finally {
    reader.close();
  }
}

async function followRuns(
  reader: InspectionReader,
  inspectOptions: InspectOptions,
  first: InspectionPage,
  options: InspectCommandOptions,
): Promise<void> {
  const interval = Math.max(50, options.intervalMs ?? 1000);
  let page = first;
  while (options.once !== true && page.summary?.run.decided !== true) {
    await Bun.sleep(interval);
    const next = reader.inspect(inspectOptions);
    const { at: _nextAt, ...nextData } = next;
    const { at: _pageAt, ...previousData } = page;
    page = next;
    if (Bun.deepEquals(nextData, previousData)) continue;
    if (options.json === true) writeJsonLine(options.out, next);
    else
      options.out.write(
        next.mode === "runs"
          ? renderRunsPage(next)
          : renderSnapshotPage(next, false),
      );
  }
}

async function followLogs(
  reader: InspectionReader,
  run: string,
  logsOptions: ReadLogsOptions,
  first: LogsPage,
  options: LogsCommandOptions,
): Promise<void> {
  const interval = Math.max(50, options.intervalMs ?? 1000);
  let cursor = first.nextCursor ?? undefined;
  while (true) {
    if (options.once === true) return;
    await Bun.sleep(interval);
    const next = reader.readRunLogs(run, { ...logsOptions, after: cursor });
    cursor = next.nextCursor ?? cursor;
    if (next.records.length === 0) continue;
    if (options.json === true) {
      for (const record of next.records) writeJsonLine(options.out, record);
    } else {
      options.out.write(`${next.records.map(formatLogLine).join("\n")}\n`);
    }
  }
}

// ---------------------------------------------------------------- rendering

function renderRunsPage(page: InspectionPage): string {
  const runs = page.runs ?? [];
  const lines: string[] = [];
  if (runs.length === 0) {
    lines.push("no runs recorded");
  } else {
    lines.push(
      "ID                              STATUS     UPDATED               NAME / PROJECT",
    );
    for (const run of runs) lines.push(formatRunLine(run));
  }
  lines.push("");
  lines.push(
    `page: ${runs.length} of limit ${page.limit}${page.truncated ? " (truncated)" : ""}`,
  );
  lines.push(
    `cursor: ${page.nextCursor ?? "-"}  high-water: ${page.highWaterMark}`,
  );
  return `${lines.join("\n")}\n`;
}

function formatRunLine(run: RunListItem): string {
  const updated = new Date(run.updatedAt).toISOString();
  const label = run.name ?? "-";
  // A run that recorded no project still lists with its id; it is not missing.
  const project = run.project.dir ?? run.project.id ?? "-";
  return `${run.id.padEnd(31)} ${run.status.padEnd(10)} ${updated}  ${label} / ${project}`;
}

function renderSnapshotPage(
  page: InspectionPage,
  roundFiltered: boolean,
): string {
  const lines: string[] = [];
  const header = page.header;
  const summary = page.summary;
  if (header !== undefined) lines.push(headerLines(header));
  if (summary !== undefined) lines.push(summaryLines(summary));
  if (roundFiltered) {
    lines.push("");
    lines.push(
      "rounds: not recorded for this run (derived from waves only; no rounds are invented)",
    );
  }
  const phases = page.phases ?? [];
  if (phases.length > 0) {
    lines.push("");
    lines.push("PHASES");
    for (const phase of phases) {
      const label = phase.phaseId ?? phase.waveId;
      const counts = phase.counts;
      lines.push(
        `  ${String(phase.index).padStart(2)}  ${label} (${phase.waveId})  ${phase.status}  ${counts.completed}/${counts.total} done${counts.current > 0 ? `  ${counts.current} blocked/failed` : ""}`,
      );
    }
  }
  const steps = page.steps ?? [];
  if (steps.length > 0) {
    lines.push("");
    lines.push("STEPS");
    for (const step of steps) lines.push(formatStepLine(step));
  }
  const artifacts = page.artifacts ?? [];
  if (artifacts.length > 0) {
    lines.push("");
    lines.push("ARTIFACTS");
    for (const artifact of artifacts) {
      lines.push(
        `  ${artifact.id}  ${artifact.type}  ${artifact.state}${artifact.required ? "  required" : ""}`,
      );
    }
  }
  lines.push("");
  lines.push(
    `cursor: ${page.nextCursor ?? "-"}  high-water: ${page.highWaterMark}`,
  );
  return `${lines.join("\n")}\n`;
}

function headerLines(header: RunHeader): string {
  const lines: string[] = [];
  lines.push(`RUN ${header.id}`);
  if (header.name !== undefined) lines.push(`  name         ${header.name}`);
  // The canonical directory from the snapshot; the id is the fallback and an
  // absent project simply has no line rather than a placeholder path.
  const project = header.project.dir ?? header.project.id;
  if (project !== undefined) lines.push(`  project      ${project}`);
  lines.push(
    `  status       ${header.status}${header.stopped ? " (stopped)" : ""}`,
  );
  lines.push(`  strategy     ${header.strategy}`);
  if (header.planDigest !== undefined)
    lines.push(`  plan digest  ${header.planDigest}`);
  if (header.revision !== undefined)
    lines.push(`  revision     ${header.revision}`);
  if (header.predecessorId !== undefined)
    lines.push(`  parent       ${header.predecessorId}`);
  if (header.successorId !== undefined)
    lines.push(`  successor    ${header.successorId}`);
  if (header.lifecycleReason !== undefined) {
    lines.push(`  lifecycle    ${header.lifecycleReason}`);
  }
  if (header.activeDaemonGeneration !== undefined) {
    lines.push(`  daemon gen   ${header.activeDaemonGeneration}`);
  }
  lines.push(
    `  elapsed      ${formatDuration(header.elapsedMs)}  (created ${new Date(header.createdAt).toISOString()})`,
  );
  if (header.activeTurns > 0) {
    lines.push(
      `  active turns ${header.activeTurns} of ${header.maxConcurrent ?? "unbounded"}`,
    );
  }
  return lines.join("\n");
}

function summaryLines(summary: InspectionSummary): string {
  const lines: string[] = [];
  lines.push("");
  lines.push(
    `waves: ${describeCounts(summary.waves)}  agents: ${describeCounts(summary.agents)}`,
  );
  lines.push(
    `steps: ${summary.steps.completed}/${summary.steps.total} completed  ` +
      `succeeded=${summary.steps.breakdown.succeeded} failed=${summary.steps.breakdown.failed} blocked=${summary.steps.breakdown.blocked}` +
      `  events=${summary.events}`,
  );
  const byWave = formatBreakdown(summary.byWaveStatus);
  const byAgent = formatBreakdown(summary.byAgentStatus);
  if (byWave.length > 0) lines.push(`by wave:  ${byWave}`);
  if (byAgent.length > 0) lines.push(`by agent: ${byAgent}`);
  const recovery = summary.recovery;
  if (recovery.length > 0) {
    lines.push("recovery:");
    for (const item of recovery) {
      lines.push(
        `  ${new Date(item.at).toISOString()}  ${item.action}  ${item.reason}${item.blocker === undefined ? "" : `  (blocked: ${item.blocker})`}`,
      );
    }
  }
  const operations = summary.operations;
  if (operations.length > 0) {
    lines.push("operations:");
    for (const operation of operations) {
      lines.push(
        `  ${new Date(operation.at).toISOString()}  ${operation.kind} by ${operation.actor}${operation.reason === undefined ? "" : `: ${operation.reason}`}`,
      );
    }
  }
  return lines.join("\n");
}

function describeCounts(counts: {
  completed: number;
  total: number;
  current: number;
  breakdown: { succeeded: number; failed: number; blocked: number };
}): string {
  return `${counts.completed}/${counts.total} completed, ${counts.current} blocked/failed`;
}

function formatBreakdown(counts: Record<string, number>): string {
  return Object.entries(counts)
    .filter(([, value]) => value > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
}

function formatStepLine(step: StepSummary): string {
  const parts = [
    `  ${step.phaseId}/${step.waveId}`,
    step.id.padEnd(24),
    step.kind,
    step.status,
  ];
  const extras: string[] = [];
  if (step.model !== undefined) extras.push(step.model);
  if (step.attempts > 0) extras.push(`attempts=${step.attempts}`);
  if (step.reason !== undefined) extras.push(`reason: ${step.reason}`);
  return `${parts.join("  ")}${extras.length > 0 ? `  (${extras.join("; ")})` : ""}`;
}

function renderLogsPage(page: LogsPage): string {
  const lines: string[] = [];
  if (page.records.length === 0) {
    lines.push("no log records");
  } else {
    for (const record of page.records) lines.push(formatLogLine(record));
  }
  if (page.projectionErrors.length > 0) {
    lines.push("");
    for (const error of page.projectionErrors)
      lines.push(`projection: ${error}`);
  }
  lines.push("");
  lines.push(
    `cursor: ${page.nextCursor ?? "-"}  high-water: ${page.highWaterMark}${page.truncated ? "  (truncated)" : ""}`,
  );
  return `${lines.join("\n")}\n`;
}

function formatLogLine(record: LogsPage["records"][number]): string {
  const time = new Date(record.at).toISOString();
  const scope = [record.waveId, record.agentId]
    .filter((part) => part !== undefined)
    .join("/");
  const body =
    record.data === undefined
      ? (record.omitted ?? "")
      : JSON.stringify(record.data);
  const label =
    record.code !== undefined ? `${record.type} [${record.code}]` : record.type;
  return `${record.seq}  ${time}  ${record.level.toUpperCase().padEnd(5)} ${label}${scope === "" ? "" : `  ${scope}`}  ${body}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

/** Default page size, re-exported so callers can document the bound. */
export { INSPECTION_DEFAULT_LIMIT, INSPECTION_MAX_LIMIT };
