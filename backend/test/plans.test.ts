import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { db, now } from "../src/db";
import { migrations } from "../src/db/migrations";
import { activeGrants, addCredits, availableCredits, balanceOf, expireGrants, planEnd } from "../src/services/credits";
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

  test("what an ended plan has left lapses, after any work under way", async () => {
    const u = await prepaidUser("plans-expire");
    const t = now();
    buy(u, 4_000, t - 1, "ended");
    buy(u, 6_000, t + 30 * DAY, "current");
    use(u, 1_000);
    expect(activeGrants(u).find((g) => g.name === "ended")!.remaining).toBe(3_000);

    // Work under way (its cost set aside) keeps the ended plan until it is done.
    const meetingId = "plans-expire-m";
    db.query(
      `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at)
       VALUES ($id, $u, 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', $t, $t)`,
    ).run({ id: meetingId, u, t });
    db.query(
      `INSERT INTO summaries (id, meeting_id, created_by, prompt, output_language, status, created_at, hold)
       VALUES ('plans-hold', $m, $u, 'p', 'zh-TW', 'running', $t, 2000)`,
    ).run({ m: meetingId, u, t });
    expect(expireGrants(t)).toBe(0);
    expect(balanceOf(u)).toBe(9_000);

    // Done: the next sweep lets it lapse, with an entry in the ledger.
    db.query("UPDATE summaries SET status = 'done' WHERE id = 'plans-hold'").run();
    expect(expireGrants(t)).toBe(1);
    expect(balanceOf(u)).toBe(6_000);
    expect(availableCredits(u)).toBe(6_000);
    expect(activeGrants(u).map((g) => g.name)).toEqual(["current"]);
    expect(ledgerKinds(u).at(-1)).toEqual({ kind: "expire", delta: -3_000 });
    // Once only.
    expect(expireGrants(t)).toBe(0);
    // The current plan lapses in its turn.
    expireGrants(t + 31 * DAY);
    expect(balanceOf(u)).toBe(0);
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
