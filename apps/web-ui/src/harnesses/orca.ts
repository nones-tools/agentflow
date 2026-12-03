import { defineWebUiModule } from "../modules";
import { safeError } from "../security";
import type { WebUiModule, WebUiModuleContext } from "../types";
import {
  commandLine,
  runCommand,
  type CommandOptions,
  type CommandRunner,
} from "./command";

export const ORCA_MODULE_ID = "orca";
export const ORCA_CLI = "orca";
export const ORCA_SECTION_ID = "orca";

export interface OrcaModuleOptions {
  /** Executable name or absolute path; defaults to the documented `orca` CLI. */
  command?: string;
  /** Injectable host runner for tests or pinned installations. */
  runner?: CommandRunner;
  /** Optional explicit Orca worktree selector; defaults to `path:<projectDir>`. */
  worktree?: string;
  timeoutMs?: number;
}

export interface OrcaHostState {
  available: boolean;
  version?: string;
  runtime?: string;
  target?: string;
  reason?: string;
}

export interface OrcaActivation {
  args: readonly string[];
  command: string;
  url: string;
  worktree: string;
}

const BOUNDARIES = [
  "Opens only the loopback AgentFlow UI URL supplied by the server context.",
  "Uses the installed Orca CLI and embedded browser; it does not launch agents or change Orca configuration.",
  "Command arguments are fixed by this adapter and are never taken from a browser request.",
] as const;

/**
 * Build the documented Orca browser-tab activation. The returned `args` are
 * executed directly by `activateOrca`; `command` is a shell-quoted copy for an
 * operator to read or run deliberately.
 */
export function orcaActivation(
  context: WebUiModuleContext,
  options: OrcaModuleOptions = {},
): OrcaActivation {
  const command = options.command ?? ORCA_CLI;
  const worktree = options.worktree ?? `path:${context.projectDir}`;
  const args = [
    "tab",
    "create",
    "--url",
    context.url,
    "--worktree",
    worktree,
    "--focus",
    "--json",
  ] as const;
  return {
    args,
    command: commandLine(command, args),
    url: context.url,
    worktree,
  };
}

/** Read Orca runtime readiness without mutating the host or inspecting profiles. */
export async function probeOrca(
  options: OrcaModuleOptions = {},
): Promise<OrcaHostState> {
  const runner = options.runner ?? runCommand;
  const command = options.command ?? ORCA_CLI;
  const result = await runner(command, ["status", "--json"], {
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  if (!result.ok) {
    return {
      available: false,
      reason: safeError(
        result.stderr.trim() || "Orca CLI status command failed",
      ),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return {
      available: false,
      reason: "Orca status did not return JSON",
    };
  }
  if (!isRecord(parsed)) {
    return { available: false, reason: "Orca status returned no object" };
  }

  const body = isRecord(parsed.result) ? parsed.result : parsed;
  const app = isRecord(body.app) ? body.app : {};
  const runtime = isRecord(body.runtime) ? body.runtime : {};
  const target = isRecord(body.target) ? body.target : {};
  const runtimeState =
    typeof runtime.state === "string" ? runtime.state : undefined;
  const reachable = runtime.reachable;
  const available =
    parsed.ok !== false &&
    runtimeState === "ready" &&
    reachable !== false &&
    app.running !== false;

  if (!available) {
    return {
      available: false,
      ...(runtimeState === undefined ? {} : { runtime: runtimeState }),
      reason: "Orca runtime is not ready",
    };
  }

  const version =
    typeof runtime.appVersion === "string"
      ? runtime.appVersion
      : typeof app.version === "string"
        ? app.version
        : undefined;
  const targetKind = typeof target.kind === "string" ? target.kind : undefined;
  return {
    available: true,
    ...(version === undefined ? {} : { version }),
    ...(runtimeState === undefined ? {} : { runtime: runtimeState }),
    ...(targetKind === undefined ? {} : { target: targetKind }),
  };
}

/**
 * Opt-in activation for an explicit operator action or CLI wrapper. Module
 * loading only probes and describes the command; it never opens a tab.
 */
export async function activateOrca(
  context: WebUiModuleContext,
  options: OrcaModuleOptions = {},
): Promise<
  | { state: "opened"; url: string; command: string }
  | { state: "unavailable"; reason: string }
> {
  const activation = orcaActivation(context, options);
  const runner = options.runner ?? runCommand;
  const command = options.command ?? ORCA_CLI;
  const result = await runner(command, activation.args, {
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  if (!result.ok) {
    return {
      state: "unavailable",
      reason: safeError(
        result.stderr.trim() || "Orca browser activation failed",
      ),
    };
  }
  return {
    state: "opened",
    url: context.url,
    command: activation.command,
  };
}

/** Build a fresh Orca integration module; the default export uses host defaults. */
export function createOrcaModule(options: OrcaModuleOptions = {}): WebUiModule {
  return defineWebUiModule({
    id: ORCA_MODULE_ID,
    title: "Orca workspace",
    section: {
      id: ORCA_SECTION_ID,
      title: "Orca",
      kind: "module",
      module: ORCA_MODULE_ID,
    },
    async load(context) {
      const host = await probeOrca(options);
      if (!host.available) {
        return {
          state: "unavailable",
          reason: host.reason ?? "Orca is unavailable",
        };
      }
      const activation = orcaActivation(context, options);
      return {
        state: "available",
        integration: "orca",
        url: context.url,
        projectDir: context.projectDir,
        host: {
          command: options.command ?? ORCA_CLI,
          ...(host.version === undefined ? {} : { version: host.version }),
          ...(host.runtime === undefined ? {} : { runtime: host.runtime }),
          ...(host.target === undefined ? {} : { target: host.target }),
        },
        activation: {
          kind: "orca-browser-tab",
          command: activation.command,
          args: activation.args,
          url: activation.url,
          worktree: activation.worktree,
        },
        boundaries: BOUNDARIES,
      };
    },
  });
}

/** Optional integration; import it from trusted AgentFlow UI configuration. */
export const orcaModule = createOrcaModule();

export type OrcaCommandOptions = CommandOptions;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
