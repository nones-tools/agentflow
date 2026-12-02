import type { RateLimitInfo } from "./types";

/** Base class for adapter failures that are safe to inspect programmatically. */
export class OpenCodeError extends Error {
  readonly code: string;

  constructor(
    message: string,
    code = "opencode_error",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class OpenCodeConfigError extends OpenCodeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, "opencode_config", options);
  }
}

export class OpenCodeHttpError extends OpenCodeError {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    status: number,
    body: unknown,
    retryAfterMs?: number,
    options?: ErrorOptions,
    code = "opencode_http",
  ) {
    super(message, code, options);
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * An explicit 429 rejection. The server rejected the submission before
 * accepting it, therefore resubmission is safe under the caller's retry
 * policy.
 */
export class OpenCodeRateLimitError extends OpenCodeHttpError {
  readonly rateLimit: RateLimitInfo;

  constructor(
    message: string,
    status: number,
    body: unknown,
    rateLimit: RateLimitInfo,
    options?: ErrorOptions,
  ) {
    super(
      message,
      status,
      body,
      rateLimit.retryAfterMs,
      options,
      "opencode_rate_limited",
    );
    this.rateLimit = rateLimit;
  }
}

/**
 * The request may or may not have been admitted. Callers must not retry
 * automatically; the safest mapping is an interrupted turn.
 */
export class OpenCodeAmbiguousAdmissionError extends OpenCodeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, "opencode_ambiguous_admission", options);
  }
}

export class OpenCodeTransportError extends OpenCodeError {
  constructor(
    message: string,
    options?: ErrorOptions,
    code = "opencode_transport",
  ) {
    super(message, code, options);
  }
}

export class OpenCodeTimeoutError extends OpenCodeTransportError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options, "opencode_timeout");
  }
}
