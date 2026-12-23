export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

const DEFAULT_RATE_LIMIT_MAX = 5;
const DEFAULT_RATE_LIMIT_WINDOW_SEC = 60;
const PRUNE_THRESHOLD_KEYS = 500;

/**
 * Parses rate-limit settings from environment variables.
 * Set RATE_LIMIT_MAX=0 to disable rate limiting.
 */
export function getRateLimitConfig(
  rawMax?: string,
  rawWindowSec?: string
): RateLimitConfig {
  const maxStr = rawMax ?? process.env.RATE_LIMIT_MAX;
  const windowStr = rawWindowSec ?? process.env.RATE_LIMIT_WINDOW_SEC;

  let maxRequests = DEFAULT_RATE_LIMIT_MAX;
  if (maxStr !== undefined && maxStr.trim() !== '') {
    const parsedMax = Number(maxStr);
    if (Number.isFinite(parsedMax) && parsedMax >= 0) {
      maxRequests = Math.floor(parsedMax);
    }
  }

  let windowSec = DEFAULT_RATE_LIMIT_WINDOW_SEC;
  if (windowStr !== undefined && windowStr.trim() !== '') {
    const parsedWindow = Number(windowStr);
    if (Number.isFinite(parsedWindow) && parsedWindow > 0) {
      windowSec = parsedWindow;
    }
  }

  return {
    maxRequests,
    windowMs: Math.floor(windowSec * 1000)
  };
}

/**
 * In-memory sliding-window rate limiter keyed by sender identity.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly customConfig?: Partial<RateLimitConfig>;

  constructor(config?: Partial<RateLimitConfig>) {
    this.customConfig = config;
  }

  private resolveConfig(): RateLimitConfig {
    const envConfig = getRateLimitConfig();
    return {
      maxRequests: this.customConfig?.maxRequests ?? envConfig.maxRequests,
      windowMs: this.customConfig?.windowMs ?? envConfig.windowMs
    };
  }

  /**
   * Checks whether `key` is within quota and records the attempt if allowed.
   */
  checkAndConsume(key: string, now: number = Date.now()): RateLimitResult {
    const { maxRequests, windowMs } = this.resolveConfig();

    if (maxRequests <= 0) {
      return {
        allowed: true,
        remaining: Number.POSITIVE_INFINITY,
        retryAfterSec: 0
      };
    }

    const windowStart = now - windowMs;
    const existing = this.buckets.get(key) || [];
    const active = existing.filter((ts) => ts > windowStart);

    if (active.length >= maxRequests) {
      this.buckets.set(key, active);
      const oldestTs = active[0];
      const retryAfterMs = Math.max(0, oldestTs + windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000))
      };
    }

    active.push(now);
    this.buckets.set(key, active);

    if (this.buckets.size > PRUNE_THRESHOLD_KEYS) {
      this.prune(now, windowMs);
    }

    return {
      allowed: true,
      remaining: maxRequests - active.length,
      retryAfterSec: 0
    };
  }

  /**
   * Removes expired entries to keep memory bounded during long-running sessions.
   */
  prune(now: number = Date.now(), windowMs?: number): void {
    const effectiveWindow = windowMs ?? this.resolveConfig().windowMs;
    const cutoff = now - effectiveWindow;
    for (const [key, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }
  }

  clear(): void {
    this.buckets.clear();
  }
}

export const defaultRateLimiter = new RateLimiter();
