export type AgentFlowErrorCode =
  | "validation"
  | "not_found"
  | "conflict"
  | "sealed"
  | "adapter_mismatch"
  | "capability"
  | "quota"
  | "interrupted"
  | "artifact_missing"
  | "artifact_invalid"
  | "module"
  | "locked"
  | "ipc"
  | "closed"
  | "internal";

export class AgentFlowError extends Error {
  readonly code: AgentFlowErrorCode;
  readonly data?: unknown;

  constructor(code: AgentFlowErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = "AgentFlowError";
    this.code = code;
    this.data = data;
  }
}

export function asAgentFlowError(error: unknown): AgentFlowError {
  if (error instanceof AgentFlowError) return error;
  if (error instanceof Error) {
    return new AgentFlowError("internal", error.message);
  }
  return new AgentFlowError("internal", String(error));
}

export function assert(
  condition: unknown,
  code: AgentFlowErrorCode,
  message: string,
  data?: unknown,
): asserts condition {
  if (!condition) throw new AgentFlowError(code, message, data);
}
