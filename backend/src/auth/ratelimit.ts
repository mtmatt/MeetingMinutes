/**
 * Small in-memory fixed-window limiter. Good enough for a single-process
 * deployment; state resets on restart, which is acceptable for brute-force
 * throttling.
 */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  private lastSweepAt = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys: number = 50_000,
    private readonly sweepCooldownMs: number = 10_000,
  ) {}

  /** Returns seconds until retry is allowed, or 0 if the key is under the limit. */
  check(key: string): number {
    const entry = this.hits.get(key);
    const t = Date.now();
    if (!entry || entry.resetAt <= t) return 0;
    return entry.count >= this.limit ? Math.ceil((entry.resetAt - t) / 1000) : 0;
  }

  hit(key: string): void {
    const t = Date.now();
    const entry = this.hits.get(key);
    this.hits.delete(key);
    if (!entry || entry.resetAt <= t) {
      this.hits.set(key, { count: 1, resetAt: t + this.windowMs });
    } else {
      entry.count++;
      this.hits.set(key, entry);
    }
    if (this.hits.size > this.maxKeys) {
      if (t - this.lastSweepAt >= this.sweepCooldownMs) {
        this.sweep(t);
        this.lastSweepAt = t;
      }
      while (this.hits.size > this.maxKeys) {
        const oldest = this.hits.keys().next().value;
        if (oldest === undefined) break;
        this.hits.delete(oldest);
      }
    }
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  private sweep(t = Date.now()) {
    for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
  }
}

/** Failed logins per client IP. */
export const loginIpLimiter = new RateLimiter(20, 15 * 60 * 1000);
/** Failed logins per username (protects a single account from distributed guessing). */
export const loginUserLimiter = new RateLimiter(8, 15 * 60 * 1000);
/** Invite / setup token attempts per IP. */
export const tokenLimiter = new RateLimiter(30, 15 * 60 * 1000);
/** Sign-ups per client IP. */
export const registerLimiter = new RateLimiter(10, 60 * 60 * 1000);
/** Messages to one address (verification, password reset), so the site cannot be used to flood someone's inbox. */
export const mailToLimiter = new RateLimiter(3, 60 * 60 * 1000);
/** Requests that send mail, per client IP. */
export const mailIpLimiter = new RateLimiter(20, 60 * 60 * 1000);
/** Wrong current-password attempts on /api/me/password and /api/me/email, per IP and per account. */
export const mePasswordIpLimiter = new RateLimiter(20, 15 * 60 * 1000);
export const mePasswordUserLimiter = new RateLimiter(8, 15 * 60 * 1000);
