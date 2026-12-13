import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { config } from "../src/config";
import { db } from "../src/db";
import { decryptSecret, encryptSecret, isLegacySecretFormat } from "../src/lib/crypto";
import { extractActionItems } from "../src/services/actionItems";
import { clearTodoistProfileCacheForTest, resolveDueDate, resolveDuePayload, setTodoistBaseUrlForTest } from "../src/services/todoist";
import { Client, memberClient, waitFor, worker } from "./helpers";

let fakeTodoistServer: ReturnType<typeof Bun.serve>;
let mockIsPremium = false;
let mockCustomTaskUrl: string | null = null;
let mockTaskDelayMs = 0;
let mockDeadline403Count = 0;
const createdTodoistTasks: { token: string; body: Record<string, unknown> }[] = [];
const VALID_TOKEN = "todoist_valid_secret_token_12345";

beforeAll(() => {
  fakeTodoistServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (token !== VALID_TOKEN) {
        return new Response(JSON.stringify({ error: "Invalid token" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/v1/user") {
        return Response.json({
          id: "u_todoist",
          is_premium: mockIsPremium,
          premium_status: mockIsPremium ? "current_personal_plan" : "not_premium",
          tz_info: { timezone: "Asia/Taipei", hours: 8, minutes: 0, gmt_string: "+08:00" },
        });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        const cursor = url.searchParams.get("cursor");
        if (!cursor) {
          return Response.json({
            results: [
              { id: "p_inbox", name: "Inbox", inbox_project: true },
              { id: "p_work", name: "Work Meetings", inbox_project: false },
            ],
            next_cursor: "page2",
          });
        }
        return Response.json({
          results: [{ id: "p_personal", name: "Personal", inbox_project: false }],
          next_cursor: null,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/tasks") {
        if (mockTaskDelayMs > 0) {
          await new Promise((r) => setTimeout(r, mockTaskDelayMs));
        }
        const body = (await req.json()) as Record<string, unknown>;
        if (body.deadline_date && !mockIsPremium) {
          mockDeadline403Count++;
          return new Response(JSON.stringify({ error: "Deadlines require Todoist Pro." }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (body.due_string === "需額外確認的排程" || body.due_string === "unparseable-chinese-date") {
          return new Response(JSON.stringify({ error: "Invalid due_string" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        const id = `task_${createdTodoistTasks.length + 1}`;
        createdTodoistTasks.push({ token, body });
        return Response.json({
          id,
          content: body.content,
          url: mockCustomTaskUrl ?? `https://app.todoist.com/app/task/${id}`,
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  setTodoistBaseUrlForTest(`http://127.0.0.1:${fakeTodoistServer.port}/api/v1`);
});

afterAll(() => {
  setTodoistBaseUrlForTest(null);
  fakeTodoistServer.stop(true);
});

async function createReadyMeetingWithSummary(c: Client, summaryMarkdown: string) {
  const bytes = new Uint8Array(64);
  const res = await c.post("/api/meetings", {
    title: "Q4 Planning",
    file: { name: "plan.wav", size: bytes.length, type: "audio/wav" },
  });
  expect(res.status).toBe(201);
  const { meeting } = (await res.json()) as any;
  await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, {
    body: bytes,
    headers: { "content-type": "application/octet-stream" },
  });
  expect((await c.post(`/api/meetings/${meeting.id}/upload/complete`)).status).toBe(200);

  const job = await waitFor(async () => {
    const r = await worker.call("/jobs/claim", { workerId: "todoist-test", info: {} });
    if (r.status === 204) return null;
    const { job } = (await r.json()) as any;
    if (job.meetingId === meeting.id) return job;
    await worker.call(`/jobs/${job.jobId}/fail`, { workerId: "todoist-test", error: "not this test", retryable: false });
    return null;
  });

  await worker.call(`/jobs/${job.jobId}/complete`, {
    workerId: "todoist-test",
    result: {
      durationSec: 120,
      language: "Chinese",
      hasVideo: false,
      hasPlayback: false,
      hasPeaks: false,
      speakers: ["SPEAKER_00", "SPEAKER_01"],
      segments: [
        { start: 0, end: 10, speaker: "SPEAKER_00", text: "這週要完成 API 設計。" },
        { start: 10, end: 20, speaker: "SPEAKER_01", text: "我來準備簡報。" },
      ],
    },
  });

  const sumId = `sum_${Math.random().toString(36).slice(2, 10)}`;
  const t = Date.now();
  db.query(
    `INSERT INTO summaries (id, meeting_id, created_by, template_id, template_name, prompt, output_language, status, content, created_at, finished_at)
     SELECT $id, id, owner_id, 'builtin-minutes', 'Meeting minutes', 'p', 'zh-TW', 'done', $content, $t, $t
     FROM meetings WHERE id = $m`,
  ).run({ id: sumId, m: meeting.id, content: summaryMarkdown, t });

  return { meetingId: meeting.id as string, summaryId: sumId };
}

describe("action item extraction", () => {
  test("extracts English and Traditional Chinese Markdown tables with multi-owner and NFKC matching", () => {
    const md = `# Weekly Sync

## Summary
Discussed release.

\`\`\`markdown
| Owner | Task | Due | Notes |
| Matt | Ignored inside code fence | Today | - |
\`\`\`

## Action items
| 負責人 | 待辦事項 | 期限 | 備註 |
| --- | --- | --- | --- |
| **Ｍａｔｔ**、Alice | 整理測試報告 [00:05:30] | 2026-12-20 | 需含效能數據 |
| Bob | Prepare demo slides [00:08:10] | - | - |
| 未指定 | 確認伺服器空間 | TBD | - |
| All | 填寫季度回饋 | Friday | - |
| - | None recorded. | - | - |
`;
    const items = extractActionItems(md, ["Matt", "馬特"]);
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      owner: "Ｍａｔｔ、Alice",
      task: "整理測試報告",
      due: "2026-12-20",
      notes: "需含效能數據",
      timestampSec: 330,
      matchesUser: true,
      isEveryone: false,
    });
    expect(items[1]).toMatchObject({
      owner: "Bob",
      task: "Prepare demo slides",
      due: null,
      notes: null,
      timestampSec: 490,
      matchesUser: false,
    });
    expect(items[2]).toMatchObject({
      owner: null,
      task: "確認伺服器空間",
      due: null,
      matchesUser: false,
    });
    expect(items[3]).toMatchObject({
      owner: "All",
      task: "填寫季度回饋",
      due: "Friday",
      isEveryone: true,
      matchesUser: false,
    });
  });

  test("extracts owner-grouped checklists (builtin-actions) and skips Dependencies", () => {
    const md = `## Matt
- [ ] Send API spec (due: 12/20) [00:02:15]
- [x] Setup staging DB（期限：下週五）

## Alice
- [ ] Review PR #42 (due: -) [00:04:00]

## Unassigned
- [ ] Book conference room (due: tomorrow)

## Dependencies
- [ ] Alice's review depends on Matt's API spec.
`;
    const items = extractActionItems(md, ["matt"]);
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      owner: "Matt",
      task: "Send API spec",
      due: "12/20",
      timestampSec: 135,
      completed: false,
      matchesUser: true,
    });
    expect(items[1]).toMatchObject({
      owner: "Matt",
      task: "Setup staging DB",
      due: "下週五",
      completed: true,
      matchesUser: true,
    });
    expect(items[2]).toMatchObject({ owner: "Alice", matchesUser: false });
    expect(items[3]).toMatchObject({ owner: null, task: "Book conference room", due: "tomorrow" });
  });

  test("extracts flat bullets under Follow-ups and Action Items with leading or trailing owners", () => {
    const md = `## Discussion
### Topic A
- Alice mentioned the budget.

## Follow-ups
- **Matt**: Finalize onboarding checklist [00:11:20]
- [Alice] Schedule kickoff call (due: next Tuesday)
- Check vendor contract (負責人：馬特)
- None.
`;
    const items = extractActionItems(md, ["Matt", "馬特"]);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ owner: "Matt", task: "Finalize onboarding checklist", timestampSec: 680, matchesUser: true });
    expect(items[1]).toMatchObject({ owner: "Alice", task: "Schedule kickoff call", due: "next Tuesday", matchesUser: false });
    expect(items[2]).toMatchObject({ owner: "馬特", task: "Check vendor contract", matchesUser: true });
  });
  test("strips timestamps from Due column and folds dash parenthetical remarks into notes", () => {
    const md = `## 待辦事項
| 負責人 | 事項 | 期限 | 備註 |
| --- | --- | --- | --- |
| 蔡承霖、黃子辰、李尚哲 | 將各自負責部分的文字 / 內容傳給蔡明希 | 週日中午前 [00:34:15][00:44:42] | 呈現形式可為文字、樹狀圖或表格 |
| 李尚哲 | 將預錄影片傳到群組，並依音樂長度剪輯影片 | - (蔡承霖提供音樂長度後) [00:43:38] | 影片已預錄一部分 |
`;
    const items = extractActionItems(md, ["李尚哲"]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      task: "將各自負責部分的文字 / 內容傳給蔡明希",
      due: "週日中午前",
      timestampSec: 34 * 60 + 15,
      notes: "呈現形式可為文字、樹狀圖或表格",
      matchesUser: true,
    });
    expect(items[1]).toMatchObject({
      task: "將預錄影片傳到群組，並依音樂長度剪輯影片",
      due: null,
      timestampSec: 43 * 60 + 38,
      notes: "影片已預錄一部分 · 蔡承霖提供音樂長度後",
      matchesUser: true,
    });
  });
});

describe("Todoist due date resolution", () => {
  test("parses ISO dates, month/day, Chinese/English weekdays and times, and falls back with zh_TW", () => {
    const ref = Date.UTC(2026, 11, 12, 6, 0, 0); // 2026-12-12 14:00 TW (Saturday)
    expect(resolveDueDate("週日中午前", ref)).toEqual({ date: "2026-12-13", time: "12:00" });
    expect(resolveDueDate("下週三", ref)).toEqual({ date: "2026-12-16", time: null });
    expect(resolveDueDate("明天下午3點半", ref)).toEqual({ date: "2026-12-13", time: "15:30" });
    expect(resolveDueDate("next Monday", ref)).toEqual({ date: "2026-12-14", time: null });

    expect(resolveDuePayload("2026-12-25", ref)).toEqual({ due_date: "2026-12-25" });
    expect(resolveDuePayload("12/25", ref)).toEqual({ due_date: "2026-12-25" });
    // January 5th when reference is Dec 12 rolls over to 2027-01-05
    expect(resolveDuePayload("1月5日", ref)).toEqual({ due_date: "2027-01-05" });
    expect(resolveDuePayload("週日中午前", ref, { mode: "date" })).toEqual({ due_datetime: "2026-12-13T12:00:00+08:00" });
    expect(resolveDuePayload("週日中午前", ref, { mode: "deadline" })).toEqual({ deadline_date: "2026-12-13" });
    expect(resolveDuePayload("週日中午前", ref, { mode: "both" })).toEqual({
      due_datetime: "2026-12-13T12:00:00+08:00",
      deadline_date: "2026-12-13",
    });
    expect(resolveDuePayload("需額外確認的排程", ref)).toEqual({ due_string: "需額外確認的排程", due_lang: "zh_TW" });
    expect(resolveDuePayload("when vendor replies", ref)).toEqual({ due_string: "when vendor replies", due_lang: "en" });
  });
});

describe("Todoist API & user meeting name workflow", () => {
  test("connects Todoist encrypted, matches user action items, imports with fallback & deduplication, and isolates users", async () => {
    mockIsPremium = false;
    clearTodoistProfileCacheForTest();
    const alice = await memberClient("alice-todoist");
    const bob = await memberClient("bob-todoist");

    // Rejects invalid Todoist token
    const badRes = await alice.req("PUT", "/api/todoist/token", { json: { token: "invalid_token_value" } });
    expect(badRes.status).toBe(401);

    // Connects valid token and paginates projects + plan status
    const okRes = await alice.req("PUT", "/api/todoist/token", { json: { token: VALID_TOKEN } });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as any;
    expect(okBody.connected).toBe(true);
    expect(okBody.isPremium).toBe(false);
    expect(okBody.projects.map((p: any) => p.id)).toEqual(["p_inbox", "p_work", "p_personal"]);

    // Token is encrypted in SQLite and never returned by /api/me or /api/auth/state
    const dbRow = db
      .query<{ todoist_token_enc: string | null }, { u: string }>("SELECT todoist_token_enc FROM users WHERE username = $u")
      .get({ u: "alice-todoist" })!;
    expect(dbRow.todoist_token_enc).toStartWith("v2:");
    expect(dbRow.todoist_token_enc).not.toContain(VALID_TOKEN);

    const meRes = (await (await alice.get("/api/me")).json()) as any;
    expect(meRes.user.todoistConnected).toBe(true);
    expect(JSON.stringify(meRes)).not.toContain(VALID_TOKEN);

    // Set default Todoist project & account meeting name
    expect((await alice.patch("/api/todoist/settings", { projectId: "p_work" })).status).toBe(200);
    const updMe = await alice.patch("/api/me", { meetingName: "Alice, 愛麗絲" });
    expect(updMe.status).toBe(200);
    expect(((await updMe.json()) as any).user.meetingName).toBe("Alice, 愛麗絲");

    const md = `## Action items
| Owner | Task | Due | Notes |
| --- | --- | --- | --- |
| 愛麗絲 | 完成系統設計 [00:00:15] | unparseable-chinese-date | 核心規格 |
| Bob | Prepare QA plan | 2026-12-30 | - |
`;
    const { meetingId, summaryId } = await createReadyMeetingWithSummary(alice, md);

    // Cross-user isolation
    expect((await bob.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`)).status).toBe(404);
    expect(
      (await bob.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, { items: [{ task: "Hack" }] })).status,
    ).toBe(404);

    // Fetch extracted action items matched to Alice
    const itemsRes = await alice.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`);
    expect(itemsRes.status).toBe(200);
    const itemsBody = (await itemsRes.json()) as any;
    expect(itemsBody.effectiveNames).toEqual(["Alice", "愛麗絲"]);
    expect(itemsBody.defaultProjectId).toBe("p_work");
    expect(itemsBody.items).toHaveLength(2);
    expect(itemsBody.items[0].matchesUser).toBe(true);
    expect(itemsBody.items[1].matchesUser).toBe(false);

    // Per-meeting override switches matching to Bob
    expect((await alice.patch(`/api/meetings/${meetingId}`, { mySpeakerName: "Bob" })).status).toBe(200);
    const overrideItems = (await (await alice.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`)).json()) as any;
    expect(overrideItems.items[0].matchesUser).toBe(false);
    expect(overrideItems.items[1].matchesUser).toBe(true);

    // Clear override
    expect((await alice.patch(`/api/meetings/${meetingId}`, { mySpeakerName: null })).status).toBe(200);

    // Import Alice's item (exercises 400 due_string fallback -> retries without due_string and puts Due in description)
    const mine = itemsBody.items.filter((i: any) => i.matchesUser);
    const beforeCount = createdTodoistTasks.length;
    const impRes = await alice.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
      items: mine,
      labels: ["meeting"],
    });
    expect(impRes.status).toBe(200);
    const impBody = (await impRes.json()) as any;
    expect(impBody.created).toHaveLength(1);
    expect(impBody.failed).toHaveLength(0);
    expect(createdTodoistTasks.length).toBe(beforeCount + 1);
    const sentTask = createdTodoistTasks[createdTodoistTasks.length - 1]!.body;
    expect(sentTask.project_id).toBe("p_work");
    expect(sentTask.labels).toEqual(["meeting"]);
    expect(sentTask.due_string).toBeUndefined();
    expect(String(sentTask.description)).toContain("Due: unparseable-chinese-date");
    expect(String(sentTask.description)).toContain("Timestamp: [00:00:15]");
    expect(String(sentTask.description)).not.toContain("http://");
    expect(String(sentTask.description)).not.toContain("https://");

    // Subsequent action-items query marks it imported
    const afterItems = (await (await alice.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`)).json()) as any;
    expect(afterItems.items[0].imported).toMatchObject({ taskId: impBody.created[0].taskId });

    // Disconnect clears stored token & project
    expect((await alice.del("/api/todoist/token")).status).toBe(200);
    const afterDisc = (await (await alice.get("/api/todoist/status")).json()) as any;
    expect(afterDisc).toEqual({ connected: false, projectId: null });
  });

  test("uses due_datetime/due_date for Free accounts, deadline_date for Pro accounts, and falls back on 403", async () => {
    clearTodoistProfileCacheForTest();
    mockIsPremium = false;
    const carol = await memberClient("carol-todoist-plan");
    expect((await carol.req("PUT", "/api/todoist/token", { json: { token: VALID_TOKEN } })).status).toBe(200);

    const md = `## 待辦事項
| 負責人 | 事項 | 期限 |
| --- | --- | --- |
| Carol | Free task | 2026-12-20 12:00 |
| Carol | Pro deadline task | 2026-12-21 |
| Carol | Fallback task | 2026-12-22 |
`;
    const { meetingId, summaryId } = await createReadyMeetingWithSummary(carol, md);
    const items = ((await (await carol.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`)).json()) as any).items;

    // 1) Free account -> sets due_datetime, no deadline_date
    const freeRes = await carol.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
      items: [items[0]],
    });
    expect(freeRes.status).toBe(200);
    const freeSent = createdTodoistTasks[createdTodoistTasks.length - 1]!.body;
    expect(freeSent.due_datetime).toBe("2026-12-20T12:00:00+08:00");
    expect(freeSent.deadline_date).toBeUndefined();

    // 2) Switch to Pro -> sets deadline_date
    mockIsPremium = true;
    clearTodoistProfileCacheForTest();
    const projRes = (await (await carol.get("/api/todoist/projects")).json()) as any;
    expect(projRes.isPremium).toBe(true);

    const proRes = await carol.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
      items: [items[1]],
      dueField: "deadline",
    });
    expect(proRes.status).toBe(200);
    const proSent = createdTodoistTasks[createdTodoistTasks.length - 1]!.body;
    expect(proSent.deadline_date).toBe("2026-12-21");
    expect(proSent.due_date).toBeUndefined();

    // 3) Cached Pro downgraded to Free -> 403 on deadline_date retries seamlessly with due_date
    mockIsPremium = false;
    const downgradeRes = await carol.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
      items: [items[2]],
      dueField: "deadline",
    });
    expect(downgradeRes.status).toBe(200);
    const fallbackSent = createdTodoistTasks[createdTodoistTasks.length - 1]!.body;
    expect(fallbackSent.due_date).toBe("2026-12-22");
    expect(fallbackSent.deadline_date).toBeUndefined();
  });

  test("encrypts with v2 HKDF + AAD binding and lazily upgrades legacy v1 ciphertexts", async () => {
    const enc = encryptSecret("tok_secret", "mm:todoist_token:u1");
    expect(enc.startsWith("v2:")).toBe(true);
    expect(isLegacySecretFormat(enc)).toBe(false);
    expect(decryptSecret(enc, "mm:todoist_token:u1")).toBe("tok_secret");
    expect(() => decryptSecret(enc, "mm:todoist_token:u2")).toThrow();
    expect(() => decryptSecret(enc)).toThrow();

    // Synthesize a legacy v1 ciphertext encrypted with v1 key derivation
    const keyV1 = createHash("sha256").update(`mm:secret:v1:${config.secretKey}`).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyV1, iv);
    const ct = Buffer.concat([cipher.update(VALID_TOKEN, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const legacyEnc = `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
    expect(isLegacySecretFormat(legacyEnc)).toBe(true);

    const legacyUser = await memberClient("legacy-v1-todoist");
    db.query("UPDATE users SET todoist_token_enc = $enc WHERE username = $u").run({
      enc: legacyEnc,
      u: "legacy-v1-todoist",
    });

    const projRes = await legacyUser.get("/api/todoist/projects");
    expect(projRes.status).toBe(200);
    const upgraded = db
      .query<{ id: string; todoist_token_enc: string | null }, { u: string }>(
        "SELECT id, todoist_token_enc FROM users WHERE username = $u",
      )
      .get({ u: "legacy-v1-todoist" })!;
    expect(upgraded.todoist_token_enc).toStartWith("v2:");
    expect(decryptSecret(upgraded.todoist_token_enc!, `mm:todoist_token:${upgraded.id}`)).toBe(VALID_TOKEN);
  });

  test("handles pathological action-item markdown and due strings in linear time (no ReDoS)", () => {
    const t0 = performance.now();
    const badMd = [
      "## Action Items",
      `- [ ] **${"a".repeat(1200)}** (${" ".repeat(800)}due: 2026-12-31) [x](y`,
      `- [ ] ${"[link](".repeat(250)} ${"  ".repeat(1200)}(owner: Alice${" ".repeat(800)})`,
      `- [ ] Short item with many parens ${"(".repeat(200)} (owner: Alice)`,
    ].join("\n");
    const parsed = extractActionItems(badMd, ["Alice"]);
    expect(parsed.length).toBeGreaterThanOrEqual(2);
    resolveDueDate(`${" ".repeat(80)}明天${" 下午".repeat(30)}`, Date.now());
    resolveDueDate(`2026-12-20 ${"12:".repeat(30)}`, Date.now());
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("sanitizes unsafe Todoist URLs, trusts only PUBLIC_URL links, downgrades 403 once per batch, and rejects concurrent exports", async () => {
    clearTodoistProfileCacheForTest();
    mockIsPremium = true;
    const secUser = await memberClient("sec-todoist-user");
    expect((await secUser.req("PUT", "/api/todoist/token", { json: { token: VALID_TOKEN } })).status).toBe(200);

    const md = `## Action Items
| Owner | Task | Due |
| --- | --- | --- |
| SecUser | Task JS scheme | 2026-12-23 |
| SecUser | Task evil host | 2026-12-24 |
| SecUser | Task trusted link | 2026-12-25 |
| SecUser | Batch Free A | 2026-12-26 |
| SecUser | Batch Free B | 2026-12-27 |
`;
    const { meetingId, summaryId } = await createReadyMeetingWithSummary(secUser, md);
    const allItems = ((await (await secUser.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`)).json()) as any)
      .items;

    // 1) Unsafe URLs in Todoist API response are rejected and never stored/returned
    try {
      mockCustomTaskUrl = "javascript:alert(1)";
      const jsRes = await secUser.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
        items: [allItems[0]],
      });
      expect(jsRes.status).toBe(200);
      expect(((await jsRes.json()) as any).created[0].url).toBeNull();

      mockCustomTaskUrl = "https://evil.example/task/1";
      const evilRes = await secUser.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
        items: [allItems[1]],
      });
      expect(evilRes.status).toBe(200);
      expect(((await evilRes.json()) as any).created[0].url).toBeNull();
    } finally {
      mockCustomTaskUrl = null;
    }
    const checkStored = (await (await secUser.get(`/api/meetings/${meetingId}/summaries/${summaryId}/action-items`)).json()) as any;
    expect(checkStored.items[0].imported.url).toBeNull();
    expect(checkStored.items[1].imported.url).toBeNull();

    // 2) Only configured PUBLIC_URL appears in task links even under spoofed Host header
    const prevPublicUrl = config.publicUrl;
    try {
      (config as any).publicUrl = "https://minutes.example.com";
      const linkRes = await secUser.req("POST", `/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
        json: { items: [allItems[2]] },
        headers: { host: "evil.example" },
      });
      expect(linkRes.status).toBe(200);
      const sent = createdTodoistTasks[createdTodoistTasks.length - 1]!.body;
      expect(String(sent.description)).toContain(`https://minutes.example.com/m/${meetingId}`);
      expect(String(sent.description)).not.toContain("evil.example");
    } finally {
      (config as any).publicUrl = prevPublicUrl;
    }

    // 3) Cached Pro downgraded to Free triggers 403 at most once per multi-item batch
    mockIsPremium = false;
    mockDeadline403Count = 0;
    const batchRes = await secUser.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
      items: [allItems[3], allItems[4]],
      dueField: "deadline",
    });
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as any;
    expect(batchBody.created).toHaveLength(2);
    expect(mockDeadline403Count).toBe(1);
    const lastTwo = createdTodoistTasks.slice(-2);
    expect(lastTwo[0]!.body.due_date).toBe("2026-12-26");
    expect(lastTwo[1]!.body.due_date).toBe("2026-12-27");

    // 4) Per-user concurrent Todoist export rejection (429)
    try {
      mockTaskDelayMs = 150;
      const [r1, r2] = await Promise.all([
        secUser.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
          items: [{ task: "Concurrent export A" }],
        }),
        secUser.post(`/api/meetings/${meetingId}/summaries/${summaryId}/todoist`, {
          items: [{ task: "Concurrent export B" }],
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 429]);
    } finally {
      mockTaskDelayMs = 0;
    }
  });
});
