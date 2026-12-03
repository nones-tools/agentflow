/** Native-JavaScript Cordis plugin for the AgentFlow read-only UI. */

export interface DeepSeekHarnessPluginConfig {
  /** Loopback origin of the running AgentFlow read-only UI. */
  url?: string;
  /** Injectable fetch for tests or a pinned host. */
  fetch?: typeof fetch;
}

export interface DeepSeekHarnessToolRunContext {
  signal: AbortSignal;
}

export interface DeepSeekHarnessToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { type: "text"; text: string }[];
  };
  execute(args: unknown, exec: DeepSeekHarnessToolRunContext): Promise<unknown>;
}

export interface DeepSeekHarnessToolHost {
  tools: {
    register(tool: DeepSeekHarnessToolDefinition): unknown;
  };
  effect<T>(register: () => T): T;
}

export interface DeepSeekHarnessCordisPlugin {
  name: string;
  inject: readonly string[];
  apply(
    ctx: DeepSeekHarnessToolHost,
    config?: DeepSeekHarnessPluginConfig,
  ): void;
}

export declare const DEEPSEEK_HARNESS_PLUGIN_NAME: "agentflow-ui-readonly";
export declare const DEEPSEEK_HARNESS_TOOL_NAME: "agentflow_ui";

export declare const DEEPSEEK_HARNESS_TOOL_OPERATIONS: readonly [
  "bootstrap",
  "runs",
  "run",
  "activity",
  "history",
  "board",
  "board_issue",
  "tasks",
  "module",
];

export type DeepSeekHarnessToolOperation =
  (typeof DEEPSEEK_HARNESS_TOOL_OPERATIONS)[number];

export function createDeepSeekHarnessCordisPlugin(
  options?: DeepSeekHarnessPluginConfig,
): DeepSeekHarnessCordisPlugin;

export declare const name: "agentflow-ui-readonly";
export declare const inject: readonly string[];

export function apply(
  ctx: DeepSeekHarnessToolHost,
  config?: DeepSeekHarnessPluginConfig,
): void;

export declare const deepSeekHarnessCordisPlugin: DeepSeekHarnessCordisPlugin;

export default deepSeekHarnessCordisPlugin;

/** One-line, bounded, token-redacted error text. */
export function redactError(error: unknown): string;
