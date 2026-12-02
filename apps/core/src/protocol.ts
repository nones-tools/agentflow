import type {
  AppendRequest,
  EventOptions,
  ResumeOptions,
  RunRequest,
  SendOptions,
} from "./types";

export const RPC_ACTIONS = [
  "ping",
  "start",
  "runs",
  "status",
  "events",
  "append",
  "send",
  "seal",
  "cancel",
  "resume",
  "limits",
  "output",
] as const;

export type RpcAction = (typeof RPC_ACTIONS)[number];

export interface RpcRequest {
  id: string | number | null;
  action: string;
  args?: unknown;
}

export interface RpcErrorPayload {
  code: string;
  message: string;
  data?: unknown;
}

export type RpcResponse =
  | { id: string | number | null; ok: true; result: unknown }
  | { id: string | number | null; ok: false; error: RpcErrorPayload };

export interface RpcActionArgs {
  ping: Record<string, never>;
  start: RunRequest;
  runs: Record<string, never>;
  status: { id: string };
  events: { id: string; after?: number; agentId?: string };
  append: { id: string; waves: AppendRequest["waves"] };
  send: { id: string; agentId: string } & SendOptions;
  seal: { id: string };
  cancel: { id: string };
  resume: { id: string; agentId: string } & ResumeOptions;
  limits: Record<string, never>;
  output: { id: string; artifactId: string };
}

export type RpcActionHandlers = {
  [Action in RpcAction]: (
    args: RpcActionArgs[Action],
  ) => unknown | Promise<unknown>;
};

/** Narrow runtime check used by both the server and client. */
export function isRpcAction(value: string): value is RpcAction {
  return (RPC_ACTIONS as readonly string[]).includes(value);
}

export function eventOptionsFromArgs(args: {
  after?: unknown;
  agentId?: unknown;
}): EventOptions {
  const options: EventOptions = {};
  if (typeof args.after === "number") options.after = args.after;
  if (typeof args.agentId === "string") options.agentId = args.agentId;
  return options;
}
