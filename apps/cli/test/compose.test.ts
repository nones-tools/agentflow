import { describe, expect, test } from "bun:test";
import { createAdapters, resolveCredentialReference } from "../src/compose";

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

  test("loads the OpenCode adapter and rejects an unknown adapter ID", async () => {
    const adapters = await createAdapters(["opencode"], {
      env: { AGENTFLOW_AUTH: "Basic dGVzdDp0ZXN0" },
    });
    expect([...adapters.keys()]).toEqual(["opencode"]);
    expect(adapters.get("opencode")?.id).toBe("opencode");
    expect(typeof adapters.get("opencode")?.turn).toBe("function");
    await expect(createAdapters(["opencode-alt"])).rejects.toThrow(
      "unsupported provider adapter",
    );
  });
});
