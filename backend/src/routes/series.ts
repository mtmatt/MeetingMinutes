import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/middleware";
import { RateLimiter } from "../auth/ratelimit";
import { db, now } from "../db";
import { httpError, newId, sha256 } from "../lib/util";
import { CreditsError, createLlmHold, insufficient, releaseLlmHold, tokensHold } from "../services/credits";
import { getOwnedMeeting } from "../services/meetings";
import {
  MAX_SERIES_PER_USER,
  assignMeetingToSeries,
  createSeries,
  deleteSeries,
  generateSeriesBriefing,
  getOwnedSeries,
  listSeries,
  seriesDetail,
  seriesSummary,
  syncMeetingToSeries,
  updateSeries,
} from "../services/series";
import { completeTodoistTask, TodoistError } from "../services/todoist";
import type { AppEnv, MeetingRow, SeriesCommitmentRow, SeriesDecisionRow, SeriesRow } from "../types";
import { SMALL_JSON_LIMIT_BYTES, body } from "./validate";

export const seriesRoutes = new Hono<AppEnv>();
seriesRoutes.use(requireUser);

const seriesLlmLimiter = new RateLimiter(12, 15 * 60_000);
const seriesWriteLimiter = new RateLimiter(60, 15 * 60_000);
const MAX_COMMITMENTS_PER_SERIES = 500;

function ownedSeries(userId: string, id: string): SeriesRow {
  const s = getOwnedSeries(id, userId);
  if (!s) httpError(404, "Series not found.", "not_found");
  return s;
}

const createSchema = z.object({
  name: z.string().trim().min(1, "Give the series a name.").max(100),
  description: z.string().trim().max(500).default(""),
  defaultPresetId: z.string().max(64).nullable().optional(),
  glossaryId: z.string().max(64).nullable().optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  defaultPresetId: z.string().max(64).nullable().optional(),
  glossaryId: z.string().max(64).nullable().optional(),
});

function validateLinks(userId: string, presetId?: string | null, glossaryId?: string | null) {
  if (presetId) {
    const ok = db
      .query<{ id: string }, { id: string; u: string }>("SELECT id FROM transcribe_presets WHERE id = $id AND owner_id = $u")
      .get({ id: presetId, u: userId });
    if (!ok) httpError(422, "Unknown preset.", "invalid_input");
  }
  if (glossaryId) {
    const ok = db
      .query<{ id: string }, { id: string; u: string }>("SELECT id FROM glossaries WHERE id = $id AND owner_id = $u")
      .get({ id: glossaryId, u: userId });
    if (!ok) httpError(422, "Unknown glossary.", "invalid_input");
  }
}

seriesRoutes.get("/", (c) => {
  return c.json({ series: listSeries(c.get("user").id) });
});

seriesRoutes.post("/", async (c) => {
  const user = c.get("user");
  const v = await body(c, createSchema, SMALL_JSON_LIMIT_BYTES);
  const count = db.query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM series WHERE owner_id = $u").get({ u: user.id })?.n ?? 0;
  if (count >= MAX_SERIES_PER_USER) httpError(409, `You can keep at most ${MAX_SERIES_PER_USER} series.`, "limit");
  validateLinks(user.id, v.defaultPresetId, v.glossaryId);
  const s = createSeries(user.id, v);
  return c.json({ series: seriesSummary(s) }, 201);
});

seriesRoutes.get("/:id", (c) => {
  const s = ownedSeries(c.get("user").id, c.req.param("id"));
  return c.json({ series: seriesDetail(s) });
});

seriesRoutes.patch("/:id", async (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const v = await body(c, updateSchema, SMALL_JSON_LIMIT_BYTES);
  validateLinks(user.id, v.defaultPresetId, v.glossaryId);
  const updated = updateSeries(s, v);
  return c.json({ series: seriesDetail(updated) });
});

seriesRoutes.delete("/:id", (c) => {
  const s = ownedSeries(c.get("user").id, c.req.param("id"));
  deleteSeries(s);
  return c.json({ ok: true });
});

seriesRoutes.post("/:id/meetings", async (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const v = await body(
    c,
    z.object({
      meetingId: z.string().min(1).max(64),
      attach: z.boolean().default(true),
      sync: z.boolean().default(true),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  const m = getOwnedMeeting(v.meetingId, user.id);
  if (!m) httpError(404, "Meeting not found.", "not_found");
  assignMeetingToSeries(m, v.attach ? s.id : null);
  let synced = null;
  if (v.attach && v.sync && m.status === "ready") {
    const refreshed = getOwnedMeeting(m.id, user.id)!;
    synced = await syncMeetingToSeries(refreshed, { useLlm: false });
  }
  return c.json({ series: seriesDetail(ownedSeries(user.id, s.id)), synced });
});

seriesRoutes.post("/:id/sync", async (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const v = await body(
    c,
    z
      .object({
        meetingId: z.string().min(1).max(64).optional(),
        useLlm: z.boolean().default(true),
        autoCompleteTodoist: z.boolean().default(false),
      })
      .default({ useLlm: true, autoCompleteTodoist: false }),
    SMALL_JSON_LIMIT_BYTES,
  );
  const target: MeetingRow | null = v.meetingId
    ? db
        .query<MeetingRow, { id: string; s: string; u: string }>(
          "SELECT * FROM meetings WHERE id = $id AND series_id = $s AND owner_id = $u",
        )
        .get({ id: v.meetingId, s: s.id, u: user.id })
    : db
        .query<MeetingRow, { s: string; u: string }>(
          `SELECT * FROM meetings WHERE series_id = $s AND owner_id = $u AND status = 'ready'
           ORDER BY COALESCE(occurred_at, created_at) DESC LIMIT 1`,
        )
        .get({ s: s.id, u: user.id });
  if (!target) httpError(404, "No ready meeting found in this series to sync.", "not_found");
  let holdId: string | null = null;
  if (v.useLlm) {
    const retry = seriesLlmLimiter.check(user.id);
    if (retry > 0) httpError(429, "Too many series sync requests. Try again shortly.", "rate_limited", { retryAfter: retry });
    try {
      const hold = tokensHold(user, 6000, 1500);
      holdId = createLlmHold(user.id, hold);
    } catch (e) {
      if (e instanceof CreditsError) insufficient(e, "summary");
      throw e;
    }
    seriesLlmLimiter.hit(user.id);
  }
  try {
    const result = await syncMeetingToSeries(target, {
      useLlm: v.useLlm,
      autoCompleteTodoist: v.autoCompleteTodoist,
    });
    return c.json({ result, series: seriesDetail(ownedSeries(user.id, s.id)) });
  } finally {
    releaseLlmHold(holdId);
  }
});

seriesRoutes.post("/:id/commitments", async (c) => {
  const user = c.get("user");
  const retry = seriesWriteLimiter.check(user.id);
  if (retry > 0) httpError(429, "Too many commitment updates. Try again shortly.", "rate_limited", { retryAfter: retry });
  const s = ownedSeries(user.id, c.req.param("id"));
  const existingCount =
    db.query<{ n: number }, { s: string }>("SELECT COUNT(*) AS n FROM series_commitments WHERE series_id = $s").get({ s: s.id })?.n ?? 0;
  if (existingCount >= MAX_COMMITMENTS_PER_SERIES) {
    httpError(409, `A series can hold at most ${MAX_COMMITMENTS_PER_SERIES} commitments.`, "limit_reached");
  }
  seriesWriteLimiter.hit(user.id);
  const v = await body(
    c,
    z.object({
      task: z.string().trim().min(1).max(500),
      assignee: z.string().trim().max(80).nullable().optional(),
      due: z.string().trim().max(120).nullable().optional(),
      notes: z.string().trim().max(500).nullable().optional(),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  const id = newId(12);
  const t = now();
  const hash = sha256(`${(v.assignee ?? "").toLowerCase()}|${v.task.toLowerCase()}|${id}`).slice(0, 16);
  db.query(
    `INSERT INTO series_commitments (id, series_id, owner_id, item_hash, assignee, task, due, notes, status, created_at, updated_at)
     VALUES ($id, $s, $u, $h, $assignee, $task, $due, $notes, 'open', $t, $t)`,
  ).run({
    id,
    s: s.id,
    u: user.id,
    h: hash,
    assignee: v.assignee ?? null,
    task: v.task,
    due: v.due ?? null,
    notes: v.notes ?? null,
    t,
  });
  return c.json({ series: seriesDetail(ownedSeries(user.id, s.id)) }, 201);
});

seriesRoutes.patch("/:id/commitments/:cid", async (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const row = db
    .query<SeriesCommitmentRow, { id: string; s: string }>("SELECT * FROM series_commitments WHERE id = $id AND series_id = $s")
    .get({ id: c.req.param("cid"), s: s.id });
  if (!row) httpError(404, "Commitment not found.", "not_found");
  const v = await body(
    c,
    z.object({
      status: z.enum(["open", "done", "slipped", "dismissed"]).optional(),
      assignee: z.string().trim().max(80).nullable().optional(),
      due: z.string().trim().max(120).nullable().optional(),
      syncTodoist: z.boolean().default(false),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  const nextStatus = v.status ?? row.status;
  db.query(
    `UPDATE series_commitments SET status = $st, assignee = $a, due = $due, updated_at = $t WHERE id = $id`,
  ).run({
    id: row.id,
    st: nextStatus,
    a: v.assignee !== undefined ? v.assignee : row.assignee,
    due: v.due !== undefined ? v.due : row.due,
    t: now(),
  });

  let todoistSynced = false;
  let todoistError: string | null = null;
  if (v.syncTodoist && nextStatus === "done" && row.todoist_task_id && user.todoist_token_enc) {
    try {
      await completeTodoistTask(user, row.todoist_task_id);
      todoistSynced = true;
    } catch (e) {
      todoistError = e instanceof TodoistError ? e.message : "Could not complete Todoist task.";
    }
  }
  return c.json({ series: seriesDetail(ownedSeries(user.id, s.id)), todoistSynced, todoistError });
});

seriesRoutes.delete("/:id/commitments/:cid", (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const res = db
    .query("DELETE FROM series_commitments WHERE id = $id AND series_id = $s")
    .run({ id: c.req.param("cid"), s: s.id });
  if (res.changes === 0) httpError(404, "Commitment not found.", "not_found");
  return c.json({ series: seriesDetail(ownedSeries(user.id, s.id)) });
});

seriesRoutes.patch("/:id/decisions/:did", async (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const row = db
    .query<SeriesDecisionRow, { id: string; s: string }>("SELECT * FROM series_decisions WHERE id = $id AND series_id = $s")
    .get({ id: c.req.param("did"), s: s.id });
  if (!row) httpError(404, "Decision not found.", "not_found");
  const v = await body(
    c,
    z.object({
      status: z.enum(["active", "superseded", "reverted"]),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  db.query("UPDATE series_decisions SET status = $st, updated_at = $t WHERE id = $id").run({
    id: row.id,
    st: v.status,
    t: now(),
  });
  return c.json({ series: seriesDetail(ownedSeries(user.id, s.id)) });
});

seriesRoutes.post("/:id/briefing", async (c) => {
  const user = c.get("user");
  const s = ownedSeries(user.id, c.req.param("id"));
  const retry = seriesLlmLimiter.check(user.id);
  if (retry > 0) httpError(429, "Too many briefing requests. Try again shortly.", "rate_limited", { retryAfter: retry });
  let holdId: string | null = null;
  try {
    const hold = tokensHold(user, 4000, 1500);
    holdId = createLlmHold(user.id, hold);
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "summary");
    throw e;
  }
  seriesLlmLimiter.hit(user.id);
  try {
    const briefing = await generateSeriesBriefing(s, user);
    const fresh = getOwnedSeries(s.id, user.id);
    if (!fresh) httpError(404, "Series not found.", "not_found");
    return c.json({
      briefing: {
        id: briefing.id,
        seriesId: briefing.series_id,
        content: briefing.content,
        model: briefing.model,
        createdAt: briefing.created_at,
      },
      series: seriesDetail(fresh),
    });
  } finally {
    releaseLlmHold(holdId);
  }
});
