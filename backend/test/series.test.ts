import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, migrate } from "../src/db";
import { migrations } from "../src/db/migrations";
import { extractDecisions, seriesContextPrompt } from "../src/services/series";
import { setTodoistBaseUrlForTest } from "../src/services/todoist";
import { Client, app, memberClient, waitFor, worker } from "./helpers";

let fakeTodoist: ReturnType<typeof Bun.serve>;
const closedTasks: string[] = [];
const TOKEN = "series_todoist_token_xyz";

beforeAll(() => {
  fakeTodoist = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${TOKEN}`) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        return Response.json({ results: [{ id: "p1", name: "Inbox", inbox_project: true }], next_cursor: null });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/user") {
        return Response.json({ is_premium: false, tz_info: { gmt_string: "+08:00" } });
      }
      const closeMatch = url.pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/close$/);
      if (req.method === "POST" && closeMatch) {
        closedTasks.push(decodeURIComponent(closeMatch[1]!));
        return new Response(null, { status: 204 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  setTodoistBaseUrlForTest(`http://127.0.0.1:${fakeTodoist.port}/api/v1`);
});

afterAll(() => {
  setTodoistBaseUrlForTest(null);
  fakeTodoist.stop(true);
});

async function seedReadyMeeting(
  c: Client,
  title: string,
  segments: { start: number; end: number; speaker: string; text: string }[],
  summaryMd?: string,
  occurredAt?: number,
) {
  const bytes = new Uint8Array(64);
  const res = await c.post("/api/meetings", {
    title,
    occurredAt: occurredAt ?? Date.now(),
    file: { name: "m.wav", size: bytes.length, type: "audio/wav" },
  });
  const { meeting } = (await res.json()) as any;
  await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, {
    body: bytes,
    headers: { "content-type": "application/octet-stream" },
  });
  await c.post(`/api/meetings/${meeting.id}/upload/complete`);
  const job = await waitFor(async () => {
    const r = await worker.call("/jobs/claim", { workerId: "series-w", info: {} });
    if (r.status === 204) return null;
    const { job } = (await r.json()) as any;
    if (job.meetingId === meeting.id) return job;
    await worker.call(`/jobs/${job.jobId}/fail`, { workerId: "series-w", error: "wrong", retryable: false });
    return null;
  });
  const speakers = [...new Set(segments.map((s) => s.speaker))];
  await worker.call(`/jobs/${job.jobId}/complete`, {
    workerId: "series-w",
    result: { durationSec: 180, language: "Chinese", hasVideo: false, hasPlayback: false, hasPeaks: false, speakers, segments },
  });
  let summaryId: string | null = null;
  if (summaryMd) {
    summaryId = `sum_${Math.random().toString(36).slice(2, 10)}`;
    const t = Date.now();
    db.query(
      `INSERT INTO summaries (id, meeting_id, created_by, template_id, template_name, prompt, output_language, status, content, created_at, finished_at)
       SELECT $id, id, owner_id, 'builtin-minutes', 'Meeting minutes', 'p', 'zh-TW', 'done', $c, $t, $t
       FROM meetings WHERE id = $m`,
    ).run({ id: summaryId, m: meeting.id, c: summaryMd, t });
  }
  return { meetingId: meeting.id as string, summaryId };
}

describe("migration 31 upgrade", () => {
  test("upgrades an existing pre-series database cleanly with cascading deletes", () => {
    const mem = new Database(":memory:", { strict: true });
    mem.exec("PRAGMA foreign_keys = ON;");
    const before = migrations.findIndex((m) => m.includes("CREATE TABLE series "));
    expect(before).toBeGreaterThan(20);
    for (let i = 0; i < before; i++) mem.exec(migrations[i]!);
    mem.exec(`PRAGMA user_version = ${before}`);
    const t = Date.now();
    mem
      .query("INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES ('u1', 'old', 'Old', 'x', 'member', $t, $t)")
      .run({ t });
    mem
      .query(
        "INSERT INTO meetings (id, owner_id, title, status, media_name, media_mime, media_size, media_ext, created_at, updated_at) VALUES ('m1', 'u1', 'M', 'ready', 'a.wav', 'audio/wav', 1, 'wav', $t, $t)",
      )
      .run({ t });

    migrate(mem);

    mem.query("INSERT INTO series (id, owner_id, name, created_at, updated_at) VALUES ('s1', 'u1', 'Weekly Sync', $t, $t)").run({ t });
    mem.query("UPDATE meetings SET series_id = 's1' WHERE id = 'm1'").run();
    mem
      .query(
        "INSERT INTO series_commitments (id, series_id, owner_id, source_meeting_id, item_hash, task, status, created_at, updated_at) VALUES ('c1', 's1', 'u1', 'm1', 'h1', 'Ship API', 'open', $t, $t)",
      )
      .run({ t });

    // Deleting series keeps meeting (SET NULL) and cascades commitments
    mem.query("DELETE FROM series WHERE id = 's1'").run();
    expect(mem.query<{ series_id: string | null }, []>("SELECT series_id FROM meetings WHERE id = 'm1'").get()!.series_id).toBeNull();
    expect(mem.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM series_commitments").get()!.n).toBe(0);
    mem.close();
  });
});

describe("meeting series & living ledger", () => {
  test("extractDecisions parses Decisions bullets and D-log headings with timestamps", () => {
    const md = `# Sync
## Decisions
1. Adopt PostgreSQL for analytics [00:05:10]
- Ship mobile web first [00:12:30]

### D1. Keep pricing at NT$499 [00:18:00]
- **Rationale:** Matches user interviews.
`;
    const decs = extractDecisions(md);
    expect(decs.length).toBe(3);
    expect(decs[0]).toMatchObject({ title: "Adopt PostgreSQL for analytics", timestampSec: 310 });
    expect(decs[1]).toMatchObject({ title: "Ship mobile web first", timestampSec: 750 });
    expect(decs[2]).toMatchObject({ title: "Keep pricing at NT$499", timestampSec: 1080 });
  });

  test("full lifecycle: create, attach, sync commitments/decisions, detect overdue slip, Todoist completion, delta prompt, briefing & MCP", async () => {
    const alice = await memberClient("alice-series");
    const bob = await memberClient("bob-series");

    // Connect Alice's Todoist
    expect((await alice.req("PUT", "/api/todoist/token", { json: { token: TOKEN } })).status).toBe(200);

    // Create series
    const createRes = await alice.post("/api/series", { name: "Weekly Product Sync", description: "Core team sync" });
    expect(createRes.status).toBe(201);
    const { series } = (await createRes.json()) as any;

    // Cross-user isolation
    expect((await bob.get(`/api/series/${series.id}`)).status).toBe(404);
    expect((await bob.del(`/api/series/${series.id}`)).status).toBe(404);

    // Seed Meeting #1 (two weeks ago) with decisions and an action item due 2026-12-01
    const twoWeeksAgo = Date.UTC(2026, 10, 20, 6, 0);
    const m1 = await seedReadyMeeting(
      alice,
      "Weekly Product Sync #1",
      [{ start: 0, end: 20, speaker: "SPEAKER_00", text: "We decided to launch v2 and Alice will ship the billing fix by 2026-12-01." }],
      `# Weekly Product Sync #1

## Decisions
- Launch v2 in December [00:00:05]

## Action items
| Owner | Task | Due | Notes |
| --- | --- | --- | --- |
| Alice | Ship the billing fix | 2026-12-01 | [00:00:12] |
`,
      twoWeeksAgo,
    );

    // Fake an existing Todoist import link for m1's item so we verify Todoist task completion sync
    const aiRes = await alice.get(`/api/meetings/${m1.meetingId}/summaries/${m1.summaryId}/action-items`);
    const aiData = (await aiRes.json()) as any;
    const itemHash = aiData.items[0].hash as string;
    const aliceRow = db.query<{ id: string }, []>("SELECT id FROM users WHERE username = 'alice-series'").get()!;
    db.query(
      "INSERT INTO todoist_imports (user_id, meeting_id, summary_id, item_hash, todoist_task_id, task_content, imported_at) VALUES ($u, $m, $s, $h, 'td_999', 'Ship the billing fix', $t)",
    ).run({ u: aliceRow.id, m: m1.meetingId, s: m1.summaryId, h: itemHash, t: Date.now() });

    // Attach Meeting #1 (auto-syncs commitments & decisions)
    const attach1 = await alice.post(`/api/series/${series.id}/meetings`, { meetingId: m1.meetingId, attach: true, sync: true });
    expect(attach1.status).toBe(200);
    const d1 = ((await attach1.json()) as any).series;
    expect(d1.meetingCount).toBe(1);
    expect(d1.commitments.length).toBe(1);
    expect(d1.commitments[0].todoistTaskId).toBe("td_999");
    expect(d1.decisions.length).toBe(1);

    // Seed Meeting #2 (after 2026-12-01) — verify seriesContextPrompt injects <series_memory> for Delta summary!
    const m2 = await seedReadyMeeting(
      alice,
      "Weekly Product Sync #2",
      [{ start: 0, end: 15, speaker: "SPEAKER_00", text: "Let's review mobile onboarding." }],
      `# Weekly Product Sync #2\n\n## Decisions\n- Add dark mode onboarding [00:00:04]\n`,
      Date.UTC(2026, 11, 15, 6, 0),
    );
    await alice.post(`/api/series/${series.id}/meetings`, { meetingId: m2.meetingId, attach: true, sync: true });

    const m2Row = db.query<any, { id: string }>("SELECT * FROM meetings WHERE id = $id").get({ id: m2.meetingId })!;
    const memBlock = seriesContextPrompt(m2Row);
    expect(memBlock).toContain("<series_memory>");
    expect(memBlock).toContain("Ship the billing fix");
    expect(memBlock).toContain("Launch v2 in December");

    // Verify overdue commitment from m1 was automatically flagged as slipped when m2 synced!
    const detailAfter2 = ((await (await alice.get(`/api/series/${series.id}`)).json()) as any).series;
    expect(detailAfter2.commitments[0].status).toBe("slipped");
    expect(detailAfter2.slippedCommitments).toBe(1);

    // Mark commitment done with syncTodoist: true -> closes td_999 in Todoist!
    const completeRes = await alice.patch(`/api/series/${series.id}/commitments/${detailAfter2.commitments[0].id}`, {
      status: "done",
      syncTodoist: true,
    });
    expect(completeRes.status).toBe(200);
    const compData = (await completeRes.json()) as any;
    expect(compData.todoistSynced).toBe(true);
    expect(closedTasks).toContain("td_999");

    // Generate 30-second pre-meeting briefing (uses configured LLM or deterministic fallback)
    const briefRes = await alice.post(`/api/series/${series.id}/briefing`, {});
    expect(briefRes.status).toBe(200);
    const briefData = (await briefRes.json()) as any;
    expect(briefData.briefing.content.length).toBeGreaterThan(10);

    // Verify MCP list_series and get_series_state work with read token
    const tokRes = await alice.post("/api/me/mcp-tokens", { name: "SeriesAgent", scope: "read" });
    const { token } = (await tokRes.json()) as any;
    const mcpList = await app.fetch(
      new Request("http://mm.test/mcp", {
        method: "POST",
        headers: { host: "mm.test", authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_series", arguments: {} } }),
      }),
    );
    expect(mcpList.status).toBe(200);
    const listBody = JSON.parse(((await mcpList.json()) as any).result.content[0].text);
    expect(listBody.series.some((x: any) => x.id === series.id)).toBe(true);

    const mcpState = await app.fetch(
      new Request("http://mm.test/mcp", {
        method: "POST",
        headers: { host: "mm.test", authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_series_state", arguments: { seriesId: series.id } },
        }),
      }),
    );
    const stateBody = JSON.parse(((await mcpState.json()) as any).result.content[0].text);
    expect(stateBody.decisions.length).toBe(2);
    expect(stateBody.latestBriefing.content).toBe(briefData.briefing.content);
  });
});
