import { describe, expect, test } from "bun:test";
import {
  createDeepSeekHarnessCordisPlugin,
  createDeepSeekHarnessModule,
  deepSeekHarnessModule,
  probeDeepSeekHarness,
  type DeepSeekHarnessToolDefinition,
} from "../src/harnesses/deepseek-harness";
import * as pluginCore from "../src/harnesses/deepseek-harness-plugin";
import type { CommandResult, CommandRunner } from "../src/harnesses/command";

const context = {
  projectDir: "/work/project",
  url: "http://127.0.0.1:4321",
};

function runner(
  result: CommandResult,
  calls: { command: string; args: readonly string[] }[] = [],
): CommandRunner {
  return async (command, args) => {
    calls.push({ command, args });
    return result;
  };
}

function versionRunner(version = "0.2.1-rc.5"): CommandRunner {
  return runner({ ok: true, code: 0, stdout: `${version}\n`, stderr: "" });
}

function registerTool(options: { url?: string; fetch: typeof fetch }): {
  tool: DeepSeekHarnessToolDefinition;
  effects: number;
  registered: number;
} {
  const plugin = createDeepSeekHarnessCordisPlugin({
    url: options.url ?? context.url,
    fetch: options.fetch,
  });
  const tools: DeepSeekHarnessToolDefinition[] = [];
  let effects = 0;
  plugin.apply({
    tools: {
      register(tool) {
        tools.push(tool);
        return () => undefined;
      },
    },
    effect(register) {
      effects += 1;
      return register();
    },
  });
  expect(tools).toHaveLength(1);
  return {
    tool: tools[0] as DeepSeekHarnessToolDefinition,
    effects,
    registered: tools.length,
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("DeepSeek Harness module", () => {
  test("exposes the native-JavaScript Cordis entry", () => {
    expect(pluginCore.name).toBe("agentflow-ui-readonly");
    expect(pluginCore.inject).toEqual(["tools"]);
    expect(pluginCore.default).toBe(pluginCore.deepSeekHarnessCordisPlugin);
    expect(pluginCore.DEEPSEEK_HARNESS_TOOL_NAME).toBe("agentflow_ui");
  });

  test("declares the optional module descriptor", () => {
    expect(deepSeekHarnessModule.id).toBe("deepseek-harness");
    expect(deepSeekHarnessModule.title).toBe("DeepSeek Harness tool");
    expect(deepSeekHarnessModule.section).toMatchObject({
      id: "deepseek-harness",
      kind: "module",
      module: "deepseek-harness",
    });
  });

  test("probes only the fixed installed CLI version command", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const host = await probeDeepSeekHarness({
      runner: runner(
        { ok: true, code: 0, stdout: "0.2.1-rc.5\n", stderr: "" },
        calls,
      ),
    });
    expect(calls).toEqual([{ command: "dsh", args: ["--version"] }]);
    expect(host).toEqual({ available: true, version: "0.2.1-rc.5" });
  });

  test("loads the Cordis entry and project-local overlay", async () => {
    const value = (await createDeepSeekHarnessModule({
      runner: versionRunner(),
    }).load(context)) as Record<string, unknown>;
    expect(value.state).toBe("available");
    expect(value.integration).toBe("deepseek-harness");
    expect(value.readOnly).toBe(true);
    expect(value.entry).toMatchObject({
      kind: "cordis-plugin",
      module: "@nones/agentflow-ui/deepseek-harness/plugin",
      tool: "agentflow_ui",
    });
    expect(value.activation).toMatchObject({
      kind: "dsh-patch-overlay",
    });
    expect(
      String((value.activation as Record<string, unknown>).overlay),
    ).toContain(`url: ${JSON.stringify(context.url)}`);
  });

  test("returns unavailable when the harness CLI is missing", async () => {
    const value = (await createDeepSeekHarnessModule({
      runner: runner({
        ok: false,
        code: null,
        stdout: "",
        stderr: "ENOENT",
      }),
    }).load(context)) as Record<string, unknown>;
    expect(value.state).toBe("unavailable");
    expect(value.reason).toBe("ENOENT");
  });

  test("registers the read-only tool through a Cordis effect", () => {
    const fetchImpl = (async () =>
      jsonResponse({ ok: true, data: {} })) as typeof fetch;
    const { effects, registered, tool } = registerTool({ fetch: fetchImpl });
    expect(effects).toBe(1);
    expect(registered).toBe(1);
    expect(tool.name).toBe("agentflow_ui");
    expect(tool.parameters).toMatchObject({
      additionalProperties: false,
    });
  });

  test("keeps raw JSON Schema for direct ToolDefinition registration", () => {
    const fetchImpl = (async () =>
      jsonResponse({ ok: true, data: {} })) as typeof fetch;
    const { tool } = registerTool({ fetch: fetchImpl });
    expect(tool.parameters).toMatchObject({
      type: "object",
      properties: {
        operation: { type: "string" },
        runId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["operation"],
      additionalProperties: false,
    });
    expect(tool.output.schema).toEqual({
      type: "object",
      additionalProperties: true,
    });
  });

  test("maps operations to bounded read-only API paths", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string) => {
      calls.push(input);
      return jsonResponse({ ok: true, data: { runs: [] } });
    }) as typeof fetch;
    const { tool } = registerTool({ fetch: fetchImpl });
    const signal = new AbortController().signal;

    await tool.execute({ operation: "runs", limit: 5 }, { signal });
    await tool.execute(
      { operation: "board_issue", issueId: "af-231" },
      { signal },
    );
    await tool.execute(
      {
        operation: "history",
        runId: "run_demo",
        agentId: "worker",
        after: "7",
      },
      { signal },
    );
    await tool.execute(
      {
        operation: "activity",
        runId: "run_demo",
        errors: true,
        agent: "worker",
      },
      { signal },
    );

    expect(calls).toEqual([
      "http://127.0.0.1:4321/api/runs?limit=5",
      "http://127.0.0.1:4321/api/board/af-231",
      "http://127.0.0.1:4321/api/runs/run_demo/agents/worker/history?after=7",
      "http://127.0.0.1:4321/api/runs/run_demo/activity?agent=worker&errors=1",
    ]);
  });

  test("rejects unknown operations and missing identifiers before fetch", async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called += 1;
      return jsonResponse({ ok: true, data: {} });
    }) as typeof fetch;
    const { tool } = registerTool({ fetch: fetchImpl });
    const signal = new AbortController().signal;

    await expect(
      tool.execute({ operation: "shell" }, { signal }),
    ).rejects.toThrow("unknown operation");
    await expect(
      tool.execute({ operation: "run" }, { signal }),
    ).rejects.toThrow("runId");
    await expect(
      tool.execute({ operation: "runs", extra: "x" }, { signal }),
    ).rejects.toThrow("does not accept");
    await expect(
      tool.execute(
        {
          operation: "history",
          runId: "run_demo",
          agentId: "worker",
          after: "-1",
        },
        { signal },
      ),
    ).rejects.toThrow("non-negative integer");
    expect(called).toBe(0);
  });

  test("rejects a non-loopback plugin origin", () => {
    expect(() =>
      registerTool({
        url: "https://example.com",
        fetch: (async () =>
          jsonResponse({ ok: true, data: {} })) as typeof fetch,
      }),
    ).toThrow("loopback");
  });

  test("redacts error details from the read-only API envelope", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        ok: false,
        error: "secret=super-secret",
      })) as typeof fetch;
    const { tool } = registerTool({ fetch: fetchImpl });
    const error = await tool
      .execute(
        { operation: "bootstrap" },
        { signal: new AbortController().signal },
      )
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain("super-secret");
  });
});
