import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { db, now } from "../src/db";
import { migrations } from "../src/db/migrations";
import { activeGrants, addCredits, availableCredits, balanceOf, chargeSummary, expireGrants, jobCreditLimit, lapseEnded, planEnd } from "../src/services/credits";
import { claimJob } from "../src/services/meetings";
import { memberClient } from "./helpers";

const DAY = 86_400_000;

async function prepaidUser(name: string): Promise<string> {
  const c = await memberClient(name);
  const id = ((await (await c.get("/api/me")).json()) as any).user.id as string;
  db.query("UPDATE users SET billing = 'prepaid' WHERE id = $id").run({ id });
  return id;
}

const buy = (user: string, amount: number, expiresAt: number | null, name = "plan") =>
  db.transaction(() => addCredits(user, amount, { kind: "purchase", grant: { expiresAt, name } }))();
const use = (user: string, amount: number) => db.transaction(() => addCredits(user, -amount, { kind: "transcription" }))();
const ledgerKinds = (user: string) =>
  db.query<{ kind: string; delta: number }, { u: string }>("SELECT kind, delta FROM credit_ledger WHERE user_id = $u ORDER BY id").all({ u: user });

/** A summary under way that set `hold` aside, begun at `at`. */
const work = (id: string, meetingId: string, user: string, at: number, hold: number) =>
  db
    .query(
      `INSERT INTO summaries (id, meeting_id, created_by, prompt, output_language, status, created_at, hold)
       VALUES ($id, $m, $u, 'p', 'zh-TW', 'running', $t, $h)`,
    )
    .run({ id, m: meetingId, u: user, t: at, h: hold });
const meetingOf = (id: string, user: string) =>
  db
    .query(
      `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at)
       VALUES ($id, $u, 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', $t, $t)`,
    )
    .run({ id, u: user, t: now() });

/** A transcription or an AI correction under way, in the same way. */
const job = (id: string, meetingId: string, at: number, hold: number) =>
  db.query("INSERT INTO jobs (id, meeting_id, status, created_at, hold) VALUES ($id, $m, 'queued', $t, $h)").run({ id, m: meetingId, t: at, h: hold });
const correction = (id: string, meetingId: string, user: string, at: number, hold: number) =>
  db
    .query("INSERT INTO refinements (id, meeting_id, created_by, status, hold, created_at) VALUES ($id, $m, $u, 'running', $h, $t)")
    .run({ id, m: meetingId, u: user, t: at, h: hold });
/** The sweep, for one person (other tests' people have ended plans of their own). */
const sweep = (user: string, t: number) => db.transaction(() => lapseEnded(user, t))();
const left = (user: string) => Object.fromEntries(activeGrants(user).map((g) => [g.name, g.remaining]));
/**
 * A finished summary's charge of `cost`, as the summarizer makes it. At the default rates the
 * tests run with: 0.5 for a thousand tokens written (and 1 for a minute of recording).
 */
const charge = (user: string, meetingId: string, cost: number, begunAt: number) =>
  db.transaction(() => chargeSummary(user, { id: meetingId, title: "M" }, 0, cost / 0.5, begunAt))();

describe("plans", () => {
  test("a plan runs to the end of its last day, Taiwan time", () => {
    // Paid 1 Dec 2026 10:00 in Taiwan (02:00 UTC): 30 days end on 31 Dec at 23:59:59.999 in Taiwan.
    const paid = Date.UTC(2026, 11, 1, 2);
    expect(planEnd(paid, 30)).toBe(Date.UTC(2026, 11, 31, 16) - 1);
    // Paid just before midnight in Taiwan still counts that day as the first.
    expect(planEnd(Date.UTC(2026, 11, 1, 15, 59), 1)).toBe(Date.UTC(2026, 11, 2, 16) - 1);
  });

  test("work uses the plan that ends first; the balance is what all plans have left", async () => {
    const u = await prepaidUser("plans-order");
    const t = now();
    buy(u, 10_000, t + 60 * DAY, "long");
    buy(u, 5_000, t + 10 * DAY, "short");
    buy(u, 3_000, null, "gift");
    use(u, 7_000);
    const left = Object.fromEntries(activeGrants(u).map((g) => [g.name, g.remaining]));
    // The short plan first, then the long one; the one that never ends is kept for last.
    expect(left).toEqual({ long: 8_000, gift: 3_000 });
    expect(balanceOf(u)).toBe(11_000);
    expect(activeGrants(u).map((g) => g.name)).toEqual(["long", "gift"]);
  });

  test("a debt is paid off by the next plan", async () => {
    const u = await prepaidUser("plans-debt");
    buy(u, 1_000, now() + 30 * DAY);
    // Work that used more than was set aside: the balance goes below zero.
    use(u, 1_500);
    expect(balanceOf(u)).toBe(-500);
    expect(activeGrants(u)).toHaveLength(0);
    buy(u, 2_000, now() + 30 * DAY);
    expect(balanceOf(u)).toBe(1_500);
    expect(activeGrants(u)[0]).toMatchObject({ amount: 2_000, remaining: 1_500 });
  });

  test("what an ended plan has left lapses, except what work begun before its end set aside", async () => {
    const u = await prepaidUser("plans-expire");
    const t = now();
    buy(u, 4_000, t - 1, "ended");
    buy(u, 6_000, t + 30 * DAY, "current");
    use(u, 1_000);
    expect(activeGrants(u).find((g) => g.name === "ended")!.remaining).toBe(3_000);

    // Work begun before the plan ended keeps what it set aside of it until it is done; the rest lapses.
    const meetingId = "plans-expire-m";
    meetingOf(meetingId, u);
    work("plans-hold", meetingId, u, t - 10, 2_000);
    expect(expireGrants(t)).toBe(1);
    expect(balanceOf(u)).toBe(8_000);
    expect(availableCredits(u)).toBe(6_000);
    expect(activeGrants(u).find((g) => g.name === "ended")!.remaining).toBe(2_000);
    expect(ledgerKinds(u).at(-1)).toEqual({ kind: "expire", delta: -1_000 });
    // Nothing more while it runs.
    expect(expireGrants(t)).toBe(0);

    // Done: the next sweep takes what it did not use, with another entry in the ledger.
    db.query("UPDATE summaries SET status = 'done' WHERE id = 'plans-hold'").run();
    expect(expireGrants(t)).toBe(1);
    expect(balanceOf(u)).toBe(6_000);
    expect(availableCredits(u)).toBe(6_000);
    expect(activeGrants(u).map((g) => g.name)).toEqual(["current"]);
    expect(ledgerKinds(u).at(-1)).toEqual({ kind: "expire", delta: -2_000 });
    // Once only.
    expect(expireGrants(t)).toBe(0);
    // The current plan lapses in its turn.
    expireGrants(t + 31 * DAY);
    expect(balanceOf(u)).toBe(0);
  });

  test("nothing begun after a plan ended is set aside from it, even before the sweep", async () => {
    const u = await prepaidUser("plans-ended-new-work");
    const t = now();
    buy(u, 3_000, t - 3 * DAY, "ended");
    buy(u, 1_000, t + 30 * DAY, "current");
    // Not swept yet: the balance still counts the ended plan, but only the current one can be spent.
    expect(balanceOf(u)).toBe(4_000);
    expect(availableCredits(u)).toBe(1_000);

    // Work begun now (after the plan ended) keeps none of the ended plan, however much is under way.
    meetingOf("plans-new-work-m", u);
    work("plans-new-work", "plans-new-work-m", u, t, 1_000);
    expect(availableCredits(u)).toBe(0);
    expect(sweep(u, t)).toBe(1);
    expect(balanceOf(u)).toBe(1_000);
    expect(activeGrants(u).map((g) => g.name)).toEqual(["current"]);
  });

  test("of two ended plans, each keeps only what was set aside before its own end", async () => {
    const u = await prepaidUser("plans-two-ended");
    const t = now();
    buy(u, 1_000, t - 100, "first");
    buy(u, 2_000, t - 10, "second");
    // Begun after the first ended and before the second did.
    meetingOf("plans-two-m", u);
    work("plans-two", "plans-two-m", u, t - 50, 500);
    expect(availableCredits(u)).toBe(0);
    expect(sweep(u, t)).toBe(2);
    expect(Object.fromEntries(activeGrants(u).map((g) => [g.name, g.remaining]))).toEqual({ second: 500 });
    expect(balanceOf(u)).toBe(500);
    expect(ledgerKinds(u).slice(-2)).toEqual([
      { kind: "expire", delta: -1_000 },
      { kind: "expire", delta: -1_500 },
    ]);
  });

  test("work begun after a plan ended is charged to the plans that had not", async () => {
    const u = await prepaidUser("plans-charge-after");
    const t = now();
    buy(u, 3_000, t - 3 * DAY, "ended");
    buy(u, 1_000, t + 30 * DAY, "current");
    meetingOf("plans-charge-m", u);
    // Not swept yet. Begun and finished now: the current plan pays, though the ended one ends first.
    expect(charge(u, "plans-charge-m", 1_000, t)).toBe(1_000);
    expect(left(u)).toEqual({ ended: 3_000 });
    expect(availableCredits(u)).toBe(0);
    expect(sweep(u, t)).toBe(1);
    expect(balanceOf(u)).toBe(0);
  });

  test("what an ended plan kept for earlier work is not spent by later work", async () => {
    const u = await prepaidUser("plans-kept");
    const t = now();
    buy(u, 3_000, t - 100, "ended");
    buy(u, 1_000, t + 30 * DAY, "current");
    meetingOf("plans-kept-m", u);
    work("plans-kept-early", "plans-kept-m", u, t - 200, 2_000);
    expect(sweep(u, t)).toBe(1);
    expect(left(u)).toEqual({ ended: 2_000, current: 1_000 });
    // Later work, begun after the end: the current plan pays.
    expect(charge(u, "plans-kept-m", 1_000, t)).toBe(1_000);
    expect(left(u)).toEqual({ ended: 2_000 });
    // The earlier work is done for less than it set aside: the ended plan pays, and the rest lapses.
    db.query("UPDATE summaries SET status = 'done' WHERE id = 'plans-kept-early'").run();
    expect(charge(u, "plans-kept-m", 100, t - 200)).toBe(100);
    expect(left(u)).toEqual({ ended: 1_900 });
    expect(sweep(u, t)).toBe(1);
    expect(balanceOf(u)).toBe(0);
  });

  test("a charge larger than the current plans takes the rest from an ended plan, before any debt", async () => {
    const u = await prepaidUser("plans-overflow");
    const t = now();
    buy(u, 3_000, t - 100, "ended");
    buy(u, 1_000, t + 30 * DAY, "current");
    meetingOf("plans-overflow-m", u);
    charge(u, "plans-overflow-m", 1_500, t);
    expect(left(u)).toEqual({ ended: 2_500 });
    expect(balanceOf(u)).toBe(2_500);
  });

  test("work begun before two plans ended is kept once, by the one that ended first", async () => {
    const u = await prepaidUser("plans-kept-once");
    const t = now();
    buy(u, 1_000, t - 100, "first");
    buy(u, 2_000, t - 10, "second");
    meetingOf("plans-once-m", u);
    work("plans-once", "plans-once-m", u, t - 500, 1_200);
    expect(sweep(u, t)).toBe(1);
    expect(left(u)).toEqual({ first: 1_000, second: 200 });
  });

  test("transcriptions and corrections keep an ended plan as summaries do; work begun at its last moment counts", async () => {
    const u = await prepaidUser("plans-kinds");
    const t = now();
    const end = t - 100;
    buy(u, 5_000, end, "ended");
    meetingOf("plans-kinds-m", u);
    meetingOf("plans-kinds-m2", u);
    job("plans-kinds-job", "plans-kinds-m", end, 300);
    correction("plans-kinds-fix", "plans-kinds-m", u, end - 1, 200);
    // Begun a moment after the end: keeps nothing.
    job("plans-kinds-late", "plans-kinds-m2", end + 1, 4_000);
    expect(sweep(u, t)).toBe(1);
    expect(left(u)).toEqual({ ended: 500 });
  });

  test("a waiting transcription may spend what it set aside of a plan that has since ended; a replacement may not", async () => {
    const u = await prepaidUser("plans-job-limit");
    const t = now();
    buy(u, 3_000, t - 100, "ended");
    buy(u, 1_000, t + 30 * DAY, "current");
    meetingOf("plans-limit-m", u);
    job("plans-limit-job", "plans-limit-m", t - 200, 500);
    // As it is claimed: the ended plan first loses what was not set aside, so a larger hold cannot keep more.
    sweep(u, t);
    expect(left(u)).toEqual({ ended: 500, current: 1_000 });
    // Its own 500 and the current plan, at 1 a minute: 90 seconds.
    expect(jobCreditLimit(u, "plans-limit-m", 500)).toBe(90);
    // Transcribing the meeting again would be new work: only the current plan.
    expect(availableCredits(u, "plans-limit-m")).toBe(1_000);
    // A job begun after the end has only the current plan (the first job has set the ended plan's 500 aside).
    meetingOf("plans-limit-m2", u);
    job("plans-limit-late", "plans-limit-m2", t, 100);
    expect(jobCreditLimit(u, "plans-limit-m2", 100)).toBe(60);
  });

  test("claiming a transcription first settles its owner's ended plans, so the larger hold keeps no more of them", async () => {
    const u = await prepaidUser("plans-claim");
    const t = now();
    buy(u, 3_000, t - 100, "ended");
    buy(u, 1_000, t + 30 * DAY, "current");
    meetingOf("plans-claim-m", u);
    // Queued before the plan ended, and before the other tests' jobs, so it is the one claimed.
    job("plans-claim-job", "plans-claim-m", t - 5_000, 500);
    expect(claimJob("plans-test-worker")?.jobId).toBe("plans-claim-job");
    // The ended plan keeps the 500 set aside by its end; the job may spend that and the current plan.
    expect(left(u)).toEqual({ ended: 500, current: 1_000 });
    expect(db.query<{ hold: number; max_sec: number }, []>("SELECT hold, max_sec FROM jobs WHERE id = 'plans-claim-job'").get()).toEqual({ hold: 1_500, max_sec: 90 });
  });

  test("balances from before plans become one grant that does not end", () => {
    const old = new Database(":memory:", { strict: true });
    const at = migrations.findIndex((sql) => sql.includes("CREATE TABLE credit_grants"));
    for (const sql of migrations.slice(0, at)) old.exec(sql);
    const t = Date.UTC(2026, 10, 1);
    old.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'u1', 'u1', 'x', 'member', $t, $t)").run({ t });
    old.query("UPDATE users SET credits = 42000 WHERE id = 'u1'").run();
    old.query("INSERT INTO credit_ledger (user_id, delta, balance, kind, created_at) VALUES ('u1', 42000, 42000, 'purchase', $t)").run({ t });
    old.exec(migrations[at]!);
    expect(old.query("SELECT user_id, amount, remaining, expires_at FROM credit_grants").all()).toEqual([
      { user_id: "u1", amount: 42000, remaining: 42000, expires_at: null },
    ]);
    // The ledger is kept, and now takes lapsed plans too.
    expect(old.query("SELECT COUNT(*) AS n FROM credit_ledger").get()).toEqual({ n: 1 });
    old.query("INSERT INTO credit_ledger (user_id, delta, balance, kind, created_at) VALUES ('u1', -1, 41999, 'expire', $t)").run({ t });
  });
});
