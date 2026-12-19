export interface AuthThrottleOptions {
  /** Maximum burst of authentication attempts allowed per key. */
  capacity: number;
  /** Time over which the bucket refills from zero to full capacity. */
  refillWindowMs: number;
  /** Consecutive failures are counted inside this rolling window. */
  failureWindowMs: number;
  /** Number of failures that triggers a temporary block. */
  failureThreshold: number;
  /** How long a key remains blocked after crossing failureThreshold. */
  blockMs: number;
  /** Bound memory use if an attacker produces many distinct keys. */
  maxEntries?: number;
}

export interface AuthThrottleDecision {
  allowed: boolean;
  retryAfterMs: number;
  reason: 'allowed' | 'rate_limited' | 'blocked';
}

interface ThrottleEntry {
  tokens: number;
  updatedAt: number;
  failures: number[];
  blockedUntil: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * Small in-memory token bucket + rolling failure blocker for auth endpoints.
 * It is deliberately dependency-free so it can be unit-tested without Express.
 */
export class AuthThrottle {
  private readonly options: Required<AuthThrottleOptions>;
  private readonly entries = new Map<string, ThrottleEntry>();

  constructor(options: AuthThrottleOptions) {
    if (options.capacity < 1) throw new Error('capacity must be >= 1');
    if (options.refillWindowMs <= 0) throw new Error('refillWindowMs must be > 0');
    if (options.failureWindowMs <= 0) throw new Error('failureWindowMs must be > 0');
    if (options.failureThreshold < 1) throw new Error('failureThreshold must be >= 1');
    if (options.blockMs <= 0) throw new Error('blockMs must be > 0');
    this.options = {
      ...options,
      maxEntries: Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES),
    };
  }

  private refill(entry: ThrottleEntry, nowMs: number): void {
    const elapsed = Math.max(0, nowMs - entry.updatedAt);
    const added = (elapsed / this.options.refillWindowMs) * this.options.capacity;
    entry.tokens = Math.min(this.options.capacity, entry.tokens + added);
    entry.updatedAt = nowMs;
    const failureCutoff = nowMs - this.options.failureWindowMs;
    entry.failures = entry.failures.filter((t) => t > failureCutoff);
  }

  private prune(nowMs: number): void {
    const retention = Math.max(
      this.options.refillWindowMs,
      this.options.failureWindowMs,
      this.options.blockMs
    ) * 2;
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.updatedAt > retention && entry.blockedUntil <= nowMs) {
        this.entries.delete(key);
      }
    }
    if (this.entries.size <= this.options.maxEntries) return;

    const oldest = Array.from(this.entries.entries())
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      .slice(0, this.entries.size - this.options.maxEntries);
    for (const [key] of oldest) this.entries.delete(key);
  }

  private getOrCreate(key: string, nowMs: number): ThrottleEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= this.options.maxEntries) {
        this.prune(nowMs);
        if (this.entries.size >= this.options.maxEntries) {
          const oldestKey = Array.from(this.entries.entries()).sort(
            (a, b) => a[1].updatedAt - b[1].updatedAt
          )[0]?.[0];
          if (oldestKey !== undefined) this.entries.delete(oldestKey);
        }
      }
      entry = {
        tokens: this.options.capacity,
        updatedAt: nowMs,
        failures: [],
        blockedUntil: 0,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  /** Consume one attempt token. Call before running password verification. */
  public checkAndConsume(key: string, nowMs = Date.now()): AuthThrottleDecision {
    this.prune(nowMs);
    const entry = this.getOrCreate(key, nowMs);
    this.refill(entry, nowMs);

    if (entry.blockedUntil > nowMs) {
      return {
        allowed: false,
        retryAfterMs: entry.blockedUntil - nowMs,
        reason: 'blocked',
      };
    }
    if (entry.tokens < 1) {
      const refillRate = this.options.capacity / this.options.refillWindowMs;
      return {
        allowed: false,
        retryAfterMs: Math.ceil((1 - entry.tokens) / refillRate),
        reason: 'rate_limited',
      };
    }

    entry.tokens -= 1;
    return { allowed: true, retryAfterMs: 0, reason: 'allowed' };
  }

  /** Record a failed credential check and block after repeated failures. */
  public recordFailure(key: string, nowMs = Date.now()): void {
    const entry = this.getOrCreate(key, nowMs);
    this.refill(entry, nowMs);
    entry.failures.push(nowMs);
    if (entry.failures.length >= this.options.failureThreshold) {
      entry.blockedUntil = nowMs + this.options.blockMs;
      entry.failures = [];
    }
  }

  /** Clear failure history after a successful credential check. */
  public recordSuccess(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.failures = [];
    entry.blockedUntil = 0;
  }

  /** Visible for tests and diagnostics. */
  public size(): number {
    return this.entries.size;
  }
}
