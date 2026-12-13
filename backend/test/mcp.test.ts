import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { RateLimiter } from "../src/auth/ratelimit";
import { config } from "../src/config";
import { db } from "../src/db";
import { WeightedSlidingWindow, acquireConcurrency, mcpAuthFailIpLimiter, recordMcpUsage, resetMcpLimitersForTest } from "../src/services/mcpRateLimit";
import { operationCost } from "../src/services/mcpServer";
import { isBlocked, rateLimitIpKey } from "../src/services/security";
import { setTodoistBaseUrlForTest } from "../src/services/todoist";
import { Client, adminClient, app, memberClient, waitFor, worker } from "./helpers";

let fakeTodoistServer: ReturnType<typeof Bun.serve>;
const mcpTodoistCreated: Record<string, unknown>[] = [];
const VALID_TODOIST_TOKEN = "todoist_mcp_secret_token_98765";

beforeAll(() => {
  fakeTodoistServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (token !== VALID_TODOIST_TOKEN) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        return Response.json({ results: [{ id: "proj_1", name: "Inbox", inbox_project: true }], next_cursor: null });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/tasks") {
        const body = (await req.json()) as Record<string, unknown>;
        mcpTodoistCreated.push(body);
        const id = `mcp_task_${mcpTodoistCreated.length}`;
        return Response.json({ id, content: body.content, url: `https://app.todoist.com/app/task/${id}` });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  setTodoistBaseUrlForTest(`http://127.0.0.1:${fakeTodoistServer.port}/api/v1`);
});

afterEach(async () => {
  resetMcpLimitersForTest();
  const admin = await adminClient();
  await admin.del("/api/admin/mcp");
});

afterAll(() => {
  setTodoistBaseUrlForTest(null);
  fakeTodoistServer.stop(true);
});

async function mcpCall(
  token: string,
  payload: unknown,
  headers: Record<string, string> = {},
  url = "http://mm.test/mcp",
  peerIp?: string,
): Promise<Response> {
  const hostFromUrl = new URL(url).host;
  const req = new Request(url, {
    method: "POST",
    headers: {
      host: hostFromUrl,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
  return peerIp
    ? app.fetch(req, { requestIP: () => ({ address: peerIp, family: "IPv4", port: 45678 }) })
    : app.fetch(req);
}

async function seedMeeting(c: Client, title: string, segments: { start: number; end: number; speaker: string; text: string }[], summaryMd: string) {
  const bytes = new Uint8Array(64);
  const res = await c.post("/api/meetings", { title, file: { name: "m.wav", size: bytes.length, type: "audio/wav" } });
  const { meeting } = (await res.json()) as any;
  await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, { body: bytes, headers: { "content-type": "application/octet-stream" } });
  await c.post(`/api/meetings/${meeting.id}/upload/complete`);
  const job = await waitFor(async () => {
    const r = await worker.call("/jobs/claim", { workerId: "mcp-test", info: {} });
    if (r.status === 204) return null;
    const { job } = (await r.json()) as any;
    if (job.meetingId === meeting.id) return job;
    await worker.call(`/jobs/${job.jobId}/fail`, { workerId: "mcp-test", error: "not this test", retryable: false });
    return null;
  });
  const speakers = [...new Set(segments.map((s) => s.speaker))];
  await worker.call(`/jobs/${job.jobId}/complete`, {
    workerId: "mcp-test",
    result: { durationSec: 120, language: "Chinese", hasVideo: false, hasPlayback: false, hasPeaks: false, speakers, segments },
  });
  const sumId = `sum_${Math.random().toString(36).slice(2, 10)}`;
  const t = Date.now();
  db.query(
    `INSERT INTO summaries (id, meeting_id, created_by, template_id, template_name, prompt, output_language, status, content, created_at, finished_at)
     SELECT $id, id, owner_id, 'builtin-minutes', 'Meeting minutes', 'p', 'zh-TW', 'done', $content, $t, $t
     FROM meetings WHERE id = $m`,
  ).run({ id: sumId, m: meeting.id, content: summaryMd, t });
  return { meetingId: meeting.id as string, summaryId: sumId };
}

describe("MCP tokens & protocol", () => {
  test("creates, lists, enforces cap/expiry/revocation, and prevents cross-user deletion", async () => {
    const alice = await memberClient("alice-mcp-tok");
    const bob = await memberClient("bob-mcp-tok");

    const r1 = await alice.post("/api/me/mcp-tokens", { name: "Laptop", scope: "read", expiresInDays: 30 });
    expect(r1.status).toBe(201);
    const { token, info } = (await r1.json()) as any;
    expect(token).toStartWith("mmm_");
    expect(info.tokenPrefix).toBe(token.slice(0, 10));

    // Plaintext token is not stored in SQLite
    const row = db.query<{ token_hash: string }, { id: string }>("SELECT token_hash FROM mcp_tokens WHERE id = $id").get({ id: info.id })!;
    expect(row.token_hash).not.toContain(token);

    // Cross-user revoke fails with 404
    expect((await bob.del(`/api/me/mcp-tokens/${info.id}`)).status).toBe(404);

    // Create 9 more tokens (total 10), 11th fails with 409
    for (let i = 0; i < 9; i++) {
      expect((await alice.post("/api/me/mcp-tokens", { name: `Extra ${i}`, scope: "read" })).status).toBe(201);
    }
    const eleventh = await alice.post("/api/me/mcp-tokens", { name: "Too many", scope: "read" });
    expect(eleventh.status).toBe(409);
    expect(((await eleventh.json()) as any).code).toBe("too_many_tokens");

    // Valid token works
    expect((await mcpCall(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);

    // Revoking immediately rejects subsequent MCP requests
    expect((await alice.del(`/api/me/mcp-tokens/${info.id}`)).status).toBe(200);
    expect((await mcpCall(token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);

    // Expired token in DB is rejected
    const expRes = await alice.post("/api/me/mcp-tokens", { name: "Expiring", scope: "read" });
    const expData = (await expRes.json()) as any;
    db.query("UPDATE mcp_tokens SET expires_at = $past WHERE id = $id").run({ id: expData.info.id, past: Date.now() - 1000 });
    expect((await mcpCall(expData.token, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(401);

    // Disabled user account immediately invalidates valid MCP tokens
    const charlie = await memberClient("charlie-mcp-disabled");
    const charlieTok = ((await (await charlie.post("/api/me/mcp-tokens", { name: "Active", scope: "read" })).json()) as any).token;
    expect((await mcpCall(charlieTok, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(200);
    const admin = await adminClient();
    const charlieRow = db.query<{ id: string }, { u: string }>("SELECT id FROM users WHERE username = $u").get({ u: "charlie-mcp-disabled" })!;
    expect((await admin.patch(`/api/admin/users/${charlieRow.id}`, { disabled: true })).status).toBe(200);
    expect((await mcpCall(charlieTok, { jsonrpc: "2.0", id: 5, method: "ping" })).status).toBe(401);
  });

  test("Streamable HTTP framing: initialize, 202 notification, 405 GET, 204 DELETE, 403 origin, 413 body, 400 batch", async () => {
    const alice = await memberClient("alice-mcp-proto");
    const { token } = (await (await alice.post("/api/me/mcp-tokens", { name: "Proto", scope: "read" })).json()) as any;

    const init = await mcpCall(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    expect(((await init.json()) as any).result.serverInfo.name).toBe("MeetingMinutes");

    const notif = await mcpCall(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notif.status).toBe(202);

    const getRes = await app.fetch(
      new Request("http://mm.test/mcp", { method: "GET", headers: { host: "mm.test", authorization: `Bearer ${token}` } }),
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toContain("POST");

    const delRes = await app.fetch(
      new Request("http://mm.test/mcp", { method: "DELETE", headers: { host: "mm.test", authorization: `Bearer ${token}` } }),
    );
    expect(delRes.status).toBe(204);

    const badOrigin = await mcpCall(token, { jsonrpc: "2.0", id: 2, method: "ping" }, { origin: "https://evil.example" });
    expect(badOrigin.status).toBe(403);

    const bigBody = await mcpCall(token, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping", params: { pad: "x".repeat(40_000) } }));
    expect(bigBody.status).toBe(413);

    const batch = await mcpCall(token, [{ jsonrpc: "2.0", id: 4, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect(((await batch.json()) as any).error.code).toBe(-32600);
  });
});

describe("MCP tools & scope isolation", () => {
  test("exercises all 7 tools with strict owner isolation and read vs read_write scopes", async () => {
    const admin = await adminClient();
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 100,
        requestsPerHour: 300,
        requestsPerDay: 1500,
        maxBytesPerDayMb: 20,
        maxConcurrentPerUser: 2,
        globalRequestsPerMinute: 200,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 100,
      },
    });
    const alice = await memberClient("alice-mcp-tools");
    const bob = await memberClient("bob-mcp-tools");

    await alice.patch("/api/me", { meetingName: "Alice" });
    await alice.req("PUT", "/api/todoist/token", { json: { token: VALID_TODOIST_TOKEN } });

    const a = await seedMeeting(
      alice,
      "Product Roadmap",
      [
        { start: 0, end: 5, speaker: "SPEAKER_00", text: "Let us finalize the Q1 launch timeline." },
        { start: 5, end: 12, speaker: "SPEAKER_01", text: "Alice will prepare the launch checklist." },
      ],
      `## Summary\nWe agreed on Q1 launch.\n\n## Action items\n| Owner | Task | Due |\n| --- | --- | --- |\n| Alice | Prepare launch checklist [00:00:05] | 2026-12-30 |\n| Bob | Review pricing | - |\n`,
    );
    await alice.patch(`/api/meetings/${a.meetingId}/speakers/SPEAKER_00`, { name: "Alice" });
    const b = await seedMeeting(
      bob,
      "Bob Secret",
      [{ start: 0, end: 5, speaker: "SPEAKER_00", text: "Confidential numbers" }],
      "## Summary\nConfidential.",
    );

    const readTok = ((await (await alice.post("/api/me/mcp-tokens", { name: "Reader", scope: "read" })).json()) as any).token;
    const rwTok = ((await (await alice.post("/api/me/mcp-tokens", { name: "Writer", scope: "read_write" })).json()) as any).token;

    const listRead = ((await (await mcpCall(readTok, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any).result.tools;
    expect(listRead.map((t: any) => t.name)).not.toContain("export_action_items_to_todoist");

    const listRw = ((await (await mcpCall(rwTok, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any).result.tools;
    expect(listRw.map((t: any) => t.name)).toContain("export_action_items_to_todoist");

    // Cross-user isolation
    const cross = ((await (await mcpCall(readTok, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_meeting", arguments: { meetingId: b.meetingId } },
    })).json()) as any).result;
    expect(cross.isError).toBe(true);

    // list_meetings & search_meetings
    const lm = JSON.parse(
      ((await (await mcpCall(readTok, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_meetings", arguments: {} } })).json()) as any).result.content[0].text,
    );
    expect(lm.meetings).toHaveLength(1);
    expect(lm.meetings[0].id).toBe(a.meetingId);

    const sm = JSON.parse(
      ((await (await mcpCall(readTok, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "search_meetings", arguments: { query: "checklist" } },
      })).json()) as any).result.content[0].text,
    );
    expect(sm.meetings).toHaveLength(1);
    expect(sm.meetings[0].matches.some((m: any) => m.source === "transcript")).toBe(true);

    // get_meeting & get_transcript pagination
    const gm = JSON.parse(
      ((await (await mcpCall(readTok, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "get_meeting", arguments: { meetingId: a.meetingId } },
      })).json()) as any).result.content[0].text,
    );
    expect(gm.speakers.find((s: any) => s.name === "Alice")?.isMe).toBe(true);

    const gt = JSON.parse(
      ((await (await mcpCall(readTok, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "get_transcript", arguments: { meetingId: a.meetingId, limit: 1, offset: 0 } },
      })).json()) as any).result.content[0].text,
    );
    expect(gt.returnedSegments).toBe(1);
    expect(gt.nextOffset).toBe(1);

    // get_summary & list_action_items
    const gs = JSON.parse(
      ((await (await mcpCall(readTok, {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "get_summary", arguments: { meetingId: a.meetingId } },
      })).json()) as any).result.content[0].text,
    );
    expect(gs.actionItems).toHaveLength(2);

    const lai = JSON.parse(
      ((await (await mcpCall(readTok, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "list_action_items", arguments: { onlyMine: true } },
      })).json()) as any).result.content[0].text,
    );
    expect(lai.meetings[0].items).toHaveLength(1);
    expect(lai.meetings[0].items[0].owner).toBe("Alice");

    // read token blocked from export_action_items_to_todoist
    const writeBlockedRes = await mcpCall(readTok, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "export_action_items_to_todoist", arguments: { meetingId: a.meetingId } },
    });
    expect(writeBlockedRes.status).toBe(200);
    const writeBlocked = ((await writeBlockedRes.json()) as any).result;
    expect(writeBlocked.isError).toBe(true);

    // dryRun + real export with read_write token
    const dry = JSON.parse(
      ((await (await mcpCall(rwTok, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "export_action_items_to_todoist", arguments: { meetingId: a.meetingId, dryRun: true } },
      })).json()) as any).result.content[0].text,
    );
    expect(dry.itemsToImport).toHaveLength(1);
    expect(mcpTodoistCreated).toHaveLength(0);

    const exported = JSON.parse(
      ((await (await mcpCall(rwTok, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "export_action_items_to_todoist", arguments: { meetingId: a.meetingId } },
      })).json()) as any).result.content[0].text,
    );
    expect(exported.created).toHaveLength(1);
    expect(mcpTodoistCreated).toHaveLength(1);

    // Second export skips already imported items
    const exportedAgain = JSON.parse(
      ((await (await mcpCall(rwTok, {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "export_action_items_to_todoist", arguments: { meetingId: a.meetingId } },
      })).json()) as any).result.content[0].text,
    );
    expect(exportedAgain.created).toHaveLength(0);
    expect(exportedAgain.skippedAlreadyImported).toBe(1);
  });
});

describe("MCP traffic & rate limiting + admin controls", () => {
  test("enforces weighted RPM, daily quota, daily bytes, concurrency, global RPM, and admin kill switch", async () => {
    const admin = await adminClient();
    const alice = await memberClient("alice-mcp-rl");
    const bob = await memberClient("bob-mcp-rl");
    const aliceTok = ((await (await alice.post("/api/me/mcp-tokens", { name: "RL", scope: "read" })).json()) as any).token;
    const bobTok = ((await (await bob.post("/api/me/mcp-tokens", { name: "RL2", scope: "read" })).json()) as any).token;

    // 1) Weighted RPM limit (requestsPerMinute = 5): search_meetings costs 4 -> 2nd search triggers 429
    expect(
      (
        await admin.req("PUT", "/api/admin/mcp", {
          json: {
            enabled: true,
            requestsPerMinute: 5,
            requestsPerHour: 300,
            requestsPerDay: 100,
            maxBytesPerDayMb: 20,
            maxConcurrentPerUser: 2,
            globalRequestsPerMinute: 120,
            globalMaxConcurrent: 10,
            ipRequestsPerMinute: 100,
          },
        })
      ).status,
    ).toBe(200);

    const s1 = await mcpCall(aliceTok, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_meetings", arguments: { query: "test" } },
    });
    expect(s1.status).toBe(200);
    expect(s1.headers.get("x-ratelimit-limit")).toBe("5");

    const s2 = await mcpCall(aliceTok, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_meetings", arguments: { query: "test" } },
    });
    expect(s2.status).toBe(429);
    expect(Number(s2.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await s2.json()) as any).error.code).toBe(-32029);

    // Authenticated 429 recorded as mcp_rate_limited (0 points) and NOT ip-blocked
    const secEvents = (await (await admin.get("/api/admin/security/events?kind=mcp_rate_limited")).json()) as any;
    expect(secEvents.events.length).toBeGreaterThanOrEqual(1);

    // 2) Daily request quota (requestsPerDay = 3)
    resetMcpLimitersForTest();
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 100,
        requestsPerHour: 300,
        requestsPerDay: 3,
        maxBytesPerDayMb: 20,
        maxConcurrentPerUser: 2,
        globalRequestsPerMinute: 120,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 100,
      },
    });
    // Bob currently has 0 requests today
    for (let i = 0; i < 3; i++) {
      expect((await mcpCall(bobTok, { jsonrpc: "2.0", id: i + 10, method: "ping" })).status).toBe(200);
    }
    const dayBlocked = await mcpCall(bobTok, { jsonrpc: "2.0", id: 14, method: "ping" });
    expect(dayBlocked.status).toBe(429);

    // 3) Daily bandwidth cap (1 MB)
    const bobRow = db.query<{ id: string }, { u: string }>("SELECT id FROM users WHERE username = $u").get({ u: "bob-mcp-rl" })!;
    recordMcpUsage(bobRow.id, { requests: 0, costUnits: 0, bytesOut: 2 * 1024 * 1024, rateLimited: 0 });
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 100,
        requestsPerHour: 300,
        requestsPerDay: 1000,
        maxBytesPerDayMb: 1,
        maxConcurrentPerUser: 2,
        globalRequestsPerMinute: 120,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 100,
      },
    });
    expect((await mcpCall(bobTok, { jsonrpc: "2.0", id: 15, method: "ping" })).status).toBe(429);

    // 4) Concurrency cap (maxConcurrentPerUser = 1)
    resetMcpLimitersForTest();
    const aliceRow = db.query<{ id: string }, { u: string }>("SELECT id FROM users WHERE username = $u").get({ u: "alice-mcp-rl" })!;
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 100,
        requestsPerHour: 300,
        requestsPerDay: 1000,
        maxBytesPerDayMb: 20,
        maxConcurrentPerUser: 1,
        globalRequestsPerMinute: 120,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 100,
      },
    });
    const held = acquireConcurrency(aliceRow.id, 1, 10);
    expect(held.ok).toBe(true);
    const concRes = await mcpCall(aliceTok, { jsonrpc: "2.0", id: 16, method: "ping" });
    expect(concRes.status).toBe(429);
    if (held.ok) held.release();

    // 5) Global RPM limit across users (globalRequestsPerMinute = 2)
    resetMcpLimitersForTest();
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 100,
        requestsPerHour: 300,
        requestsPerDay: 1000,
        maxBytesPerDayMb: 20,
        maxConcurrentPerUser: 2,
        globalRequestsPerMinute: 2,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 100,
      },
    });
    expect((await mcpCall(aliceTok, { jsonrpc: "2.0", id: 17, method: "ping" })).status).toBe(200);
    expect((await mcpCall(aliceTok, { jsonrpc: "2.0", id: 18, method: "ping" })).status).toBe(200);
    // Different user blocked by global RPM
    const carol = await memberClient("carol-mcp-rl");
    const carolTok = ((await (await carol.post("/api/me/mcp-tokens", { name: "RL3", scope: "read" })).json()) as any).token;
    expect((await mcpCall(carolTok, { jsonrpc: "2.0", id: 19, method: "ping" })).status).toBe(429);

    // 6) Admin stats and kill-switch
    const adminState = (await (await admin.get("/api/admin/mcp")).json()) as any;
    expect(adminState.stats.requests).toBeGreaterThanOrEqual(5);
    expect(adminState.stats.activeTokens).toBeGreaterThanOrEqual(3);

    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        ...adminState.settings,
        enabled: false,
      },
    });
    expect((await mcpCall(aliceTok, { jsonrpc: "2.0", id: 20, method: "ping" })).status).toBe(503);

    // Invalid token logs mcp_auth
    await admin.del("/api/admin/mcp");
    expect((await mcpCall("mmm_definitely_wrong_token_123456", { jsonrpc: "2.0", id: 21, method: "ping" })).status).toBe(401);
    const authEvents = (await (await admin.get("/api/admin/security/events?kind=mcp_auth")).json()) as any;
    expect(authEvents.events.length).toBeGreaterThanOrEqual(1);
  });

  test("revokes MCP tokens on password change & admin disable and rejects unverified accounts", async () => {
    const u1 = await memberClient("mcp-pw-user");
    const tok1 = ((await (await u1.post("/api/me/mcp-tokens", { name: "pw", scope: "read" })).json()) as any).token;
    expect((await mcpCall(tok1, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);

    // Changing password revokes active MCP tokens
    expect((await u1.post("/api/me/password", { current: "member password 123", next: "NewStrongPass456!" })).status).toBe(200);
    expect((await mcpCall(tok1, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);

    // Admin disabling a user revokes active MCP tokens
    const u2 = await memberClient("mcp-disable-user");
    const u2Row = db.query<{ id: string }, { u: string }>("SELECT id FROM users WHERE username = $u").get({ u: "mcp-disable-user" })!;
    const tok2 = ((await (await u2.post("/api/me/mcp-tokens", { name: "dis", scope: "read" })).json()) as any).token;
    expect((await mcpCall(tok2, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(200);

    const admin = await adminClient();
    expect((await admin.req("PATCH", `/api/admin/users/${u2Row.id}`, { json: { disabled: true } })).status).toBe(200);
    expect((await mcpCall(tok2, { jsonrpc: "2.0", id: 4, method: "ping" })).status).toBe(401);

    // Unverified prepaid account with email_verified_at NULL is rejected by resolveMcpToken
    const u3 = await memberClient("mcp-unverified-user");
    const u3Prev = db
      .query<{ billing: string; email: string | null; email_verified_at: number | null }, { u: string }>(
        "SELECT billing, email, email_verified_at FROM users WHERE username = $u",
      )
      .get({ u: "mcp-unverified-user" })!;
    const tok3 = ((await (await u3.post("/api/me/mcp-tokens", { name: "unv", scope: "read" })).json()) as any).token;
    expect((await mcpCall(tok3, { jsonrpc: "2.0", id: 5, method: "ping" })).status).toBe(200);
    try {
      db.query("UPDATE users SET billing = 'prepaid', email = $e, email_verified_at = NULL WHERE username = $u").run({
        e: "unverified-mcp@example.com",
        u: "mcp-unverified-user",
      });
      expect((await mcpCall(tok3, { jsonrpc: "2.0", id: 6, method: "ping" })).status).toBe(401);
    } finally {
      db.query("UPDATE users SET billing = $b, email = $e, email_verified_at = $v WHERE username = $u").run({
        b: u3Prev.billing,
        e: u3Prev.email,
        v: u3Prev.email_verified_at,
        u: "mcp-unverified-user",
      });
    }
  });

  test("enforces strict Origin/Host checks, non-standard ports, DNS rebinding guard, and trusted /api/me/mcp-tokens endpoint", async () => {
    const user = await memberClient("mcp-origin-user");
    const tok = ((await (await user.post("/api/me/mcp-tokens", { name: "ori", scope: "read" })).json()) as any).token;

    // 1) Empty PUBLIC_URL & ALLOWED_HOSTS -> /api/me/mcp-tokens returns endpoint: null regardless of Host
    const noUrlRes = await user.req("GET", "/api/me/mcp-tokens", { headers: { host: "evil.example" } });
    expect(noUrlRes.status).toBe(200);
    expect(((await noUrlRes.json()) as any).endpoint).toBeNull();

    // 2) Non-standard port works when PUBLIC_URL is unset
    const portOk = await mcpCall(
      tok,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { origin: "http://127.0.0.1:8787" },
      "http://127.0.0.1:8787/mcp",
    );
    expect(portOk.status).toBe(200);

    // 3) Loopback peer with spoofed non-loopback Host is rejected (DNS rebinding guard)
    const rebindRes = await mcpCall(
      tok,
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { host: "attacker.example" },
      "http://attacker.example/mcp",
      "127.0.0.1",
    );
    expect(rebindRes.status).toBe(403);

    // 4) Configured PUBLIC_URL rejects scheme downgrade and returns trusted endpoint
    const prevPublicUrl = config.publicUrl;
    try {
      (config as any).publicUrl = "https://minutes.example.com";
      const dowgrade = await mcpCall(
        tok,
        { jsonrpc: "2.0", id: 3, method: "ping" },
        { origin: "http://minutes.example.com", host: "minutes.example.com" },
        "https://minutes.example.com/mcp",
      );
      expect(dowgrade.status).toBe(403);

      const exact = await mcpCall(
        tok,
        { jsonrpc: "2.0", id: 4, method: "ping" },
        { origin: "https://minutes.example.com", host: "minutes.example.com" },
        "https://minutes.example.com/mcp",
      );
      expect(exact.status).toBe(200);

      const withUrlRes = await user.req("GET", "/api/me/mcp-tokens", { headers: { host: "evil.example" } });
      expect(((await withUrlRes.json()) as any).endpoint).toBe("https://minutes.example.com/mcp");
    } finally {
      (config as any).publicUrl = prevPublicUrl;
    }
  });

  test("validates JSON-RPC id/params, charges invalid 400s to RPM, caps 64 KB responses (CJK + double-escape), and prevents prototype cost bypass", async () => {
    expect(operationCost("tools/call", "constructor")).toBe(1);
    expect(operationCost("tools/call", "toString")).toBe(1);

    const user = await memberClient("mcp-cap-user");
    const tok = ((await (await user.post("/api/me/mcp-tokens", { name: "cap", scope: "read" })).json()) as any).token;

    // 1) Oversized rpc.id (> 256 bytes) rejected without reflecting id; array params rejected
    const hugeId = "x".repeat(400);
    const badIdRes = await mcpCall(tok, { jsonrpc: "2.0", id: hugeId, method: "ping" });
    expect(badIdRes.status).toBe(400);
    const badIdBody = (await badIdRes.json()) as any;
    expect(badIdBody.id).toBeNull();

    const badParamsRes = await mcpCall(tok, { jsonrpc: "2.0", id: 9, method: "ping", params: [] });
    expect(badParamsRes.status).toBe(400);
    expect(((await badParamsRes.json()) as any).id).toBe(9);

    // 2) Repeated invalid JSON-RPC 400s count toward RPM and trigger 429
    const admin = await adminClient();
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 3,
        requestsPerHour: 100,
        requestsPerDay: 1000,
        maxBytesPerDayMb: 20,
        maxConcurrentPerUser: 4,
        globalRequestsPerMinute: 100,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 100,
      },
    });
    resetMcpLimitersForTest();
    expect((await mcpCall(tok, "{not json")).status).toBe(400);
    expect((await mcpCall(tok, "{not json")).status).toBe(400);
    expect((await mcpCall(tok, "{not json")).status).toBe(400);
    expect((await mcpCall(tok, "{not json")).status).toBe(429);

    // 3) Double JSON escaping & multibyte CJK summary stay <= 64 KB outer response
    await admin.del("/api/admin/mcp");
    resetMcpLimitersForTest();
    const quoteHeavy = await seedMeeting(
      user,
      "Quote & CJK cap",
      [{ start: 0, end: 5, speaker: "S1", text: "討論關鍵字 test" }],
      '"'.repeat(45_000),
    );
    const cjkHeavy = await seedMeeting(
      user,
      "CJK cap",
      [{ start: 0, end: 5, speaker: "S1", text: "中文摘要" }],
      "會議記錄內容測試".repeat(15_000),
    );
    // Also seed a multi-segment + multi-summary meeting to exercise EXISTS search_meetings
    const searchTarget = await seedMeeting(
      user,
      "Searchable EXISTS Meeting",
      [
        { start: 0, end: 3, speaker: "S1", text: "first segment mention needle" },
        { start: 4, end: 7, speaker: "S1", text: "second segment mention needle" },
      ],
      "summary one needle",
    );
    db.query(
      `INSERT INTO summaries (id, meeting_id, created_by, template_id, template_name, prompt, output_language, status, content, created_at, finished_at)
       SELECT 'sum_extra_1', id, owner_id, 'builtin-minutes', 'Second', 'p', 'zh-TW', 'done', 'summary two needle', created_at + 1, created_at + 1
       FROM meetings WHERE id = $m`,
    ).run({ m: searchTarget.meetingId });

    for (const meetingId of [quoteHeavy.meetingId, cjkHeavy.meetingId]) {
      const res = await mcpCall(tok, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "get_summary", arguments: { meetingId } },
      });
      expect(res.status).toBe(200);
      const rawText = await res.text();
      expect(Buffer.byteLength(rawText, "utf8")).toBeLessThanOrEqual(65_536);
      const parsed = JSON.parse(rawText);
      const inner = JSON.parse(parsed.result.content[0].text);
      expect(inner.truncated).toBe(true);
    }

    const searchRes = await mcpCall(tok, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "search_meetings", arguments: { query: "needle" } },
    });
    expect(searchRes.status).toBe(200);
    const searchInner = JSON.parse(((await searchRes.json()) as any).result.content[0].text);
    const hits = searchInner.meetings.filter((m: any) => m.id === searchTarget.meetingId);
    expect(hits).toHaveLength(1);
    expect(hits[0].matches.length).toBeGreaterThanOrEqual(2);
  });

  test("bounds rate-limiter map keys (LRU), normalizes IPv6 /64, and avoids false auto-blocks in securityWatch", async () => {
    const rl = new RateLimiter(5, 60_000, 10, 10_000);
    const win = new WeightedSlidingWindow(60_000, 10, 10_000);
    for (let i = 0; i < 30; i++) {
      rl.hit(`203.0.113.${i}`);
      win.hit(`k-${i}`, 1);
    }
    expect(win.keyCount()).toBeLessThanOrEqual(10);
    expect(rateLimitIpKey("2001:db8:1:2::1")).toBe(rateLimitIpKey("2001:db8:1:2::abcd"));

    const user = await memberClient("mcp-secwatch-user");
    const tok = ((await (await user.post("/api/me/mcp-tokens", { name: "sw", scope: "read" })).json()) as any).token;

    // 1) Cross-origin CSRF 403s do NOT auto-block the IP
    const csrfIp = "198.51.100.41";
    for (let i = 0; i < 35; i++) {
      const r = await mcpCall(tok, { jsonrpc: "2.0", id: i, method: "ping" }, { origin: "https://evil.example" }, "http://mm.test/mcp", csrfIp);
      expect(r.status).toBe(403);
    }
    expect(isBlocked(csrfIp)).toBe(false);

    // 2) ipWindow 429s do NOT auto-block the IP
    const admin = await adminClient();
    await admin.req("PUT", "/api/admin/mcp", {
      json: {
        enabled: true,
        requestsPerMinute: 100,
        requestsPerHour: 300,
        requestsPerDay: 1000,
        maxBytesPerDayMb: 20,
        maxConcurrentPerUser: 4,
        globalRequestsPerMinute: 200,
        globalMaxConcurrent: 10,
        ipRequestsPerMinute: 2,
      },
    });
    const floodIp = "198.51.100.42";
    for (let i = 0; i < 40; i++) {
      await mcpCall(tok, { jsonrpc: "2.0", id: i, method: "ping" }, {}, "http://mm.test/mcp", floodIp);
    }
    expect(isBlocked(floodIp)).toBe(false);

    // 3) 15 invalid MCP token calls do NOT ban IP before the 20-try auth-fail limiter
    await admin.del("/api/admin/mcp");
    mcpAuthFailIpLimiter.reset(rateLimitIpKey("198.51.100.43"));
    const authIp = "198.51.100.43";
    for (let i = 0; i < 15; i++) {
      const r = await mcpCall("mmm_bad_token_for_secwatch_test", { jsonrpc: "2.0", id: i, method: "ping" }, {}, "http://mm.test/mcp", authIp);
      expect(r.status).toBe(401);
    }
    expect(isBlocked(authIp)).toBe(false);
  });
});
