import type { RateLimitInfo } from "./types";

/** Base class for adapter failures that are safe to inspect programmatically. */
export class CodexError extends Error {
  readonly code: string;

  constructor(message: string, code = "codex_error", options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Configuration or usage problem detected before any process is spawned. */
export class CodexConfigError extends CodexError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, "codex_config", options);
  }
}

/** The native process exited non-zero or the app-server rejected a request. */
export class CodexProcessError extends CodexError {
  readonly exitCode?: number;

  constructor(message: string, exitCode?: number, options?: ErrorOptions) {
    super(message, "codex_process", options);
    this.exitCode = exitCode;
  }
}

/** Bounded operation exceeded its deadline. */
export class CodexTimeoutError extends CodexError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, "codex_timeout", options);
  }
}

/** Signalled rate limiting observed in a native turn. Safe retry stays false. */
export class CodexRateLimitError extends CodexError {
  readonly rateLimit: RateLimitInfo;

  constructor(
    message: string,
    rateLimit: RateLimitInfo,
    options?: ErrorOptions,
  ) {
    super(message, "codex_rate_limited", options);
    this.rateLimit = rateLimit;
  }
}

/**
 * An effect may or may not have happened. This adapter never retries after an
 * ambiguous effect; callers must reconcile through the recorded receipt.
 */
export class CodexAmbiguousEffectError extends CodexError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, "codex_ambiguous_effect", options);
  }
}
