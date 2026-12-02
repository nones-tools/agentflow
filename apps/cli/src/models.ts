import type { ProviderAdapter, ProviderModel } from "@nones/agentflow-core";
import type { ProviderComposition } from "./compose";

export async function listModelCatalogues(
  composition: ProviderComposition,
  defaultProfile?: string,
) {
  const profiles = await Promise.all(
    Object.values(composition.profiles).map(async (profile) => {
      const adapter = composition.adapters.get(profile.adapter) as unknown as
        ProviderAdapter | undefined;
      const configuredModel = readConfiguredModel(
        profile.model || profile.settings.model,
        profile.adapter,
      );
      const base = {
        profile: profile.id,
        adapter: profile.adapter,
        configuredModel,
      };
      if (adapter?.listModels === undefined) {
        return { ...base, status: "unsupported" as const, models: [] };
      }
      try {
        const unique = new Map<string, ProviderModel>();
        for (const model of await adapter.listModels(profile)) {
          if (
            typeof model.id !== "string" ||
            model.id.trim() === "" ||
            unique.has(model.id)
          )
            continue;
          unique.set(model.id, {
            id: model.id,
            ...(typeof model.provider === "string"
              ? { provider: model.provider }
              : {}),
            ...(typeof model.label === "string" ? { label: model.label } : {}),
            ...(typeof model.description === "string"
              ? { description: model.description }
              : {}),
            ...(typeof model.default === "boolean"
              ? { default: model.default }
              : {}),
            ...(Array.isArray(model.reasoningEfforts)
              ? {
                  reasoningEfforts: model.reasoningEfforts.filter(
                    (value) => typeof value === "string",
                  ),
                }
              : {}),
          });
        }
        return { ...base, status: "ok" as const, models: [...unique.values()] };
      } catch {
        return { ...base, status: "unavailable" as const, models: [] };
      }
    }),
  );
  return {
    ok:
      profiles.length > 0 &&
      profiles.every((profile) => profile.status === "ok"),
    defaultProfile: defaultProfile ?? null,
    profiles,
  };
}

function readConfiguredModel(value: unknown, adapter: string): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (adapter !== "opencode" || !value || typeof value !== "object")
    return null;

  const model = value as Record<string, unknown>;
  const provider = [model.providerID, model.providerId, model.provider].find(
    (part): part is string => typeof part === "string" && part.trim() !== "",
  );
  const id = [model.id, model.modelID, model.modelId, model.model].find(
    (part): part is string => typeof part === "string" && part.trim() !== "",
  );
  return provider && id ? `${provider.trim()}/${id.trim()}` : null;
}
