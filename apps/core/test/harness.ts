import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentSpec,
  CancelRequest,
  Profile,
  ProviderAdapter,
  SendRequest,
  SessionConfiguration,
  TurnRequest,
  TurnResult,
} from "../src/types";

export function tempStateDir(prefix = "agentflow-core-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

export function delay(ms: number): Promise<void> {
  return Bun.sleep(ms);
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 10;
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (predicate(last)) return last;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  const detail =
    lastError !== undefined
      ? `last error: ${String(lastError)}`
      : `last value: ${JSON.stringify(last)}`;
  throw new Error(
    `timed out waiting for ${options.label ?? "condition"} (${detail})`,
  );
}

export function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "default",
    adapter: "fake",
    settings: {},
    ...overrides,
  };
}

export class FakeAdapter implements ProviderAdapter {
  readonly id: string;
  readonly opens: AgentSpec[] = [];
  readonly openConfigurations: Array<SessionConfiguration | undefined> = [];
  readonly turns: TurnRequest[] = [];
  readonly sends: SendRequest[] = [];
  readonly cancels: CancelRequest[] = [];
  readonly reconciles: TurnRequest[] = [];
  turnHandler: (request: TurnRequest) => Promise<TurnResult> | TurnResult =
    () => ({ status: "succeeded", text: "ok" });
  sendHandler: (request: SendRequest) =>
    | Promise<{ receipt?: string }>
    | {
        receipt?: string;
      } = (request) => ({ receipt: `receipt-${request.messageId}` });
  reconcileHandler: (
    request: TurnRequest,
  ) => Promise<TurnResult | undefined> | TurnResult | undefined = () =>
    undefined;
  openHandler: (
    agent: AgentSpec,
    profile: Profile,
  ) => Promise<string> | string = (_agent, _profile) =>
    `session-${this.opens.length + 1}`;
  private active = 0;
  maxActive = 0;
  private sessionCounter = 0;

  constructor(id = "fake") {
    this.id = id;
  }

  async open(
    agent: AgentSpec,
    profileValue: Profile,
    session?: SessionConfiguration,
  ): Promise<string> {
    this.opens.push(agent);
    this.openConfigurations.push(session);
    const value = await this.openHandler(agent, profileValue);
    if (value !== undefined) return value;
    this.sessionCounter += 1;
    return `session-${this.sessionCounter}`;
  }

  async turn(request: TurnRequest): Promise<TurnResult> {
    this.turns.push(request);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      return await this.turnHandler(request);
    } finally {
      this.active -= 1;
    }
  }

  async reconcile(request: TurnRequest): Promise<TurnResult | undefined> {
    this.reconciles.push(request);
    return this.reconcileHandler(request);
  }

  async send(request: SendRequest): Promise<{ receipt?: string }> {
    this.sends.push(request);
    return this.sendHandler(request);
  }

  async cancel(request: CancelRequest): Promise<void> {
    this.cancels.push(request);
  }

  async doctor(): Promise<unknown> {
    return { ok: true };
  }
}
