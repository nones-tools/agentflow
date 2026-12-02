import { CodexConfigError, CodexProcessError } from "./errors";
import { asString, asStringArray, isRecord, type JsonRecord } from "./json";
import { initializeRpc, SpawnedJsonRpcClient } from "./jsonrpc";
import type { ModelInfo, SpawnLike } from "./types";

/** Service tiers and cheap variants share a base id; hidden is always excluded. */
const VARIANT_SUFFIX = /\/(?:minimal|low|medium|high|xhigh|fast)$/i;

export interface ModelListPage {
  data: readonly JsonRecord[];
  nextCursor?: string;
}

/** Parse one `model/list` result page without trusting its contents. */
export function parseModelListPage(result: unknown): ModelListPage {
  if (!isRecord(result)) {
    throw new CodexProcessError("model/list returned a non-object result.");
  }
  const data = Array.isArray(result.data) ? result.data : undefined;
  if (!data) {
    throw new CodexProcessError("model/list result has no data array.");
  }
  return {
    data: data.filter(isRecord),
    nextCursor: asString(result.nextCursor),
  };
}

/**
 * Convert one native model entry to the exact id that `--model` accepts.
 * The `id` is preferred; `model` is used only when `id` is absent. Labels,
 * provider display names and reasoning efforts are optional metadata.
 */
export function normalizeModel(entry: JsonRecord): ModelInfo | undefined {
  const id = asString(entry.model) ?? asString(entry.id);
  if (!id) return undefined;
  const label =
    asString(entry.displayName) ??
    asString(entry.name) ??
    (id === entry.id ? undefined : asString(entry.id));
  const provider =
    asString(entry.provider) ??
    asString(entry.providerId) ??
    asString(entry.providerID);
  const description = asString(entry.description);
  const efforts = effortIds(entry.supportedReasoningEfforts);
  return {
    id,
    ...(label === undefined ? {} : { label }),
    ...(provider === undefined ? {} : { provider }),
    ...(description === undefined ? {} : { description }),
    ...(entry.isDefault === true ? { default: true } : {}),
    ...(efforts === undefined ? {} : { reasoningEfforts: efforts }),
  };
}

function effortIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") ids.push(entry);
    else if (isRecord(entry)) {
      const effort = asString(entry.reasoningEffort);
      if (effort) ids.push(effort);
    }
  }
  return ids.length > 0 ? [...new Set(ids)] : undefined;
}

export interface CollectModelsOptions {
  entries: readonly JsonRecord[];
  collapseVariants: boolean;
}

/**
 * Collapse paged entries into a stable inventory. Hidden entries are always
 * excluded; duplicates keep their first appearance; when only variants of a
 * base id remain a representative is kept but flagged so it is not the default.
 */
export function collectModels(options: CollectModelsOptions): ModelInfo[] {
  const byId = new Map<string, ModelInfo>();
  for (const entry of options.entries) {
    if (entry.hidden === true) continue;
    const model = normalizeModel(entry);
    if (!model) continue;
    const existing = byId.get(model.id);
    if (!existing) {
      byId.set(model.id, model);
      continue;
    }
    // Prefer the entry that carries the default marker or more metadata.
    if (model.default && !existing.default) byId.set(model.id, model);
  }
  if (!options.collapseVariants) return [...byId.values()];
  return [...byId.values()].filter((model) => !VARIANT_SUFFIX.test(model.id));
}

export interface ModelInventorySource {
  /** Spawned command prefix, for example `["codex", "app-server"]`. */
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string | undefined>;
  spawn: SpawnLike;
}

export interface ModelInventoryRequest {
  source: ModelInventorySource;
  timeoutMs: number;
  maxPages: number;
  pageSize: number;
  collapseVariants: boolean;
}

const CLIENT_INFO = {
  name: "agentflow",
  title: "AgentFlow",
  version: "0.1.0",
};

/**
 * Read the official `model/list` inventory through a fresh app-server child.
 * The exchange is bounded by `timeoutMs` for the handshake and for every page,
 * and by `maxPages`/`pageSize` for the total inventory.
 */
export async function fetchModelInventory(
  request: ModelInventoryRequest,
): Promise<ModelInfo[]> {
  const rpc = new SpawnedJsonRpcClient({
    command: request.source.command,
    args: request.source.args,
    cwd: request.source.cwd,
    env: request.source.env,
    spawn: request.source.spawn,
  });
  try {
    await initializeRpc(rpc, CLIENT_INFO, request.timeoutMs);
    const entries: JsonRecord[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < request.maxPages; page += 1) {
      const result = await rpc.request<unknown>(
        "model/list",
        {
          ...(request.pageSize > 0 ? { limit: request.pageSize } : {}),
          ...(cursor === undefined ? {} : { cursor }),
        },
        request.timeoutMs,
      );
      const parsed = parseModelListPage(result);
      entries.push(...parsed.data);
      if (parsed.nextCursor === undefined || parsed.nextCursor === cursor)
        break;
      cursor = parsed.nextCursor;
    }
    return collectModels({
      entries,
      collapseVariants: request.collapseVariants,
    });
  } finally {
    await rpc.close();
  }
}

/** Validate that a concrete model was selected. No silent default. */
export function requireModel(
  model: string | undefined,
  profileId: string,
): string {
  if (!model || !model.trim()) {
    throw new CodexConfigError(
      `Profile "${profileId}" has no concrete Codex model. Set profile.model (an id returned by listModels).`,
    );
  }
  return model.trim();
}
