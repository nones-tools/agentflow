export type CliErrorCode =
  "USAGE" | "CONFIG" | "NOT_FOUND" | "TIMEOUT" | "PROVIDER" | "RUNTIME";

export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: number;
  readonly hint?: string;

  constructor(
    message: string,
    options: { code?: CliErrorCode; exitCode?: number; hint?: string } = {},
  ) {
    super(message);
    this.name = "CliError";
    this.code = options.code ?? "RUNTIME";
    this.exitCode = options.exitCode ?? exitCodeForCode(this.code);
    this.hint = options.hint;
  }
}

export class UsageError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { code: "USAGE", exitCode: 2, hint });
    this.name = "UsageError";
  }
}

export class ConfigError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { code: "CONFIG", exitCode: 2, hint });
    this.name = "ConfigError";
  }
}

export class NotFoundError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { code: "NOT_FOUND", exitCode: 3, hint });
    this.name = "NotFoundError";
  }
}

export class TimeoutError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { code: "TIMEOUT", exitCode: 4, hint });
    this.name = "TimeoutError";
  }
}

export class ProviderError extends CliError {
  constructor(message: string, hint?: string) {
    super(message, { code: "PROVIDER", exitCode: 5, hint });
    this.name = "ProviderError";
  }
}

export function exitCodeForCode(code: string | undefined): number {
  switch (code) {
    case "USAGE":
    case "CONFIG":
    case "validation":
    case "adapter_mismatch":
    case "capability":
    case "ERR_INVALID_ARG_TYPE":
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
      return 2;
    case "NOT_FOUND":
    case "not_found":
    case "artifact_missing":
    case "ENOENT":
    case "UNKNOWN_RUN":
    case "UNKNOWN_AGENT":
    case "UNKNOWN_ARTIFACT":
    case "UNKNOWN_WAVE":
    case "UNKNOWN_TASK":
      return 3;
    case "TIMEOUT":
    case "ETIMEDOUT":
    case "ABORT_ERR":
    case "ABORTED":
      return 4;
    case "PROVIDER":
    case "RATE_LIMITED":
    case "ADAPTER_UNAVAILABLE":
      return 5;
    default:
      return 1;
  }
}

export function exitCodeFor(error: unknown): number {
  if (error instanceof CliError) return error.exitCode;
  if (error && typeof error === "object") {
    const candidate = error as {
      exitCode?: unknown;
      code?: unknown;
      name?: unknown;
    };
    if (
      typeof candidate.exitCode === "number" &&
      Number.isInteger(candidate.exitCode)
    ) {
      return candidate.exitCode;
    }
    if (typeof candidate.code === "string") {
      return exitCodeForCode(candidate.code);
    }
    if (candidate.name === "AbortError" || candidate.name === "TimeoutError") {
      return 4;
    }
  }
  return 1;
}

export function formatError(error: unknown, debug = false): string {
  if (error instanceof Error) {
    const lines = [`agentflow: ${error.message || error.name}`];
    if (error instanceof CliError && error.hint) {
      lines.push(`hint: ${error.hint}`);
    }
    if (debug && error.stack) {
      lines.push(error.stack);
    }
    return `${lines.join("\n")}\n`;
  }
  if (debug && error !== undefined) {
    return `agentflow: ${String(error)}\n`;
  }
  return `agentflow: ${String(error)}\n`;
}

export function asCliError(error: unknown, prefix: string): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof Error) {
    return new CliError(`${prefix}: ${error.message || error.name}`);
  }
  return new CliError(`${prefix}: ${String(error)}`);
}
