import { db, now } from "../db";
import { httpError, newId } from "../lib/util";
import type { UserRow } from "../types";
import { billingSettings, type Rates } from "./billingSettings";

/**
 * Service plans' allowance, counted internally in points. A prepaid account's
 * balance (users.credits, in thousandths of a point) is what its plans have left,
 * and pays for two things, at the rates an administrator sets:
 *
 * - transcription, by the minute of recording;
 * - summaries, by the tokens the model read (the transcript and instructions)
 *   and wrote.
 *
 * Every change is a row in credit_ledger with the balance after it. Each plan
 * bought is a grant (credit_grants) with its own end: work uses the grant that
 * ends first, and what a grant has left when it ends lapses (expireGrants).
 * A plan pays only for work begun (queued) before it ended: what such work had
 * set aside stays until it is done, and nothing begun later is set aside from
 * it or charged to it (but for work that cost more than the other plans hold:
 * see useGrants).
 *
 * Before work is queued its cost is estimated and set aside (jobs.hold,
 * summaries.hold), so several recordings or summaries at once cannot spend the
 * same points; a person without enough is refused (402) before anything is
 * uploaded or sent to a model. The worker is told the most audio the balance
 * pays for and stops before recognising speech if the recording is longer.
 * Only finished work is charged, by what it really used: a recording's length,
 * a summary's tokens. Failed or canceled work costs nothing.
 *
 * Accounts that are 'exempt' (invited ones, and every account from before
 * billing) are never checked or charged. A rate of 0 makes that kind of work free.
 */

/** Thousandths of a point per point. */
export const MILLI = 1000;

export class CreditsError extends Error {
  constructor(
    readonly available: number,
    readonly needed: number,
  ) {
    super("Not enough plan allowance.");
  }
}

export function rates(): Rates {
  return billingSettings().rates;
}

/** Thousandths of a point for `seconds` of recording (at least 1 when it is charged at all; none for none). */
export function transcriptionCost(seconds: number, r: Rates = rates()): number {
  if (r.perMinute <= 0 || !(seconds > 0)) return 0;
  return Math.max(1, Math.ceil((seconds / 60) * r.perMinute * MILLI - 1e-6));
}

/** Thousandths of a point for a summary's tokens (rates are per thousand tokens, so this is tokens × rate). */
export function summaryCost(inputTokens: number, outputTokens: number, r: Rates = rates()): number {
  return Math.max(0, Math.ceil(inputTokens * r.perKInput + outputTokens * r.perKOutput - 1e-6));
}

/**
 * Points set aside by this person's queued and running work (except `exceptMeeting`'s
 * transcription). `begunBy`: only work begun (queued) by that time.
 */
export function heldCredits(userId: string, exceptMeeting?: string, begunBy = Number.MAX_SAFE_INTEGER): number {
  const jobs =
    db
      .query<{ n: number | null }, { u: string; m: string; b: number }>(
        `SELECT SUM(j.hold) AS n FROM jobs j JOIN meetings m ON m.id = j.meeting_id
         WHERE m.owner_id = $u AND j.kind = 'transcribe' AND j.status IN ('queued', 'running') AND j.hold IS NOT NULL AND m.id != $m
           AND j.created_at <= $b`,
      )
      .get({ u: userId, m: exceptMeeting ?? "", b: begunBy })?.n ?? 0;
  const summaries =
    db
      .query<{ n: number | null }, { u: string; b: number }>(
        "SELECT SUM(hold) AS n FROM summaries WHERE created_by = $u AND status IN ('queued', 'running') AND hold IS NOT NULL AND created_at <= $b",
      )
      .get({ u: userId, b: begunBy })?.n ?? 0;
  const refinements =
    db
      .query<{ n: number | null }, { u: string; b: number }>(
        "SELECT SUM(hold) AS n FROM refinements WHERE created_by = $u AND status IN ('queued', 'running') AND hold IS NOT NULL AND created_at <= $b",
      )
      .get({ u: userId, b: begunBy })?.n ?? 0;
  const highlights =
    db
      .query<{ n: number | null }, { u: string; b: number }>(
        "SELECT SUM(hold) AS n FROM highlight_reels WHERE created_by = $u AND status IN ('queued', 'running') AND hold IS NOT NULL AND created_at <= $b",
      )
      .get({ u: userId, b: begunBy })?.n ?? 0;
  const studyGuides =
    db
      .query<{ n: number | null }, { u: string; b: number }>(
        "SELECT SUM(hold) AS n FROM study_guides WHERE created_by = $u AND status IN ('queued', 'running') AND hold IS NOT NULL AND created_at <= $b",
      )
      .get({ u: userId, b: begunBy })?.n ?? 0;
  const llmHolds =
    db
      .query<{ n: number | null }, { u: string; b: number }>(
        "SELECT SUM(hold) AS n FROM llm_holds WHERE user_id = $u AND created_at <= $b",
      )
      .get({ u: userId, b: begunBy })?.n ?? 0;
  return jobs + summaries + refinements + highlights + studyGuides + llmHolds;
}

/** Persist a transient credit hold in SQLite for synchronous/in-flight LLM calls (slide OCR, series sync/briefing). */
export function createLlmHold(userId: string, hold: number | null): string | null {
  if (hold == null || hold <= 0) return null;
  const id = newId(12);
  db.query("INSERT INTO llm_holds (id, user_id, hold, created_at) VALUES ($id, $u, $h, $t)").run({
    id,
    u: userId,
    h: hold,
    t: now(),
  });
  return id;
}

export function releaseLlmHold(id: string | null): void {
  if (!id) return;
  db.query("DELETE FROM llm_holds WHERE id = $id").run({ id });
}

export function clearStaleLlmHolds(): void {
  db.query("DELETE FROM llm_holds").run();
}

export function balanceOf(userId: string): number {
  return db.query<{ credits: number }, { id: string }>("SELECT credits FROM users WHERE id = $id").get({ id: userId })?.credits ?? 0;
}

/**
 * What a prepaid person can spend on new work: the balance less what queued work has set aside,
 * and less what plans that have ended are about to lose (the sweep comes every few minutes; an
 * ended plan is not there for new work in between). `exceptMeeting`: as if that meeting's
 * transcription were not there (it is being replaced).
 */
export function availableCredits(userId: string, exceptMeeting?: string): number {
  return Math.max(0, balanceOf(userId) - heldCredits(userId, exceptMeeting) - lapsing(userId, exceptMeeting));
}

interface EndedGrant {
  id: number;
  name: string | null;
  package_id: string | null;
  /** How much of what it has left lapses now. */
  lapse: number;
}

/**
 * A person's plans that have ended with something left, the one that ended first first, and how
 * much of each lapses now: all of it, less what work begun before the plan ended has set aside
 * (useGrants charges that work to it when it is done). Work begun after a plan ended keeps none
 * of it: otherwise one piece of work after another would keep an ended plan in use for as long
 * as there was always something under way.
 */
function endedGrants(userId: string, t: number, exceptMeeting?: string): EndedGrant[] {
  const ended = db
    .query<{ id: number; remaining: number; name: string | null; package_id: string | null; expires_at: number }, { u: string; t: number }>(
      `SELECT id, remaining, name, package_id, expires_at FROM credit_grants
        WHERE user_id = $u AND remaining > 0 AND expires_at IS NOT NULL AND expires_at <= $t ORDER BY expires_at, id`,
    )
    .all({ u: userId, t });
  // What work has set aside is kept once: by the plan that ended first.
  let kept = 0;
  return ended.map((g) => {
    const keep = Math.min(g.remaining, Math.max(0, heldCredits(userId, exceptMeeting, g.expires_at) - kept));
    kept += keep;
    return { id: g.id, name: g.name, package_id: g.package_id, lapse: g.remaining - keep };
  });
}

/** How much of a person's balance is what ended plans are about to lose. */
function lapsing(userId: string, exceptMeeting?: string): number {
  return endedGrants(userId, now(), exceptMeeting).reduce((n, g) => n + g.lapse, 0);
}

export function insufficient(e: CreditsError, what: "transcription" | "summary" | "refine"): never {
  const amount = (n: number) => (n / MILLI).toFixed(1);
  httpError(
    402,
    what === "transcription"
      ? `Not enough plan allowance: this recording needs about ${amount(e.needed)}, ${amount(e.available)} left.`
      : what === "refine"
        ? `Not enough plan allowance: correcting this transcript needs about ${amount(e.needed)}, ${amount(e.available)} left.`
        : `Not enough plan allowance: this summary needs about ${amount(e.needed)}, ${amount(e.available)} left.`,
    "insufficient_credits",
    { availableCredits: e.available, neededCredits: e.needed, what },
  );
}

/**
 * What to set aside for transcribing a recording of about `declaredSec` (null:
 * the browser could not tell), or null when nothing is (an exempt account, or
 * free transcription). Throws CreditsError when the balance cannot pay for it.
 */
export function transcriptionHold(user: UserRow, declaredSec: number | null, exceptMeeting?: string): number | null {
  if (user.billing !== "prepaid") return null;
  const r = rates();
  if (r.perMinute <= 0) return null;
  const available = availableCredits(user.id, exceptMeeting);
  const known = declaredSec != null && declaredSec > 0;
  const needed = known ? transcriptionCost(declaredSec, r) : transcriptionCost(1, r);
  if (available < needed) throw new CreditsError(available, needed);
  // Unknown length: everything is set aside (the worker learns the real length; the rest comes back when it is done).
  return known ? needed : available;
}

/** The same, as a 402 answer with the numbers the page shows. */
export function requireTranscriptionCredits(user: UserRow, declaredSec: number | null, exceptMeeting?: string): number | null {
  try {
    return transcriptionHold(user, declaredSec, exceptMeeting);
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "transcription");
    throw e;
  }
}

/**
 * What a summary is likely to cost: the transcript and instructions as the
 * model reads them (with room for a long transcript read in parts), and a long
 * answer. The real tokens are charged when it is done.
 */
export function summaryEstimate(estimatedInputTokens: number, r: Rates = rates()): number {
  const input = Math.ceil(estimatedInputTokens * 1.25) + 1500;
  return summaryCost(input, 4000, r);
}

/** What to set aside for a summary, or null when nothing is; throws CreditsError when it cannot be paid for. */
export function summaryHold(user: UserRow, estimatedInputTokens: number): number | null {
  if (user.billing !== "prepaid") return null;
  const r = rates();
  if (r.perKInput <= 0 && r.perKOutput <= 0) return null;
  const needed = summaryEstimate(estimatedInputTokens, r);
  const available = availableCredits(user.id);
  if (available < needed) throw new CreditsError(available, needed);
  return needed;
}

/** The same for work whose tokens are estimated as they are (an AI correction): read and written. */
export function tokensHold(user: UserRow, inputTokens: number, outputTokens: number): number | null {
  if (user.billing !== "prepaid") return null;
  const r = rates();
  if (r.perKInput <= 0 && r.perKOutput <= 0) return null;
  const needed = summaryCost(Math.ceil(inputTokens * 1.25), outputTokens, r);
  const available = availableCredits(user.id);
  if (available < needed) throw new CreditsError(available, needed);
  return needed;
}

export function requireSummaryCredits(user: UserRow, estimatedInputTokens: number): number | null {
  try {
    return summaryHold(user, estimatedInputTokens);
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "summary");
    throw e;
  }
}

export interface LedgerEntry {
  id: number;
  user_id: string;
  delta: number;
  balance: number;
  kind: "purchase" | "transcription" | "summary" | "adjust" | "expire";
  meeting_id: string | null;
  title: string | null;
  quantity: string | null;
  order_id: string | null;
  note: string | null;
  created_by: string | null;
  created_at: number;
  /** 1 when the entry's meeting has since been deleted (ledger() works it out). */
  meeting_gone?: number;
}

/**
 * Change a balance (thousandths of a point) and record why. Must run inside the
 * caller's transaction when it goes with other changes (a paid order, finished
 * work). A balance can go below zero only when work used more than was set
 * aside (an old worker ignoring its limit, a summary longer than estimated).
 */
export function addCredits(
  userId: string,
  delta: number,
  entry: {
    kind: LedgerEntry["kind"];
    meetingId?: string | null;
    title?: string | null;
    quantity?: Record<string, number> | null;
    orderId?: string | null;
    note?: string | null;
    createdBy?: string | null;
    /** An addition: when it lapses (null: never), and the plan it is. */
    grant?: { expiresAt: number | null; packageId?: string | null; name?: string | null };
    /** A charge: when the work was begun (queued). Plans that had ended by then pay only what the others cannot (see useGrants). */
    begunAt?: number;
  },
): number {
  const d = Math.round(delta);
  const t = now();
  if (d > 0) {
    // A debt (work that used more than was set aside) is paid off first.
    const before = balanceOf(userId);
    db.query(
      `INSERT INTO credit_grants (user_id, amount, remaining, order_id, package_id, name, expires_at, created_at)
       VALUES ($u, $a, $r, $o, $p, $n, $e, $t)`,
    ).run({
      u: userId,
      a: d,
      r: Math.max(0, d - Math.max(0, -before)),
      o: entry.orderId ?? null,
      p: entry.grant?.packageId ?? null,
      n: entry.grant?.name ?? null,
      e: entry.grant?.expiresAt ?? null,
      t,
    });
  } else if (d < 0) {
    useGrants(userId, -d, entry.begunAt);
  }
  const row = db
    .query<{ credits: number }, { id: string; d: number; t: number }>("UPDATE users SET credits = credits + $d, updated_at = $t WHERE id = $id RETURNING credits")
    .get({ id: userId, d, t });
  if (!row) throw new Error("No such user.");
  db.query(
    `INSERT INTO credit_ledger (user_id, delta, balance, kind, meeting_id, title, quantity, order_id, note, created_by, created_at)
     VALUES ($u, $d, $b, $k, $m, $title, $q, $o, $note, $by, $t)`,
  ).run({
    u: userId,
    d,
    b: row.credits,
    k: entry.kind,
    m: entry.meetingId ?? null,
    title: entry.title ?? null,
    q: entry.quantity ? JSON.stringify(entry.quantity) : null,
    o: entry.orderId ?? null,
    note: entry.note ?? null,
    by: entry.createdBy ?? null,
    t,
  });
  return row.credits;
}

/**
 * Take `amount` from a person's grants, the one that ends first first (those that never end
 * last). Work is paid by the plans that had not ended when it was begun (`begunAt`): a plan that
 * had is turned to only for what the others cannot cover (work that cost more than was set aside).
 */
function useGrants(userId: string, amount: number, begunAt = 0) {
  let left = amount;
  const grants = db
    .query<{ id: number; remaining: number }, { u: string; b: number }>(
      `SELECT id, remaining FROM credit_grants WHERE user_id = $u AND remaining > 0
        ORDER BY (expires_at IS NOT NULL AND expires_at < $b), expires_at IS NULL, expires_at, id`,
    )
    .all({ u: userId, b: begunAt });
  const take = db.query("UPDATE credit_grants SET remaining = remaining - $n WHERE id = $id");
  for (const g of grants) {
    if (left <= 0) break;
    const n = Math.min(left, g.remaining);
    take.run({ id: g.id, n });
    left -= n;
  }
  // Anything beyond what the grants hold is a debt: the balance goes below zero.
}

export interface GrantRow {
  id: number;
  amount: number;
  remaining: number;
  order_id: string | null;
  package_id: string | null;
  name: string | null;
  expires_at: number | null;
  created_at: number;
  item_name?: string | null;
}

/** How long an unpaid pending checkout order reserves a paid-user slot against concurrent buyers. */
export const PENDING_SLOT_HOLD_MS = 15 * 60_000;

/** Prepaid, non-disabled accounts that currently have an active (unexpired, remaining > 0) plan. */
export function activePaidUserCount(at = now()): number {
  return db
    .query<{ n: number }, { t: number }>(
      `SELECT COUNT(DISTINCT u.id) AS n
         FROM users u
         JOIN credit_grants g ON g.user_id = u.id
        WHERE u.billing = 'prepaid'
          AND u.disabled = 0
          AND g.remaining > 0
          AND (g.expires_at IS NULL OR g.expires_at > $t)`,
    )
    .get({ t: at })!.n;
}

/** True when this user already holds an active plan (so they already occupy a paid-user slot and may renew freely). */
export function userHasActivePlan(userId: string, at = now()): boolean {
  return !!db
    .query<{ id: number }, { u: string; t: number }>(
      `SELECT id FROM credit_grants
        WHERE user_id = $u AND remaining > 0 AND (expires_at IS NULL OR expires_at > $t)
        LIMIT 1`,
    )
    .get({ u: userId, t: at });
}

/**
 * Active paid users plus distinct other prepaid users who started a checkout
 * within the last 15 minutes, excluding `userId` (so retrying one's own
 * abandoned checkout never blocks oneself, while concurrent buyers cannot oversell).
 */
export function occupiedPaidSlotsExcluding(userId: string, at = now()): number {
  return db
    .query<{ n: number }, { u: string; t: number; since: number }>(
      `SELECT COUNT(DISTINCT id) AS n FROM (
         SELECT u.id AS id
           FROM users u
           JOIN credit_grants g ON g.user_id = u.id
          WHERE u.id != $u AND u.billing = 'prepaid' AND u.disabled = 0
            AND g.remaining > 0 AND (g.expires_at IS NULL OR g.expires_at > $t)
         UNION
         SELECT u.id AS id
           FROM users u
           JOIN payment_orders o ON o.user_id = u.id
          WHERE u.id != $u AND u.billing = 'prepaid' AND u.disabled = 0
            AND o.status = 'pending' AND o.created_at > $since
       )`,
    )
    .get({ u: userId, t: at, since: at - PENDING_SLOT_HOLD_MS })!.n;
}

export function paidUsersCapacity(at = now()): { maxPaidUsers: number | null; activePaidUsers: number; full: boolean } {
  const max = billingSettings().maxPaidUsers;
  const active = activePaidUserCount(at);
  return { maxPaidUsers: max, activePaidUsers: active, full: max != null && active >= max };
}

/** A person's plans with something left, the one ending first first. */
export function activeGrants(userId: string): GrantRow[] {
  return db
    .query<GrantRow, { u: string }>(
      `SELECT g.id, g.amount, g.remaining, g.order_id, g.package_id, g.name, g.expires_at, g.created_at, o.item_name
         FROM credit_grants g LEFT JOIN payment_orders o ON o.id = g.order_id
        WHERE g.user_id = $u AND g.remaining > 0 ORDER BY g.expires_at IS NULL, g.expires_at, g.id`,
    )
    .all({ u: userId });
}

export function publicGrant(g: GrantRow) {
  return {
    id: g.id,
    amount: g.amount,
    remaining: g.remaining,
    packageId: g.package_id,
    name: g.name,
    // What was bought ("會議紀錄服務方案（30 天）"); null for allowance given by an administrator or from before plans.
    itemName: g.item_name ?? null,
    orderId: g.order_id,
    expiresAt: g.expires_at,
    createdAt: g.created_at,
  };
}

/** Taiwan is UTC+8 all year. */
const TZ = 8 * 3_600_000;
const DAY = 86_400_000;

/** When a plan of `days` bought at `t` ends: the last moment of that many days later, Taiwan time. */
export function planEnd(t: number, days: number): number {
  return Math.floor((t + TZ) / DAY + days + 1) * DAY - TZ - 1;
}

/**
 * Let what a person's ended plans have left lapse (see endedGrants), each with an entry in the
 * ledger. What work begun before a plan ended has set aside stays until that work is done; the
 * next time takes the rest, with a second entry for the same plan. Call it in a transaction.
 * Returns how many entries were written.
 */
export function lapseEnded(userId: string, t = now()): number {
  let n = 0;
  for (const g of endedGrants(userId, t)) {
    if (g.lapse <= 0) continue;
    db.query("UPDATE credit_grants SET remaining = remaining - $d WHERE id = $id").run({ id: g.id, d: g.lapse });
    const row = db
      .query<{ credits: number }, { id: string; d: number; t: number }>("UPDATE users SET credits = credits - $d, updated_at = $t WHERE id = $id RETURNING credits")
      .get({ id: userId, d: g.lapse, t });
    if (!row) throw new Error("No such user.");
    db.query(
      `INSERT INTO credit_ledger (user_id, delta, balance, kind, note, created_at) VALUES ($u, $d, $b, 'expire', $note, $t)`,
    ).run({ u: userId, d: -g.lapse, b: row.credits, note: g.name ?? g.package_id ?? null, t });
    n++;
  }
  return n;
}

/** The sweep: lapseEnded for everyone with a plan that has ended. Returns how many ledger entries were written. */
export function expireGrants(t = now()): number {
  const people = db
    .query<{ user_id: string }, { t: number }>(
      "SELECT DISTINCT user_id FROM credit_grants WHERE remaining > 0 AND expires_at IS NOT NULL AND expires_at <= $t",
    )
    .all({ t });
  let n = 0;
  for (const { user_id } of people) n += db.transaction(() => lapseEnded(user_id, t))();
  return n;
}

export function ledger(userId: string, limit = 50): LedgerEntry[] {
  return db
    .query<LedgerEntry, { u: string; n: number }>(
      `SELECT l.*, (l.meeting_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.id = l.meeting_id)) AS meeting_gone
         FROM credit_ledger l WHERE l.user_id = $u ORDER BY l.id DESC LIMIT $n`,
    )
    .all({ u: userId, n: limit });
}

export function publicLedgerEntry(e: LedgerEntry) {
  return {
    id: e.id,
    delta: e.delta,
    balance: e.balance,
    kind: e.kind,
    // A deleted meeting has no page to link to; its title stays, as what was paid for.
    meetingId: e.meeting_gone ? null : e.meeting_id,
    meetingDeleted: !!e.meeting_gone,
    title: e.title,
    quantity: e.quantity ? (JSON.parse(e.quantity) as Record<string, number>) : null,
    orderId: e.order_id,
    note: e.note,
    createdAt: e.created_at,
  };
}

/** Whether the owner of a meeting pays (a prepaid account). */
function prepaid(userId: string): boolean {
  return db.query<{ billing: string }, { id: string }>("SELECT billing FROM users WHERE id = $id").get({ id: userId })?.billing === "prepaid";
}

/**
 * The most audio (seconds) the worker may transcribe for this job: what the
 * owner can spend, counting this job's own hold. Null: no limit.
 */
export function jobCreditLimit(ownerId: string, meetingId: string, hold: number | null): number | null {
  if (hold == null || !prepaid(ownerId)) return null;
  const r = rates();
  if (r.perMinute <= 0) return null;
  // Unlike new work, the job keeps its claim on a plan that ended after it was queued: what it
  // set aside of that plan does not lapse (availableCredits, for a replacement, would not count it).
  const spendable = Math.max(0, balanceOf(ownerId) - heldCredits(ownerId, meetingId) - lapsing(ownerId));
  return Math.floor((spendable / (r.perMinute * MILLI)) * 60);
}

/** A finished transcription, charged by its real length (in the completing transaction). `begunAt`: when it was queued. */
export function chargeTranscription(ownerId: string, meeting: { id: string; title: string }, durationSec: number, begunAt: number): number | null {
  if (!prepaid(ownerId)) return null;
  const cost = transcriptionCost(durationSec);
  if (cost <= 0) return null;
  addCredits(ownerId, -cost, { kind: "transcription", meetingId: meeting.id, title: meeting.title, quantity: { sec: Math.round(durationSec) }, begunAt });
  return cost;
}

/** A finished summary, charged by the tokens the model reported (in the completing transaction). */
export function chargeSummary(userId: string, meeting: { id: string | null; title: string }, inputTokens: number, outputTokens: number, begunAt: number): number | null {
  if (!prepaid(userId)) return null;
  const cost = summaryCost(inputTokens, outputTokens);
  if (cost <= 0) return null;
  addCredits(userId, -cost, { kind: "summary", meetingId: meeting.id, title: meeting.title, quantity: { input: inputTokens, output: outputTokens }, begunAt });
  return cost;
}

/** A prepaid person pays for correcting a transcript at the summary rates (it is the same kind of work: tokens read and written). */
export function chargeRefinement(userId: string, meeting: { id: string; title: string }, inputTokens: number, outputTokens: number, begunAt: number): number | null {
  if (!prepaid(userId)) return null;
  const cost = summaryCost(inputTokens, outputTokens);
  if (cost <= 0) return null;
  // Kept with the summaries in the ledger (the same rates); "refine" in the quantity tells them apart.
  addCredits(userId, -cost, { kind: "summary", meetingId: meeting.id, title: `${meeting.title} · 逐字稿修正`, quantity: { input: inputTokens, output: outputTokens, refine: 1 }, begunAt });
  return cost;
}
