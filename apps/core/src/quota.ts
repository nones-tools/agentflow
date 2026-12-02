import { sleep } from "./json";
import type {
  LimitsSnapshot,
  Profile,
  QuotaGroupSnapshot,
  QuotaOptions,
  RateLimitInfo,
} from "./types";
import type { QuotaAcquireResult, QuotaRateLimitResult, Store } from "./store";

export type QuotaAcquireOutcome =
  { ok: true } | { ok: false; reason: "cancelled" | "exhausted" | "missing" };

const DEFAULTS = {
  rampAfterSuccesses: 3,
  maxRateLimitRetries: 2,
  cooldownMinMs: 250,
  cooldownMaxMs: 30_000,
};

export function quotaGroupName(profile: Profile): string {
  return profile.quotaGroup ?? "default";
}

export class QuotaManager {
  private readonly store: Store;
  private readonly options: Required<QuotaOptions>;

  constructor(store: Store, options: QuotaOptions = {}) {
    this.store = store;
    this.options = {
      rampAfterSuccesses:
        options.rampAfterSuccesses ?? DEFAULTS.rampAfterSuccesses,
      maxRateLimitRetries:
        options.maxRateLimitRetries ?? DEFAULTS.maxRateLimitRetries,
      cooldownMinMs: options.cooldownMinMs ?? DEFAULTS.cooldownMinMs,
      cooldownMaxMs: options.cooldownMaxMs ?? DEFAULTS.cooldownMaxMs,
    };
  }

  get maxRateLimitRetries(): number {
    return this.options.maxRateLimitRetries;
  }

  ensure(profile: Profile): string {
    const name = quotaGroupName(profile);
    const initial = Math.max(
      1,
      profile.initialConcurrent ?? profile.maxConcurrent ?? 1,
    );
    const max = Math.max(initial, profile.maxConcurrent ?? initial);
    this.store.ensureQuota(
      name,
      initial,
      max,
      profile.startsPerSecond ?? 0,
      Date.now(),
    );
    return name;
  }

  /**
   * Waits until the shared group admits one more turn. The caller must release
   * the slot after the provider call settles.
   */
  async acquire(
    name: string,
    isStopped: () => boolean,
    signal?: AbortSignal,
  ): Promise<QuotaAcquireOutcome> {
    while (true) {
      if (isStopped()) return { ok: false, reason: "cancelled" };
      if (signal?.aborted) return { ok: false, reason: "cancelled" };

      const result: QuotaAcquireResult = this.store.tryAcquireQuota(
        name,
        Date.now(),
      );
      if (result.ok) return { ok: true };
      if (result.reason === "exhausted") {
        return { ok: false, reason: "exhausted" };
      }
      if (result.reason === "missing") {
        return { ok: false, reason: "missing" };
      }

      const waitMs = Math.max(10, Math.min(result.waitMs ?? 100, 1000));
      try {
        await sleep(waitMs, signal);
      } catch {
        return { ok: false, reason: "cancelled" };
      }
    }
  }

  release(name: string): void {
    this.store.releaseQuota(name);
  }

  recordSuccess(name: string): QuotaGroupSnapshot | undefined {
    return this.store.recordQuotaSuccess(
      name,
      this.options.rampAfterSuccesses,
      Date.now(),
    );
  }

  recordRateLimit(
    name: string,
    info: RateLimitInfo,
  ): QuotaRateLimitResult | undefined {
    return this.store.recordQuotaRateLimit(name, info, {
      now: Date.now(),
      cooldownMinMs: this.options.cooldownMinMs,
      cooldownMaxMs: this.options.cooldownMaxMs,
    });
  }

  limits(): LimitsSnapshot {
    return {
      groups: this.store.listQuotaRows().map((row) => ({
        name: row.name,
        initialCap: row.initial_cap,
        cap: row.cap,
        maxCap: row.max_cap,
        active: row.active,
        ...(row.cooldown_until === null
          ? {}
          : { cooldownUntil: row.cooldown_until }),
        ...(row.next_start_at === null
          ? {}
          : { nextStartAt: row.next_start_at }),
        successStreak: row.success_streak,
        rateLimitStreak: row.rate_limit_streak,
        exhausted: row.exhausted === 1,
      })),
      at: Date.now(),
    };
  }
}
