import { redactValue } from "@nones/agentflow-core";
import { safeError, scrubValue } from "./security";
import type {
  WebUiModule,
  WebUiModuleContext,
  WebUiModuleDescriptor,
  WebUiModulePayload,
} from "./types";

export const MODULE_TIMEOUT_MS = 2_000;
export const MODULE_PAYLOAD_MAX_BYTES = 256 * 1024;

/**
 * Identity helper for trusted config modules. It validates the data-only
 * descriptor and returns the same object, so config can stay terse:
 *
 *   ui: { modules: [defineWebUiModule({ id, title, section, load })] }
 */
export function defineWebUiModule(module: WebUiModule): WebUiModule {
  if (!module || typeof module !== "object")
    throw new Error("defineWebUiModule requires an object");
  if (typeof module.id !== "string" || module.id.trim() === "")
    throw new Error("defineWebUiModule requires a non-empty id");
  if (typeof module.title !== "string" || module.title.trim() === "")
    throw new Error("defineWebUiModule requires a non-empty title");
  if (typeof module.load !== "function")
    throw new Error("defineWebUiModule requires load(context)");
  return module;
}

export function moduleDescriptor(module: WebUiModule): WebUiModuleDescriptor {
  return {
    id: module.id,
    title: module.title,
    ...(module.section === undefined ? {} : { section: { ...module.section } }),
  };
}

/**
 * Run one operator-enabled module with a fixed project context and a bounded
 * result. A module can report its own unavailable state by throwing or by
 * returning `{ state: "unavailable", reason }`; both stay explicit.
 */
export async function loadModuleData(
  module: WebUiModule,
  context: WebUiModuleContext,
  timeoutMs = MODULE_TIMEOUT_MS,
): Promise<WebUiModulePayload> {
  const descriptor = moduleDescriptor(module);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const loaded = await Promise.race([
      Promise.resolve().then(() => module.load(context)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("module timed out")),
          timeoutMs,
        );
      }),
    ]);
    if (
      loaded !== null &&
      typeof loaded === "object" &&
      !Array.isArray(loaded) &&
      (loaded as Record<string, unknown>).state === "unavailable"
    ) {
      const record = loaded as Record<string, unknown>;
      return {
        state: "unavailable",
        module: descriptor,
        ...(typeof record.reason === "string"
          ? { reason: safeError(record.reason) }
          : { reason: "module reported unavailable" }),
      };
    }
    const bounded = boundPayload(loaded);
    return {
      state: "available",
      module: descriptor,
      data: bounded.data,
      ...(bounded.truncated ? { truncated: true } : {}),
    };
  } catch (error) {
    return {
      state: "unavailable",
      module: descriptor,
      reason: safeError(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function boundPayload(value: unknown): { data: unknown; truncated: boolean } {
  const redacted = redactValue(value, 64 * 1024);
  const scrubbed = scrubValue(redacted.value);
  let serialized: string;
  try {
    serialized = JSON.stringify(scrubbed) ?? "null";
  } catch {
    return { data: { truncated: true }, truncated: true };
  }
  if (Buffer.byteLength(serialized) <= MODULE_PAYLOAD_MAX_BYTES) {
    return { data: scrubbed, truncated: redacted.state === "truncated" };
  }
  return {
    data: {
      truncated: true,
      preview: serialized.slice(0, 4096),
    },
    truncated: true,
  };
}
