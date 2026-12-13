import { RateLimiter } from "../auth/ratelimit";
import { db, now } from "../db";
import type { McpSettings } from "./mcpSettings";

interface HitEntry {
  at: number;
  weight: number;
}

/**
 * In-memory weighted sliding-window rate limiter.
 * Tracks weighted request costs within `windowMs` and computes exact Retry-After
 * seconds when a request would push the window over its budget.
 */
export class WeightedSlidingWindow {
  private hits = new Map<string, HitEntry[]>();
  private lastSweepAt = 0;

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys: number = 50_000,
    private readonly sweepCooldownMs: number = 10_000,
  ) {}

  private activeEntries(key: string, t: number): HitEntry[] {
    const raw = this.hits.get(key);
    if (!raw || raw.length === 0) return [];
    const cutoff = t - this.windowMs;
    let firstValid = 0;
    while (firstValid < raw.length && raw[firstValid]!.at <= cutoff) {
      firstValid++;
    }
    if (firstValid === raw.length) {
      this.hits.delete(key);
      return [];
    }
    if (firstValid > 0) {
      const sliced = raw.slice(firstValid);
      this.hits.set(key, sliced);
      return sliced;
    }
    return raw;
  }

  used(key: string, t = now()): number {
    let total = 0;
    for (const e of this.activeEntries(key, t)) total += e.weight;
    return total;
  }

  check(
    key: string,
    weight: number,
    limit: number,
    t = now(),
  ): { allowed: boolean; remaining: number; retryAfterSec: number; resetAtSec: number } {
    const entries = this.activeEntries(key, t);
    let total = 0;
    for (const e of entries) total += e.weight;

    if (total + weight <= limit) {
      const oldestAt = entries.length > 0 ? entries[0]!.at : t;
      return {
        allowed: true,
        remaining: Math.max(0, limit - total),
        retryAfterSec: 0,
        resetAtSec: Math.ceil((oldestAt + this.windowMs) / 1000),
      };
    }

    let needToDrop = total + weight - limit;
    let unlockAt = t + this.windowMs;
    for (const e of entries) {
      needToDrop -= e.weight;
      if (needToDrop <= 0) {
        unlockAt = e.at + this.windowMs;
        break;
      }
    }
    const retryAfterSec = Math.max(1, Math.ceil((unlockAt - t) / 1000));
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec,
      resetAtSec: Math.ceil(unlockAt / 1000),
    };
  }

  hit(key: string, weight: number, t = now()): void {
    const entries = this.activeEntries(key, t);
    const last = entries[entries.length - 1];
    if (last && t - last.at < 200) {
      last.weight += weight;
    } else {
      entries.push({ at: t, weight });
    }
    this.hits.delete(key);
    this.hits.set(key, entries);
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

  keyCount(): number {
    return this.hits.size;
  }

  clear(): void {
    this.hits.clear();
    this.lastSweepAt = 0;
  }

  private sweep(t: number): void {
    for (const key of this.hits.keys()) {
      this.activeEntries(key, t);
    }
  }
}

export const ipWindow = new WeightedSlidingWindow(60_000);
export const globalWindow = new WeightedSlidingWindow(60_000);
export const userMinuteWindow = new WeightedSlidingWindow(60_000);
export const userHourWindow = new WeightedSlidingWindow(3600_000);

/** Failed bearer token authentication attempts per client IP. */
export const mcpAuthFailIpLimiter = new RateLimiter(20, 15 * 60_000);
/** Todoist task-export tool invocations per user per hour via MCP. */
export const mcpTodoistWriteLimiter = new RateLimiter(10, 60 * 60_000);

let inFlightGlobal = 0;
const inFlightByUser = new Map<string, number>();

export type ConcurrencyAcquireResult =
  | { ok: true; release: () => void }
  | { ok: false; reason: "global_concurrency" | "user_concurrency"; retryAfterSec: number };

export function acquireConcurrency(
  userId: string,
  maxPerUser: number,
  maxGlobal: number,
): ConcurrencyAcquireResult {
  if (inFlightGlobal >= maxGlobal) {
    return { ok: false, reason: "global_concurrency", retryAfterSec: 2 };
  }
  const curUser = inFlightByUser.get(userId) ?? 0;
  if (curUser >= maxPerUser) {
    return { ok: false, reason: "user_concurrency", retryAfterSec: 2 };
  }
  inFlightGlobal++;
  inFlightByUser.set(userId, curUser + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      inFlightGlobal = Math.max(0, inFlightGlobal - 1);
      const nowUser = (inFlightByUser.get(userId) ?? 1) - 1;
      if (nowUser <= 0) inFlightByUser.delete(userId);
      else inFlightByUser.set(userId, nowUser);
    },
  };
}

const TAIWAN_OFFSET_MS = 8 * 3600_000;

export function mcpDayKey(t = now()): string {
  return new Date(t + TAIWAN_OFFSET_MS).toISOString().slice(0, 10);
}

function secondsUntilNextDay(t = now()): number {
  const msIntoDay = (t + TAIWAN_OFFSET_MS) % 86_400_000;
  return Math.max(1, Math.ceil((86_400_000 - msIntoDay) / 1000));
}

export interface McpUsageToday {
  day: string;
  requests: number;
  costUnits: number;
  bytesOut: number;
  rateLimited: number;
}

export function getUserMcpUsageToday(userId: string, t = now()): McpUsageToday {
  const day = mcpDayKey(t);
  const row = db
    .query<{ requests: number; cost_units: number; bytes_out: number; rate_limited: number }, { u: string; d: string }>(
      "SELECT requests, cost_units, bytes_out, rate_limited FROM mcp_usage_daily WHERE user_id = $u AND day = $d",
    )
    .get({ u: userId, d: day });
  return {
    day,
    requests: row?.requests ?? 0,
    costUnits: row?.cost_units ?? 0,
    bytesOut: row?.bytes_out ?? 0,
    rateLimited: row?.rate_limited ?? 0,
  };
}

export function checkDailyQuota(
  userId: string,
  settings: McpSettings,
  t = now(),
): {
  allowed: boolean;
  reason?: "daily_requests" | "daily_bandwidth";
  retryAfterSec: number;
  usage: McpUsageToday;
} {
  const usage = getUserMcpUsageToday(userId, t);
  const retryAfterSec = secondsUntilNextDay(t);
  if (usage.requests >= settings.requestsPerDay) {
    return { allowed: false, reason: "daily_requests", retryAfterSec, usage };
  }
  const maxBytes = Math.round(settings.maxBytesPerDayMb * 1024 * 1024);
  if (usage.bytesOut >= maxBytes) {
    return { allowed: false, reason: "daily_bandwidth", retryAfterSec, usage };
  }
  return { allowed: true, retryAfterSec, usage };
}

export function recordMcpUsage(
  userId: string,
  delta: { requests: number; costUnits: number; bytesOut: number; rateLimited: number },
  t = now(),
): void {
  const day = mcpDayKey(t);
  db.query(
    `INSERT INTO mcp_usage_daily (user_id, day, requests, cost_units, bytes_out, rate_limited, last_at)
     VALUES ($u, $d, $req, $cost, $bytes, $rl, $t)
     ON CONFLICT(user_id, day) DO UPDATE SET
       requests = requests + excluded.requests,
       cost_units = cost_units + excluded.cost_units,
       bytes_out = bytes_out + excluded.bytes_out,
       rate_limited = rate_limited + excluded.rate_limited,
       last_at = excluded.last_at`,
  ).run({
    u: userId,
    d: day,
    req: delta.requests,
    cost: delta.costUnits,
    bytes: delta.bytesOut,
    rl: delta.rateLimited,
    t,
  });
}

export function getAdminMcpStats24h(t = now()) {
  const today = mcpDayKey(t);
  const yesterday = mcpDayKey(t - 86_400_000);
  const totals = db
    .query<{ requests: number | null; rate_limited: number | null; bytes_out: number | null }, { d1: string; d2: string }>(
      `SELECT SUM(requests) AS requests, SUM(rate_limited) AS rate_limited, SUM(bytes_out) AS bytes_out
       FROM mcp_usage_daily WHERE day IN ($d1, $d2)`,
    )
    .get({ d1: today, d2: yesterday });
  const activeTokens =
    db
      .query<{ n: number }, { t: number }>(
        "SELECT COUNT(*) AS n FROM mcp_tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $t)",
      )
      .get({ t })?.n ?? 0;
  const topUsers = db
    .query<
      {
        user_id: string;
        username: string;
        display_name: string;
        requests: number;
        bytes_out: number;
        rate_limited: number;
      },
      { d: string }
    >(
      `SELECT m.user_id, u.username, u.display_name, m.requests, m.bytes_out, m.rate_limited
       FROM mcp_usage_daily m JOIN users u ON u.id = m.user_id
       WHERE m.day = $d
       ORDER BY m.requests DESC, m.bytes_out DESC
       LIMIT 10`,
    )
    .all({ d: today })
    .map((r) => ({
      userId: r.user_id,
      username: r.username,
      displayName: r.display_name,
      requests: r.requests,
      bytesOut: r.bytes_out,
      rateLimited: r.rate_limited,
    }));

  return {
    day: today,
    requests: totals?.requests ?? 0,
    rateLimited: totals?.rate_limited ?? 0,
    bytesOut: totals?.bytes_out ?? 0,
    activeTokens,
    topUsers,
  };
}

export function pruneMcpUsage(t = now()): void {
  const cutoff = mcpDayKey(t - 30 * 86_400_000);
  db.query("DELETE FROM mcp_usage_daily WHERE day < $cutoff").run({ cutoff });
}

/** Reset in-memory MCP windows & concurrency counters (tests only). */
export function resetMcpLimitersForTest(): void {
  ipWindow.clear();
  globalWindow.clear();
  userMinuteWindow.clear();
  userHourWindow.clear();
  inFlightGlobal = 0;
  inFlightByUser.clear();
}
