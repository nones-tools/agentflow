import { describe, expect, test } from "bun:test";
import type { ProviderAdapter, Strategy } from "@nones/agentflow-core";
import {
  composeProviders,
  createAdapters,
  createStrategies,
  resolveCredentialReference,
} from "../src/compose";
import type { CliConfig } from "../src/config";
import { ProviderError } from "../src/errors";

function adapter(id: string): ProviderAdapter {
  return {
    id,
    open: async () => "session-1",
    turn: async () => ({ status: "succeeded", text: "ok" }),
    send: async () => ({ receipt: "receipt-1" }),
    cancel: async () => undefined,
    doctor: async () => ({ ok: true }),
  };
}

describe("provider composition", () => {
  test("resolves only explicit environment credential references", () => {
    const env = {
      AGENTFLOW_AUTH: "Basic dGVzdDp0ZXN0",
      BARE_TOKEN: "bare-value",
    };
    expect(resolveCredentialReference("env:AGENTFLOW_AUTH", env)).toBe(
      "Basic dGVzdDp0ZXN0",
    );
    expect(resolveCredentialReference("$AGENTFLOW_AUTH", env)).toBe(
      "Basic dGVzdDp0ZXN0",
    );
    expect(resolveCredentialReference("BARE_TOKEN", env)).toBe("bare-value");
    expect(resolveCredentialReference("env:MISSING", env)).toBeUndefined();
    expect(
      resolveCredentialReference("/tmp/credential-file", env),
    ).toBeUndefined();
    expect(resolveCredentialReference(42, env)).toBeUndefined();
  });

  test("uses only an explicitly registered provider instance", async () => {
    const opencode = adapter("opencode");
    const adapters = await createAdapters(["opencode"], {
      providers: [opencode],
    });
    expect([...adapters.keys()]).toEqual(["opencode"]);
    expect(adapters.get("opencode")).toBe(
      opencode as unknown as Record<string, unknown>,
    );
  });

  test("absent and unknown adapters fail with an actionable setup hint", async () => {
    for (const id of ["opencode", "opencode-alt"]) {
      try {
        await createAdapters([id]);
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ProviderError);
        const provider = error as ProviderError;
        expect(provider.message).toContain(
          `provider adapter "${id}" is not registered`,
        );
        expect(provider.hint).toContain("trusted TS/JS config");
        if (id === "opencode") {
          expect(provider.hint).toContain("@nones/agentflow-opencode");
          expect(provider.hint).toContain("createOpenCodeAdapter");
        }
      }
    }
  });

  test("composes profiles without loading a provider implicitly", async () => {
    const config: CliConfig = {
      defaultProfile: "local",
      profiles: { local: { adapter: "opencode" } },
    };
    await expect(
      composeProviders({ config, cwd: "/tmp", env: {} }),
    ).rejects.toThrow('provider adapter "opencode" is not registered');

    const opencode = adapter("opencode");
    const composition = await composeProviders({
      config,
      cwd: "/tmp",
      env: {},
      providers: [opencode],
    });
    expect(composition.adapters.get("opencode")).toBe(
      opencode as unknown as Record<string, unknown>,
    );
    expect(composition.profiles.local?.adapter).toBe("opencode");
  });

  test("exposes only explicitly registered strategies", async () => {
    expect(await createStrategies()).toEqual([]);
    expect(await createStrategies([])).toEqual([]);

    const workflow = {
      id: "workflow",
      compile: () => ({ waves: [] }),
    } satisfies Strategy;
    expect(await createStrategies([workflow])).toEqual([workflow]);
  });
});
