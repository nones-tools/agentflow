import { CodexConfigError } from "./errors";
import { asString, isRecord } from "./json";
import type {
  AgentSpec,
  CodexAdapterOptions,
  CodexApprovalPolicy,
  CodexProfileSettings,
  CodexSandbox,
  CodexTimeouts,
  Profile,
} from "./types";

export interface ResolvedTimeouts {
  modelsMs: number;
  openMs: number;
  turnMs: number;
  killGraceMs: number;
}

const DEFAULT_TIMEOUTS: ResolvedTimeouts = {
  modelsMs: 15_000,
  openMs: 20_000,
  turnMs: 300_000,
  killGraceMs: 2_000,
};

export const SANDBOXES: readonly CodexSandbox[] = [
  "read-only",
  "workspace-write",
  "danger-full-access",
];

export const APPROVAL_POLICIES: readonly CodexApprovalPolicy[] = [
  "untrusted",
  "on-failure",
  "on-request",
  "never",
];

/**
 * Values that would implicitly bypass the sandbox or approvals. They are
 * recognised only so they can be refused with an explicit error.
 */
const BYPASS_ALIASES = new Set([
  "bypass",
  "bypass-approvals",
  "dangerously-bypass-approvals-and-sandbox",
  "dangerously-bypass",
  "no-sandbox",
  "yolo",
]);

export function readSettings(profile: Profile): CodexProfileSettings {
  return isRecord(profile.settings)
    ? (profile.settings as CodexProfileSettings)
    : {};
}

function mergeTimeouts(
  base: ResolvedTimeouts,
  ...overrides: Array<CodexTimeouts | undefined>
): ResolvedTimeouts {
  const result = { ...base };
  for (const override of overrides) {
    if (!override || !isRecord(override)) continue;
    for (const key of Object.keys(result) as Array<keyof ResolvedTimeouts>) {
      const value = override[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        result[key] = value;
      }
    }
  }
  return result;
}

export function resolveTimeouts(
  profile: Profile,
  options: CodexAdapterOptions,
): ResolvedTimeouts {
  const merged = mergeTimeouts(
    DEFAULT_TIMEOUTS,
    options.timeouts,
    readSettings(profile).timeouts,
  );
  return {
    ...merged,
    killGraceMs: options.killGraceMs ?? merged.killGraceMs,
  };
}

/**
 * Resolve the exact model for a turn. An agent-level override wins, then the
 * profile. There is no native default: an unselected model is a config error.
 */
export function resolveModel(agent: AgentSpec, profile: Profile): string {
  const candidates: Array<[string, unknown]> = [
    ["agent.model", agent.model],
    ["agent.settings.model", agent.settings?.model],
    ["profile.model", profile.model],
    ["profile.settings.model", readSettings(profile).model],
  ];
  for (const [source, value] of candidates) {
    const model = asString(value)?.trim();
    if (model) return model;
    if (value !== undefined && value !== null && value !== "") {
      throw new CodexConfigError(
        `Codex ${source} for profile "${profile.id}" must be a non-empty string.`,
      );
    }
  }
  throw new CodexConfigError(
    `No concrete Codex model configured for profile "${profile.id}" (agent "${agent.id}").`,
  );
}

export function tryResolveModel(
  agent: AgentSpec,
  profile: Profile,
): string | undefined {
  try {
    return resolveModel(agent, profile);
  } catch {
    return undefined;
  }
}

function isSandbox(value: string): value is CodexSandbox {
  return (SANDBOXES as readonly string[]).includes(value);
}

function isApproval(value: string): value is CodexApprovalPolicy {
  return (APPROVAL_POLICIES as readonly string[]).includes(value);
}

/**
 * Resolve the sandbox. Profile settings win over the adapter default. A value
 * that implies bypass is rejected rather than forwarded.
 */
export function resolveSandbox(
  profile: Profile,
  options: CodexAdapterOptions,
): CodexSandbox {
  const raw =
    asString(readSettings(profile).sandbox) ??
    options.defaultSandbox ??
    "workspace-write";
  const value = raw.trim().toLowerCase();
  if (BYPASS_ALIASES.has(value)) {
    throw new CodexConfigError(
      `Profile "${profile.id}" requests sandbox "${raw}", which implicitly bypasses the sandbox. Configure an explicit sandbox (${SANDBOXES.join(", ")}).`,
    );
  }
  if (!isSandbox(value)) {
    throw new CodexConfigError(
      `Profile "${profile.id}" has unsupported sandbox "${raw}". Use one of ${SANDBOXES.join(", ")}.`,
    );
  }
  return value;
}

export function resolveApprovalPolicy(
  profile: Profile,
  options: CodexAdapterOptions,
): CodexApprovalPolicy {
  const raw =
    asString(readSettings(profile).approvalPolicy) ??
    options.defaultApprovalPolicy ??
    "on-request";
  const value = raw.trim().toLowerCase();
  if (BYPASS_ALIASES.has(value)) {
    throw new CodexConfigError(
      `Profile "${profile.id}" requests approval policy "${raw}", which implicitly bypasses approvals. Configure an explicit policy (${APPROVAL_POLICIES.join(", ")}).`,
    );
  }
  if (!isApproval(value)) {
    throw new CodexConfigError(
      `Profile "${profile.id}" has unsupported approval policy "${raw}". Use one of ${APPROVAL_POLICIES.join(", ")}.`,
    );
  }
  return value;
}

/** Settings that are not timeouts, models or safety: reasoning and provider. */
export function resolveReasoningEffort(profile: Profile): string | undefined {
  return asString(readSettings(profile).reasoningEffort)?.trim() || undefined;
}

export function resolveModelProvider(profile: Profile): string | undefined {
  return asString(readSettings(profile).modelProvider)?.trim() || undefined;
}

export function resolveModelsEndpoint(
  profile: Profile,
  options: CodexAdapterOptions,
): string | undefined {
  const value =
    asString(options.modelsEndpoint) ??
    asString(readSettings(profile).modelsEndpoint);
  if (value === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new CodexConfigError(`Invalid models endpoint "${value}".`, {
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CodexConfigError("modelsEndpoint must use http or https.");
  }
  if (url.username || url.password) {
    throw new CodexConfigError("modelsEndpoint must not embed credentials.");
  }
  return url.toString().replace(/\/$/, "");
}

/**
 * Location used for inventory and shorthand probes. Explicit profile settings
 * win, then the adapter default; the adapter never invents a cwd.
 */
export function resolveDirectory(profile: Profile, fallback: string): string {
  const settings = readSettings(profile);
  return asString(settings.cwd) ?? asString(settings.directory) ?? fallback;
}

/** Turn cwd must be an explicit agent location. */
export function requireTurnCwd(agent: AgentSpec): string {
  const cwd = asString(agent.cwd)?.trim();
  if (!cwd) {
    throw new CodexConfigError(
      `Agent "${agent.id}" has no cwd; Codex turns require an isolated working directory.`,
    );
  }
  return cwd;
}

export interface ResolvedCommand {
  command: string;
  argsPrefix: readonly string[];
}

/**
 * Split `CODEX_COMMAND` into an executable and fixed prefix args. A quoted
 * prefix such as `bun /abs/app.js` is supported; it is never shell-evaluated.
 */
export function resolveCodexCommand(
  env: Record<string, string | undefined>,
): ResolvedCommand {
  const raw = env.CODEX_COMMAND?.trim();
  const parts = raw ? splitCommand(raw) : ["codex"];
  const [command, ...argsPrefix] = parts;
  if (!command) {
    throw new CodexConfigError("CODEX_COMMAND is empty.");
  }
  return { command, argsPrefix };
}

function splitCommand(raw: string): string[] {
  const parts: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of raw.matchAll(pattern)) {
    parts.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return parts.filter((part) => part.length > 0);
}

/**
 * Environment for a spawned child. It is a copy of the parent environment so
 * Codex can find its own authentication, without any adapter-level secret
 * injection. No tokens are read or written here.
 */
export function buildChildEnv(
  parent: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = {};
  for (const key of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "CODEX_HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "SYSTEMROOT",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
  ]) {
    if (parent[key] !== undefined) child[key] = parent[key];
  }
  return child;
}

/** A cwd the app-server child can start in even without an agent directory. */
export function defaultInventoryCwd(
  env: Record<string, string | undefined>,
): string {
  return asString(env.HOME) ?? asString(env.PWD) ?? ".";
}
