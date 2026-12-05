import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { db, now } from "../src/db";
import { migrations } from "../src/db/migrations";
import { usageReport } from "../src/services/usage";
import { adminClient, memberClient } from "./helpers";

const DAY = 86_400_000;
let n = 0;

/** A recording with one finished transcription `daysAgo`, and its summaries. */
function seed(owner: string, opts: { daysAgo: number; sec: number; lang?: string; charged?: number; summaries?: { template: string | null; input: number | null; output: number; charged?: number; by?: string }[] }) {
  const id = `usage-m${++n}`;
  const t = now() - opts.daysAgo * DAY;
  db.query(
    `INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, duration_sec, language, created_at, updated_at, occurred_at)
     VALUES ($id, $o, $title, 'ready', 'a.wav', 'audio/wav', 1000, 'wav', $sec, $lang, $t, $t, $t)`,
  ).run({ id, o: owner, title: `Meeting ${n}`, sec: opts.sec, lang: opts.lang ?? "Chinese", t });
  db.query(`INSERT INTO jobs (id, meeting_id, status, created_at, finished_at, kind, charged) VALUES ($id, $m, 'done', $t, $t, 'transcribe', $c)`).run({
    id: `${id}-j`,
    m: id,
    t,
    c: opts.charged ?? null,
  });
  (opts.summaries ?? []).forEach((s, i) =>
    db
      .query(
        `INSERT INTO summaries (id, meeting_id, created_by, template_name, prompt, output_language, status, created_at, finished_at, usage, charged, model)
         VALUES ($id, $m, $by, $tpl, 'p', 'zh-TW', 'done', $t, $t, $usage, $c, 'haiku')`,
      )
      .run({
        id: `${id}-s${i}`,
        m: id,
        by: s.by ?? owner,
        tpl: s.template,
        t,
        usage: s.input == null ? null : JSON.stringify({ input_tokens: s.input, output_tokens: s.output }),
        c: s.charged ?? null,
      }),
  );
  return id;
}

async function userId(c: Awaited<ReturnType<typeof memberClient>>) {
  return ((await (await c.get("/api/me")).json()) as any).user.id as string;
}

describe("usage dashboard", () => {
  test("totals, days and kinds of one person's work in the period", async () => {
    const c = await memberClient("usage-amy");
    const amy = await userId(c);
    seed(amy, { daysAgo: 1, sec: 600, charged: 10_000, summaries: [{ template: "Standard", input: 20_000, output: 3_000, charged: 3_500 }] });
    seed(amy, { daysAgo: 3, sec: 5400, lang: "English", summaries: [{ template: null, input: null, output: 0 }] });
    // Outside the last 30 days.
    seed(amy, { daysAgo: 45, sec: 3600 });

    const r = (await (await c.get("/api/usage?range=30d")).json()) as any;
    expect(r.by).toBe("day");
    expect(r.series).toHaveLength(30);
    expect(r.totals).toMatchObject({
      sec: 6000,
      transcriptions: 2,
      meetings: 2,
      summaries: 2,
      inputTokens: 20_000,
      outputTokens: 3_000,
      unknownTokens: 1,
      // Charged 10 points; the 90-minute one was not charged and counts at today's 1 point a minute.
      pointsTranscription: 100_000,
      pointsSummary: 3_500,
      // The uncharged transcription and the uncharged summary.
      estimatedItems: 2,
    });
    expect(r.showPoints).toBe(true);
    expect(r.prepaid).toBe(false);
    expect(r.rates.perMinute).toBe(1);
    expect(r.series.reduce((a: number, b: any) => a + b.sec, 0)).toBe(6000);
    expect(r.languages.map((g: any) => g.key)).toEqual(["English", "Chinese"]);
    expect(r.lengths.find((g: any) => g.key === "lt15").count).toBe(1);
    expect(r.lengths.find((g: any) => g.key === "lt120").count).toBe(1);
    expect(r.templates.map((g: any) => [g.key, g.count])).toEqual(expect.arrayContaining([["Standard", 1], ["", 1]]));
    expect(r.top[0].points).toBe(90_000);
    expect(r.top[1].points).toBe(13_500);
    expect(r.byUser).toBeNull();

    const all = (await (await c.get("/api/usage?range=all")).json()) as any;
    expect(all.by).toBe("month");
    expect(all.totals.sec).toBe(9600);
  });

  test("only administrators see other people, or the whole site by person", async () => {
    const bob = await memberClient("usage-bob");
    const bobId = await userId(bob);
    seed(bobId, { daysAgo: 2, sec: 1200 });
    const amy = await memberClient("usage-amy2");
    expect((await amy.get(`/api/usage?user=${bobId}`)).status).toBe(403);
    expect((await amy.get("/api/usage?user=all")).status).toBe(403);

    const admin = await adminClient();
    const one = (await (await admin.get(`/api/usage?user=${bobId}`)).json()) as any;
    expect(one.totals.sec).toBe(1200);
    // How much, not what the meetings were called: those are the owner's.
    expect(one.top.length).toBeGreaterThan(0);
    expect(one.top.every((m: any) => m.title === null && m.id === null)).toBe(true);
    const own = (await (await bob.get("/api/usage")).json()) as any;
    expect(own.top[0].title).toEqual(expect.any(String));
    const site = (await (await admin.get("/api/usage?user=all&range=90d")).json()) as any;
    expect(site.byUser.find((u: any) => u.username === "usage-bob").sec).toBe(1200);
    expect((await admin.get("/api/usage?user=nobody")).status).toBe(404);
  });

  test("a deleted meeting's work stays counted, and its charges stay listed without a link", async () => {
    const c = await memberClient("usage-deleter");
    const me = await userId(c);
    db.query("UPDATE users SET billing = 'prepaid' WHERE id = $id").run({ id: me });
    const id = seed(me, { daysAgo: 2, sec: 1200, charged: 20_000, summaries: [{ template: "Standard", input: 10_000, output: 1_000, charged: 2_000 }] });
    const t = now() - 2 * DAY;
    db.query(
      `INSERT INTO refinements (id, meeting_id, created_by, status, model, usage, charged, created_at, finished_at)
       VALUES ($id, $m, $u, 'done', 'haiku', $usage, 1500, $t, $t)`,
    ).run({ id: `${id}-r`, m: id, u: me, usage: JSON.stringify({ input: 5000, output: 500 }), t });
    db.query(
      `INSERT INTO credit_ledger (user_id, delta, balance, kind, meeting_id, title, quantity, created_at) VALUES ($u, -20000, 0, 'transcription', $m, 'Meeting', '{"sec":1200}', $t)`,
    ).run({ u: me, m: id, t });
    const before = (await (await c.get("/api/usage")).json()) as any;

    expect((await c.del(`/api/meetings/${id}`)).status).toBe(200);
    const after = (await (await c.get("/api/usage")).json()) as any;
    expect(after.totals).toEqual(before.totals);
    expect(after.totals).toMatchObject({ sec: 1200, transcriptions: 1, summaries: 1, refinements: 1, pointsTranscription: 20_000, pointsSummary: 2_000, pointsRefine: 1_500 });
    expect(after.series).toEqual(before.series);
    expect(after.templates).toEqual(before.templates);
    expect(after.top[0]).toMatchObject({ id, deleted: true, points: 23_500, title: expect.any(String) });
    expect(before.top[0].deleted).toBe(false);
    // The ledger keeps the charge, marked, with no link to a page that is gone.
    const billing = (await (await c.get("/api/billing")).json()) as any;
    const entry = billing.ledger.find((e: any) => e.kind === "transcription");
    expect(entry).toMatchObject({ meetingId: null, meetingDeleted: true, title: "Meeting" });
    // An administrator still sees how much, not what it was called.
    const admin = await adminClient();
    const theirs = (await (await admin.get(`/api/usage?user=${me}`)).json()) as any;
    expect(theirs.totals.pointsTranscription).toBe(20_000);
    expect(theirs.top[0]).toMatchObject({ id: null, title: null });
  });

  test("meetings deleted before the archive existed are recovered from the ledger", () => {
    // The schema as it was before the archive, with charges for a meeting already gone.
    const at = migrations.findIndex((sql) => sql.includes("CREATE TABLE usage_archive"));
    const old = new Database(":memory:", { strict: true });
    for (const sql of migrations.slice(0, at)) old.exec(sql);
    const t = Date.UTC(2026, 10, 1);
    old.query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'u1', 'u1', 'x', 'member', $t, $t)").run({ t });
    const add = old.query("INSERT INTO credit_ledger (user_id, delta, balance, kind, meeting_id, title, quantity, created_at) VALUES ('u1', $d, 0, $k, $m, $title, $q, $t)");
    add.run({ d: -5000, k: "transcription", m: "gone", title: "Old", q: '{"sec":300}', t });
    add.run({ d: -800, k: "summary", m: "gone", title: "Old", q: '{"input":4000,"output":200}', t });
    add.run({ d: -300, k: "summary", m: "gone", title: "Old · 逐字稿修正", q: '{"input":1000,"output":100}', t });
    add.run({ d: 100_000, k: "purchase", m: null, title: null, q: null, t });
    old.exec(migrations[at]!);
    const rows = old.query("SELECT kind, title, duration_sec, usage, charged FROM usage_archive ORDER BY id").all() as any[];
    expect(rows).toEqual([
      { kind: "transcribe", title: "Old", duration_sec: 300, usage: null, charged: 5000 },
      { kind: "summary", title: "Old", duration_sec: null, usage: '{"input_tokens":4000,"output_tokens":200}', charged: 800 },
      { kind: "refine", title: "Old", duration_sec: null, usage: '{"input":1000,"output":100}', charged: 300 },
    ]);
  });

  test("months run back from the current one, and days are Taiwan days", () => {
    // 2026-03-31 20:00 UTC is already 1 April in Taiwan.
    const at = Date.UTC(2026, 2, 31, 20);
    const r = usageReport(null, "12m", at);
    expect(r.series.map((b) => b.key)).toEqual(["2025-05", "2025-06", "2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04"]);
    const d = usageReport(null, "30d", at);
    expect(d.series.at(-1)!.key).toBe("2026-04-01");
    expect(d.series).toHaveLength(30);
  });
});
