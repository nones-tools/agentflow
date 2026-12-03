/** Fixed-command execution used by local harness adapters. No shell is involved. */
export interface CommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  timeoutMs?: number;
}

/**
 * Run one executable with an argument array. Adapters pass only fixed verbs and
 * values derived from the trusted server context, never browser input.
 */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export const COMMAND_TIMEOUT_MS = 5_000;

export async function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
}

/** Quote one argument for display only. Execution always uses the array form. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(shellQuote).join(" ");
}

export function textBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
