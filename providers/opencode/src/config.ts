import { OpenCodeConfigError } from "./errors";
import { asString, isRecord, parseModelRef } from "./normalize";
import type {
  AgentSpec,
  AuthReference,
  AuthReferenceObject,
  ModelRef,
  OpenCodeAdapterOptions,
  OpenCodeProfileSettings,
  OpenCodeTimeouts,
  Profile,
} from "./types";

export interface ResolvedTimeouts {
  requestMs: number;
  sessionReadyMs: number;
  turnMs: number;
  waitMs: number;
}

export interface ResolvedConnection {
  endpoint: string;
  headers: Record<string, string>;
  timeouts: ResolvedTimeouts;
  settings: OpenCodeProfileSettings;
}

const DEFAULT_TIMEOUTS: ResolvedTimeouts = {
  requestMs: 15_000,
  sessionReadyMs: 5_000,
  turnMs: 120_000,
  waitMs: 10_000,
};

export function readSettings(profile: Profile): OpenCodeProfileSettings {
  return isRecord(profile.settings)
    ? (profile.settings as OpenCodeProfileSettings)
    : {};
}

function mergeTimeouts(
  base: ResolvedTimeouts,
  ...overrides: Array<OpenCodeTimeouts | undefined>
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

export function resolveEndpoint(
  profile: Profile,
  options: OpenCodeAdapterOptions,
): string {
  const settings = readSettings(profile);
  let endpoint = asString(settings.endpoint);

  if (!endpoint && settings.endpointName) {
    endpoint =
      options.resolveEndpoint?.(settings.endpointName) ??
      options.endpoints?.[settings.endpointName];
    if (!endpoint) {
      throw new OpenCodeConfigError(
        `No endpoint registered for name "${settings.endpointName}". Port discovery is deliberately not automatic.`,
      );
    }
  }

  if (!endpoint) {
    throw new OpenCodeConfigError(
      `Profile "${profile.id}" has no OpenCode endpoint. Set settings.endpoint or a deliberate settings.endpointName.`,
    );
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw new OpenCodeConfigError(`Invalid OpenCode endpoint "${endpoint}".`, {
      cause: error,
    });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OpenCodeConfigError("OpenCode endpoint must use http or https.");
  }
  if (url.username || url.password) {
    throw new OpenCodeConfigError(
      "OpenCode endpoint must not embed credentials; use settings.auth instead.",
    );
  }
  assertLoopback(url, options.allowNonLoopback === true);

  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function assertLoopback(url: URL, allowNonLoopback: boolean): void {
  if (allowNonLoopback) return;
  const host = url.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  ) {
    return;
  }
  throw new OpenCodeConfigError(
    `OpenCode endpoint "${url.origin}" is not loopback. Local-only adapter; pass allowNonLoopback explicitly only for a deliberate deployment.`,
  );
}

interface NormalizedAuth {
  kind: "bearer" | "header";
  name?: string;
  value?: string;
  ref?: string;
}

function normalizeAuth(auth: AuthReference, profile: Profile): NormalizedAuth {
  if (typeof auth === "string") {
    if (!auth) {
      throw new OpenCodeConfigError(
        `Profile "${profile.id}" has an empty auth reference.`,
      );
    }
    return { kind: "bearer", ref: auth };
  }
  if (!isRecord(auth)) {
    throw new OpenCodeConfigError(
      `Profile "${profile.id}" has an unsupported auth reference.`,
    );
  }
  const object = auth as AuthReferenceObject;
  const kind = object.type === "header" || object.header ? "header" : "bearer";
  const value = object.value ?? object.token;
  const ref = object.ref ?? object.tokenRef;
  if (!value && !ref) {
    throw new OpenCodeConfigError(
      `Profile "${profile.id}" auth reference has neither value nor ref.`,
    );
  }
  if (kind === "header" && !(object.name ?? object.header)) {
    throw new OpenCodeConfigError(
      `Profile "${profile.id}" header auth reference requires a name.`,
    );
  }
  return { kind, name: object.name ?? object.header, value, ref };
}

async function resolveAuthValue(
  reference: { value?: string; ref?: string },
  profile: Profile,
  options: OpenCodeAdapterOptions,
): Promise<string> {
  if (reference.value) return reference.value;
  if (!reference.ref) {
    throw new OpenCodeConfigError(
      `Profile "${profile.id}" auth reference has neither value nor ref.`,
    );
  }
  if (!options.resolveCredential) {
    throw new OpenCodeConfigError(
      `Profile "${profile.id}" uses credential reference "${reference.ref}" but no resolveCredential function was supplied.`,
    );
  }
  const value = await options.resolveCredential(reference.ref, profile);
  if (!value) {
    throw new OpenCodeConfigError(
      `Credential reference "${reference.ref}" for profile "${profile.id}" resolved to nothing.`,
    );
  }
  return value;
}

export async function resolveConnection(
  profile: Profile,
  options: OpenCodeAdapterOptions,
): Promise<ResolvedConnection> {
  const settings = readSettings(profile);
  const endpoint = resolveEndpoint(profile, options);
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
    ...(settings.headers ?? {}),
  };

  if (settings.auth !== undefined) {
    const auth = normalizeAuth(settings.auth, profile);
    const token = await resolveAuthValue(auth, profile, options);
    if (auth.kind === "bearer") {
      headers.authorization = `Bearer ${token}`;
    } else {
      headers[auth.name as string] = token;
    }
  }

  const timeouts = mergeTimeouts(
    DEFAULT_TIMEOUTS,
    options.timeouts,
    settings.timeouts,
  );

  return { endpoint, headers, timeouts, settings };
}

/**
 * Resolve the concrete native model. A model is required: OpenCode sessions
 * are verified by polling for an explicitly requested provider/model pair.
 */
export function resolveModel(agent: AgentSpec, profile: Profile): ModelRef {
  const settings = readSettings(profile);
  const candidates: Array<[string, unknown]> = [
    ["agent.model", agent.model],
    ["agent.settings.model", agent.settings?.model],
    ["profile.model", profile.model],
    ["profile.settings.model", settings.model],
  ];
  for (const [source, value] of candidates) {
    if (value === undefined || value === null || value === "") continue;
    return parseModelRef(value, source);
  }
  throw new OpenCodeConfigError(
    `No concrete model configured for profile "${profile.id}" (agent "${agent.id}").`,
  );
}

export function tryResolveModel(
  agent: AgentSpec,
  profile: Profile,
): ModelRef | undefined {
  try {
    return resolveModel(agent, profile);
  } catch {
    return undefined;
  }
}

export function resolveTurnDelivery(
  settings: OpenCodeProfileSettings,
): "queue" | "steer" {
  return settings.turnDelivery === "steer" ? "steer" : "queue";
}

/**
 * Resolve the native location directory. Only explicit profile settings or an
 * explicit host-provided default are used; the adapter never invents a cwd.
 */
export function resolveDirectory(
  profile: Profile,
  options: OpenCodeAdapterOptions,
): string | undefined {
  const settings = readSettings(profile);
  return (
    asString(settings.directory) ??
    asString(settings.cwd) ??
    asString(options.defaultCwd)
  );
}
