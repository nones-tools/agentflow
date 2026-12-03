import type { WebUiModule, WebUiModuleContext } from "../types";
import {
  DEEPSEEK_HARNESS_PLUGIN_NAME,
  DEEPSEEK_HARNESS_TOOL_NAME,
  DEEPSEEK_HARNESS_TOOL_OPERATIONS,
  apply,
  createDeepSeekHarnessCordisPlugin,
  deepSeekHarnessCordisPlugin,
  inject,
  name,
  redactError,
} from "./deepseek-harness-plugin";

export {
  DEEPSEEK_HARNESS_PLUGIN_NAME,
  DEEPSEEK_HARNESS_TOOL_NAME,
  DEEPSEEK_HARNESS_TOOL_OPERATIONS,
  apply,
  createDeepSeekHarnessCordisPlugin,
  deepSeekHarnessCordisPlugin,
  inject,
  name,
};
export type {
  DeepSeekHarnessCordisPlugin,
  DeepSeekHarnessPluginConfig,
  DeepSeekHarnessToolDefinition,
  DeepSeekHarnessToolHost,
  DeepSeekHarnessToolOperation,
  DeepSeekHarnessToolRunContext,
} from "./deepseek-harness-plugin";
import type { CommandOptions, CommandResult, CommandRunner } from "./command";

export const DEEPSEEK_HARNESS_MODULE_ID = "deepseek-harness";
export const DEEPSEEK_HARNESS_SECTION_ID = "deepseek-harness";
export const DEEPSEEK_HARNESS_CLI = "dsh";
export const DEEPSEEK_HARNESS_ENTRY =
  "@nones/agentflow-ui/deepseek-harness/plugin";

export interface DeepSeekHarnessModuleOptions {
  /** Executable name or absolute path; defaults to the documented `dsh` CLI. */
  command?: string;
  /** Injectable host runner for tests or pinned installations. */
  runner?: CommandRunner;
  timeoutMs?: number;
}

export interface DeepSeekHarnessHostState {
  available: boolean;
  version?: string;
  reason?: string;
}

const BOUNDARIES = [
  "Reads only the fixed loopback AgentFlow UI API; it cannot start or mutate runs.",
  "Never reads provider credentials, DSH home files, or AgentFlow configuration.",
  "Mount through a project-local Cordis patch overlay; the integration does not install into or edit a user profile.",
  "When the installed harness CLI or the UI endpoint is unavailable, the module reports an explicit unavailable state.",
] as const;

const COMMAND_TIMEOUT_MS = 5_000;

/**
 * The Web UI module is a Bun-side wrapper. The Cordis plugin itself lives in
 * `deepseek-harness-plugin.js` so native Node can load it from `node_modules`
 * without TypeScript type stripping.
 */
const defaultRunner: CommandRunner = async (
  command,
  args,
  options = {},
): Promise<CommandResult> => {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? COMMAND_TIMEOUT_MS,
  );
  try {
    const process = Bun.spawn({
      cmd: [command, ...args],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: controller.signal,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    return { ok: code === 0, code, stdout, stderr };
  } catch (error) {
    return {
      ok: false,
      code: null,
      stdout: "",
      stderr: error instanceof Error ? error.message : "command failed",
    };
  } finally {
    clearTimeout(timer);
  }
};

/** Read the installed harness version without loading a profile or touching home state. */
export async function probeDeepSeekHarness(
  options: DeepSeekHarnessModuleOptions = {},
): Promise<DeepSeekHarnessHostState> {
  const runner = options.runner ?? defaultRunner;
  const command = options.command ?? DEEPSEEK_HARNESS_CLI;
  const result = await runner(command, ["--version"], {
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  });
  if (!result.ok) {
    return {
      available: false,
      reason: redactError(
        result.stderr.trim() || "DeepSeek Harness CLI version check failed",
      ),
    };
  }
  const version = result.stdout.trim().split(/\s+/)[0];
  if (version === undefined || version === "") {
    return {
      available: false,
      reason: "DeepSeek Harness CLI reported no version",
    };
  }
  return { available: true, version };
}

/** Build a fresh DeepSeek Harness integration module. */
export function createDeepSeekHarnessModule(
  options: DeepSeekHarnessModuleOptions = {},
): WebUiModule {
  return {
    id: DEEPSEEK_HARNESS_MODULE_ID,
    title: "DeepSeek Harness tool",
    section: {
      id: DEEPSEEK_HARNESS_SECTION_ID,
      title: "DeepSeek Harness",
      kind: "module",
      module: DEEPSEEK_HARNESS_MODULE_ID,
    },
    async load(context: WebUiModuleContext) {
      const host = await probeDeepSeekHarness(options);
      if (!host.available) {
        return {
          state: "unavailable",
          reason: host.reason ?? "DeepSeek Harness is unavailable",
        };
      }
      return {
        state: "available",
        integration: "deepseek-harness",
        readOnly: true,
        url: context.url,
        host: {
          command: options.command ?? DEEPSEEK_HARNESS_CLI,
          ...(host.version === undefined ? {} : { version: host.version }),
        },
        entry: {
          kind: "cordis-plugin",
          module: DEEPSEEK_HARNESS_ENTRY,
          export: "default",
          factory: "createDeepSeekHarnessCordisPlugin",
          tool: DEEPSEEK_HARNESS_TOOL_NAME,
          operations: DEEPSEEK_HARNESS_TOOL_OPERATIONS,
        },
        activation: {
          kind: "dsh-patch-overlay",
          command: "dsh --profile <profile> --patch <overlay-file>",
          overlay: cordisOverlay(context.url),
        },
        boundaries: BOUNDARIES,
      };
    },
  };
}

/** Optional integration; import it from trusted AgentFlow UI configuration. */
export const deepSeekHarnessModule = createDeepSeekHarnessModule();

function cordisOverlay(url: string): string {
  return [
    "- insert:",
    "    - id: agentflow-ui",
    `      name: '${DEEPSEEK_HARNESS_ENTRY}'`,
    "      config:",
    `        url: ${JSON.stringify(url)}`,
  ].join("\n");
}

export type DeepSeekHarnessCommandOptions = CommandOptions;
