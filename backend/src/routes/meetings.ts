import { Hono } from "hono";
import { CreditsError, availableCredits, createLlmHold, insufficient, rates, releaseLlmHold, requireSummaryCredits, requireTranscriptionCredits, summaryEstimate, tokensHold } from "../services/credits";
import { activeRefinement, enqueueRefinement, refineAvailable, reviewRefinement, undoRefinement } from "../services/refine";
import { estimateTokens } from "../services/localSummary";
import { existsSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { trustedOrigin } from "../auth/accounts";
import { requireUser } from "../auth/middleware";
import { RateLimiter } from "../auth/ratelimit";
import { db, now } from "../db";
import { formatClock, httpError, newId, shortId } from "../lib/util";
import { publish } from "../services/events";
import {
  AUDIO_EXTENSIONS,
  DEFAULT_OPTIONS,
  PEAKS_FILE,
  PLAYBACK_FILE,
  VIDEO_EXTENSIONS,
  deleteMeeting,
  enqueueTranscription,
  ensureMeetingDir,
  getOwnedMeeting,
  mediaTypeFor,
  meetingDetail,
  meetingDir,
  meetingOptions,
  meetingSummary,
  MAX_PENDING_UPLOADS,
  originalPath,
  pendingUploads,
  touchMeeting,
} from "../services/meetings";
import { currentSpeakerNames, parseNameMap, reconcileSpeakerNames, renameSpeaker } from "../services/speakerNames";
import { effectiveMeetingNames, extractActionItems } from "../services/actionItems";
import { TodoistError, importActionItemsToTodoist, listImportedItems, resolveDueDate, saveTodoistProject } from "../services/todoist";
import { enqueueVoiceprint, recognitionEnabled, speakerNamed, speakerVoiceAction } from "../services/voices";
import { cancelSummary, chargeCanceledRunningSummary, enqueueSummary, renderTranscript, summaryInputTokens, summaryPublic } from "../services/summarizer";
import { getTemplateFor } from "../services/templates";
import type { AppEnv, MeetingRow, SegmentRow, SpeakerRow, SummaryRow, TranscribeOptions } from "../types";
import { JSON_LIMIT_BYTES, TEXT_JSON_LIMIT_BYTES, body, readBytes } from "./validate";
import { serveFile } from "../lib/serveFile";
import { HTTPException } from "hono/http-exception";
import { SLIDE_LIMITS, SlideError, addSlide, deleteSlide, getSlide, listSlides, slidePath, slidePublic } from "../services/slides";
import { alignSpeakerHints, extractSlideVocabulary, recordSegmentDiffCorrection, saveSpeakerHints, slideVocabularyEstimatedTokens } from "../services/flywheel";
import { abortAndChargeHighlights, activeHighlightReel, deleteHighlightReel, enqueueHighlightReel, getHighlightReel, highlightEstimatedTokens, highlightPublic, listHighlightReels, updateHighlightClips } from "../services/highlights";
import { listPipelineRuns, pipelineInputSchema, preparePipelineForStore, runMeetingPipeline } from "../services/pipelines";
import { assignMeetingToSeries, getOwnedSeries, syncMeetingToSeries } from "../services/series";
import { abortAndChargeStudyGuides, activeStudyGuide, buildAnkiApkg, buildAnkiTsv, enqueueStudyGuide, latestStudyGuide, studyGuideEstimatedTokens, studyGuidePublic } from "../services/studyGuide";
import { parseJson } from "../lib/util";
import type { PipelineConfig } from "../types";

export const meetingRoutes = new Hono<AppEnv>();
meetingRoutes.use(requireUser);

const retranscribeLimiter = new RateLimiter(20, 60 * 60_000);
const cancelActiveLimiter = new RateLimiter(15, 15 * 60_000);
const actionItemsLimiter = new RateLimiter(60, 60_000);
const todoistImportLimiter = new RateLimiter(20, 15 * 60_000);
const aiStudioLimiter = new RateLimiter(12, 15 * 60_000);
const pipelineRunLimiter = new RateLimiter(10, 15 * 60_000);
const speakerHintsLimiter = new RateLimiter(30, 15 * 60_000);
const ankiExportLimiter = new RateLimiter(10, 60_000);

function checkActionLimit(limiter: RateLimiter, key: string, message: string) {
  const retry = limiter.check(key);
  if (retry > 0) httpError(429, message, "rate_limited", { retryAfter: retry });
  limiter.hit(key);
}

export const optionsSchema = z.object({
  language: z.string().trim().max(32).default("auto"),
  diarize: z.boolean().default(true),
  numSpeakers: z.number().int().min(1).max(32).nullable().default(null),
  minSpeakers: z.number().int().min(1).max(32).nullable().default(null),
  maxSpeakers: z.number().int().min(1).max(32).nullable().default(null),
  vocabulary: z.string().max(2000).default(""),
  script: z.enum(["zh-TW", "zh-CN", "none"]).default("zh-TW"),
  // Correct the transcript from the meeting's topic once it is transcribed (when the site offers it).
  refine: z.boolean().default(false),
  // Files exported from the meeting say who spoke. No default: left out, nothing is said of it
  // (a preset keeps none; a new recording takes the person's last choice; a re-transcription
  // keeps the meeting's).
  exportSpeakers: z.boolean().optional(),
});

/** The person's last choice of whether exports say who spoke: the next recording they add starts with it. */
function rememberExportSpeakers(userId: string, on: boolean) {
  db.query("UPDATE users SET export_speakers = $v WHERE id = $id AND export_speakers != $v").run({ id: userId, v: on ? 1 : 0 });
}

export const summaryRequestSchema = z.object({
  templateId: z.string().max(64).nullable().default(null),
  prompt: z.string().trim().min(1, "The prompt cannot be empty.").max(20000),
  outputLanguage: z.enum(["zh-TW", "en", "auto"]).default("zh-TW"),
  // Show the model the meeting's slides too (when it has any and the model reads pictures).
  slides: z.boolean().default(true),
});

/** Queued or running summaries one person may have at once (they share the API quota or the local GPU). */
const MAX_ACTIVE_SUMMARIES = 3;
/** The same for AI corrections of transcripts. */
const MAX_ACTIVE_REFINEMENTS = 2;

function owned(c: { get(k: "user"): { id: string } }, id: string): MeetingRow {
  const m = getOwnedMeeting(id, c.get("user").id);
  if (!m) httpError(404, "Meeting not found.", "not_found");
  return m;
}

function validateTemplate(userId: string, templateId: string | null) {
  if (templateId && !getTemplateFor(userId, templateId)) httpError(422, "Unknown template.", "invalid_input");
}

// ------------------------------------------------------------------ list

meetingRoutes.get("/", (c) => {
  const user = c.get("user");
  const q = (c.req.query("q") ?? "").trim();
  const rows = q
    ? db
        .query<MeetingRow, { u: string; q: string }>(
          `SELECT DISTINCT m.* FROM meetings m LEFT JOIN segments s ON s.meeting_id = m.id
           WHERE m.owner_id = $u AND (m.title LIKE $q ESCAPE '\\' OR s.text LIKE $q ESCAPE '\\')
           ORDER BY COALESCE(m.occurred_at, m.created_at) DESC LIMIT 500`,
        )
        .all({ u: user.id, q: `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%` })
    : db
        .query<MeetingRow, { u: string }>(
          "SELECT * FROM meetings WHERE owner_id = $u ORDER BY COALESCE(occurred_at, created_at) DESC LIMIT 500",
        )
        .all({ u: user.id });
  if (!q) return c.json({ meetings: rows.map(meetingSummary) });
  // For searches, show where the words were said.
  const needle = q.toLowerCase();
  const find = db.query<{ text: string; start_sec: number }, { m: string; q: string }>(
    "SELECT text, start_sec FROM segments WHERE meeting_id = $m AND text LIKE $q ESCAPE '\\' ORDER BY idx LIMIT 1",
  );
  const like = `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%`;
  return c.json({
    meetings: rows.map((m) => {
      const hit = find.get({ m: m.id, q: like });
      let match: { text: string; start: number } | null = null;
      if (hit) {
        const i = hit.text.toLowerCase().indexOf(needle);
        const from = Math.max(0, i - 40);
        const to = Math.min(hit.text.length, i + needle.length + 90);
        match = { text: (from > 0 ? "…" : "") + hit.text.slice(from, to) + (to < hit.text.length ? "…" : ""), start: hit.start_sec };
      }
      return { ...meetingSummary(m), match };
    }),
  });
});

// ---------------------------------------------------------------- create

meetingRoutes.post("/", async (c) => {
  const user = c.get("user");
  const input = await body(
    c,
    z.object({
      title: z.string().trim().min(1).max(200),
      occurredAt: z.number().int().positive().nullable().default(null),
      file: z.object({
        name: z.string().min(1).max(500),
        size: z.number().int().positive(),
        type: z.string().max(200).default(""),
      }),
      options: optionsSchema.default(DEFAULT_OPTIONS),
      summary: summaryRequestSchema.nullable().default(null),
      seriesId: z.string().max(64).nullable().optional(),
      presetId: z.string().max(64).nullable().optional(),
      pipeline: pipelineInputSchema.optional(),
      speakerHints: z
        .array(z.object({ at: z.number().min(0).max(7 * 24 * 3600), name: z.string().trim().min(1).max(60), confidence: z.number().min(0).max(1).optional() }))
        .max(1000)
        .optional(),
      // The length the browser read from the file, if it could: a prepaid account's points are checked before uploading.
      durationSec: z.number().positive().max(7 * 24 * 3600).nullable().default(null),
    }),
    TEXT_JSON_LIMIT_BYTES,
  );
  if (input.file.size > config.maxUploadBytes) {
    return c.json(
      {
        error: `File is larger than the ${Math.round(config.maxUploadBytes / 1024 / 1024)} MB limit.`,
        code: "too_large",
        size: input.file.size,
        limitBytes: config.maxUploadBytes,
      },
      413,
    );
  }
  const ext = (input.file.name.split(".").pop() ?? "").toLowerCase();
  const isVideo = VIDEO_EXTENSIONS.includes(ext);
  if (!isVideo && !AUDIO_EXTENSIONS.includes(ext)) {
    httpError(415, `Unsupported file type ".${ext}". Upload an audio or video file.`, "unsupported_type");
  }
  if (input.summary) validateTemplate(user.id, input.summary.templateId);
  if (input.seriesId && !getOwnedSeries(input.seriesId, user.id)) httpError(422, "Unknown series.", "invalid_input");
  // H2: if a preset was applied and the user did not re-type the webhook secret, carry over the preset's encrypted secret.
  let presetPipeline: PipelineConfig | null = null;
  if (input.presetId) {
    const pRow = db
      .query<{ pipeline: string | null }, { id: string; u: string }>(
        "SELECT pipeline FROM transcribe_presets WHERE id = $id AND owner_id = $u",
      )
      .get({ id: input.presetId, u: user.id });
    if (pRow?.pipeline) presetPipeline = parseJson<PipelineConfig | null>(pRow.pipeline, null);
  }
  const storedPipeline = input.pipeline ? preparePipelineForStore(user.id, input.pipeline, presetPipeline) : null;
  // Said with the recording, it is also the person's choice for next time; not said (an older
  // page, a script), the recording takes that choice and leaves it as it is.
  const opts: TranscribeOptions = { ...input.options, exportSpeakers: input.options.exportSpeakers ?? !!user.export_speakers };
  if (opts.minSpeakers && opts.maxSpeakers && opts.minSpeakers > opts.maxSpeakers) {
    httpError(422, "Minimum speakers cannot exceed maximum speakers.", "invalid_input");
  }

  requireTranscriptionCredits(user, input.durationSec);
  if (pendingUploads(user.id) >= MAX_PENDING_UPLOADS) {
    httpError(429, `You have ${MAX_PENDING_UPLOADS} uploads that did not finish. Resume or delete them in the library first.`, "too_many_uploads");
  }

  const id = shortId();
  const t = now();
  db.query(
    `INSERT INTO meetings (id, owner_id, title, occurred_at, status, media_name, media_mime, media_size, media_ext, has_video,
       options, auto_summary, declared_sec, series_id, pipeline, speaker_hints, created_at, updated_at)
     VALUES ($id, $u, $title, $occ, 'uploading', $name, $mime, $size, $ext, $video, $options, $auto, $declared, $seriesId, $pipeline, $hints, $t, $t)`,
  ).run({
    declared: input.durationSec,
    id,
    u: user.id,
    title: input.title,
    occ: input.occurredAt,
    name: input.file.name,
    mime: input.file.type || (isVideo ? "video/" : "audio/") + ext,
    size: input.file.size,
    ext,
    video: isVideo ? 1 : 0,
    options: JSON.stringify(opts),
    auto: input.summary ? JSON.stringify(input.summary) : null,
    seriesId: input.seriesId ?? null,
    pipeline: storedPipeline ? JSON.stringify(storedPipeline) : null,
    hints: input.speakerHints?.length ? JSON.stringify(input.speakerHints) : null,
    t,
  });
  ensureMeetingDir(id);
  if (input.options.exportSpeakers !== undefined) rememberExportSpeakers(user.id, input.options.exportSpeakers);
  const m = getOwnedMeeting(id, user.id)!;
  touchMeeting(m);
  return c.json({ meeting: meetingSummary(m), chunkSize: config.uploadChunkBytes }, 201);
});

// ---------------------------------------------------------------- upload

/**
 * Chunked, resumable upload. The client PUTs sequential chunks with the byte
 * offset it believes the server has; a mismatch returns 409 with the actual
 * offset so the client can resume. Chunks keep each request well under
 * typical reverse-proxy body limits.
 */
/**
 * Writes to one recording happen one at a time: a chunk sent twice (a retry
 * after a slow connection timed out, the same recording resumed in a second
 * tab) waits for the first to be written, then is answered against what has
 * arrived by then. Waiting rather than refusing, because the browser resends at
 * once on any 409: a refusal would have it send the whole chunk again and again
 * until the first write ended.
 */
const uploadLocks = new Map<string, Promise<void>>();

async function oneAtATime<T>(meetingId: string, fn: () => Promise<T> | T): Promise<T> {
  const before = uploadLocks.get(meetingId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = before.then(() => mine);
  uploadLocks.set(meetingId, tail);
  await before;
  try {
    return await fn();
  } finally {
    release();
    if (uploadLocks.get(meetingId) === tail) uploadLocks.delete(meetingId);
  }
}

meetingRoutes.put("/:id/upload", async (c) => {
  const m = owned(c, c.req.param("id"));
  if (m.status !== "uploading") httpError(409, "This meeting is not accepting uploads.", "not_uploading");
  const offset = Number(c.req.query("offset"));
  // Before reading the body: a chunk for the wrong place is not worth receiving.
  if (!Number.isSafeInteger(offset) || offset !== m.media_received) {
    return c.json({ error: "Offset mismatch.", code: "offset_mismatch", received: m.media_received }, 409);
  }
  // Chunks are bounded (UPLOAD_CHUNK_MB, enforced by Bun's maxRequestBodySize as
  // well), so one in memory is cheap. Read outside the lock: a slow sender
  // holds up no one else.
  let chunk: Uint8Array;
  try {
    chunk = await readBytes(c, config.uploadChunkBytes + 1024);
  } catch (e) {
    // Longer than a chunk can be: a transfer problem the client recovers from, not a file too large.
    if (e instanceof HTTPException && e.status === 413) {
      return c.json({ error: "Chunk does not match the declared file size.", code: "bad_chunk", received: m.media_received }, 400);
    }
    throw e;
  }
  if (chunk.byteLength === 0) httpError(400, "Empty chunk.", "bad_request");
  return oneAtATime(m.id, async () => {
    // What has arrived by now, after any write that went first.
    const cur = getOwnedMeeting(m.id, c.get("user").id);
    if (!cur || cur.status !== "uploading") httpError(409, "This meeting is not accepting uploads.", "not_uploading");
    if (offset !== cur.media_received) {
      return c.json({ error: "Offset mismatch.", code: "offset_mismatch", received: cur.media_received }, 409);
    }
    if (offset + chunk.byteLength > cur.media_size) {
      // A transfer problem, not an oversized file: the client can resume from `received`.
      return c.json({ error: "Chunk does not match the declared file size.", code: "bad_chunk", received: cur.media_received }, 400);
    }
    const fh = await open(originalPath(cur), offset === 0 ? "w" : "r+");
    try {
      await fh.write(chunk, 0, chunk.byteLength, offset);
      await fh.truncate(offset + chunk.byteLength);
    } finally {
      await fh.close();
    }
    const received = offset + chunk.byteLength;
    db.query("UPDATE meetings SET media_received = $r, progress = $p, updated_at = $t WHERE id = $id").run({
      id: cur.id,
      r: received,
      p: received / cur.media_size,
      t: now(),
    });
    return c.json({ received });
  });
});

meetingRoutes.post("/:id/upload/complete", async (c) => {
  const user = c.get("user");
  const id = owned(c, c.req.param("id")).id;
  // After any chunk still being written.
  return oneAtATime(id, async () => {
    const m = getOwnedMeeting(id, user.id)!;
    if (m.status !== "uploading") httpError(409, "Upload already completed.", "not_uploading");
    const path = originalPath(m);
    const size = existsSync(path) ? statSync(path).size : 0;
    if (size !== m.media_size || m.media_received !== m.media_size) {
      return c.json({ error: "Upload incomplete.", code: "incomplete", received: size }, 409);
    }
    // C1 & H2: verify and persist transcription credit hold synchronously BEFORE any async Vision LLM call
    // so concurrent requests cannot race against the same prepaid balance during the up-to-20s OCR wait.
    const hold = requireTranscriptionCredits(user, m.declared_sec, m.id);
    const txHoldId = createLlmHold(user.id, hold);
    try {
      // Flywheel: if slides were captured before upload completed, extract key technical terms
      // and inject them into the ASR vocabulary before queuing transcription (best effort, credit- & rate-checked).
      if (listSlides(m.id).length > 0 && aiStudioLimiter.check(user.id) <= 0) {
        const ocrEst = slideVocabularyEstimatedTokens(m.id);
        let ocrHoldId: string | null = null;
        let canOcr = true;
        try {
          const ocrHold = tokensHold(user, ocrEst.input, ocrEst.output);
          ocrHoldId = createLlmHold(user.id, ocrHold);
        } catch (e) {
          if (e instanceof CreditsError) canOcr = false;
          else throw e;
        }
        if (canOcr) {
          aiStudioLimiter.hit(user.id);
          try {
            await extractSlideVocabulary(m).catch(() => undefined);
          } finally {
            releaseLlmHold(ocrHoldId);
          }
        }
      }
      // M1: handle meeting deleted while slide extraction ran.
      const fresh = getOwnedMeeting(m.id, user.id);
      if (!fresh) httpError(404, "Meeting not found.", "not_found");
      // Swap transient hold for the durable jobs.hold atomically.
      db.transaction(() => {
        releaseLlmHold(txHoldId);
        enqueueTranscription(fresh, hold);
      })();
      return c.json({ meeting: meetingSummary(getOwnedMeeting(fresh.id, user.id)!) });
    } catch (e) {
      releaseLlmHold(txHoldId);
      throw e;
    }
  });
});

// ---------------------------------------------------------------- slides

/**
 * One picture of what was on screen, picked in the browser from the video or
 * the shared tab: a JPEG body, with the recording time it appeared at and the
 * browser's own id for it (so a picture sent again after a dropped connection
 * is stored once). Only while the recording is being uploaded.
 */
meetingRoutes.post("/:id/slides", async (c) => {
  const m = owned(c, c.req.param("id"));
  if (m.status !== "uploading") httpError(409, "Pictures can only be added while the recording is uploaded.", "not_uploading");
  const at = Number(c.req.query("at"));
  const key = c.req.query("key") ?? "";
  if (!Number.isFinite(at) || at < 0 || at > 7 * 24 * 3600) httpError(422, "Give the time the picture appeared at.", "invalid_input");
  if (!/^[\w-]{8,64}$/.test(key)) httpError(422, "Give the picture's id.", "invalid_input");
  const data = await readBytes(c, SLIDE_LIMITS.maxBytes);
  try {
    const slide = await addSlide(m.id, key, at, data);
    return c.json({ slide: slidePublic(slide) }, 201);
  } catch (e) {
    if (e instanceof SlideError) httpError(e.status, e.message, e.code);
    throw e;
  }
});

meetingRoutes.get("/:id/slides/:sid", (c) => {
  const m = owned(c, c.req.param("id"));
  const s = getSlide(m.id, c.req.param("sid"));
  if (!s) httpError(404, "Picture not found.", "not_found");
  const res = serveFile(c, slidePath(s), "image/jpeg");
  // A picture never changes once stored (a new one gets a new id).
  res.headers.set("Cache-Control", "private, max-age=31536000, immutable");
  return res;
});

meetingRoutes.delete("/:id/slides/:sid", async (c) => {
  const m = owned(c, c.req.param("id"));
  const s = getSlide(m.id, c.req.param("sid"));
  if (!s) httpError(404, "Picture not found.", "not_found");
  await deleteSlide(s);
  touchMeeting(m);
  return c.json({ ok: true });
});

/**
 * Several pictures at once: the repeats of the slide before them that the
 * browser found (a meeting window recorded with its cameras could keep the
 * same slide many times over). Pictures that are not this meeting's, or are
 * already gone, are left out of the count.
 */
meetingRoutes.post("/:id/slides/delete", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(c, z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(SLIDE_LIMITS.perMeeting) }));
  let deleted = 0;
  for (const sid of new Set(input.ids)) {
    const s = getSlide(m.id, sid);
    if (!s) continue;
    await deleteSlide(s);
    deleted++;
  }
  if (deleted) touchMeeting(m);
  return c.json({ deleted });
});

// ---------------------------------------------------------------- detail

meetingRoutes.get("/:id", (c) => c.json({ meeting: meetingDetail(owned(c, c.req.param("id"))) }));

meetingRoutes.patch("/:id", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(
    c,
    z.object({
      title: z.string().trim().min(1).max(200).optional(),
      occurredAt: z.number().int().positive().nullable().optional(),
      // Whether files exported from this meeting say who spoke (the Export menu's switch).
      exportSpeakers: z.boolean().optional(),
      // Per-meeting override for the owner's speaker name when filtering action items.
      mySpeakerName: z.string().trim().max(80).nullable().optional(),
      seriesId: z.string().max(64).nullable().optional(),
      pipeline: pipelineInputSchema.optional(),
    }),
  );
  if (input.seriesId !== undefined) {
    if (input.seriesId && !getOwnedSeries(input.seriesId, c.get("user").id)) httpError(422, "Unknown series.", "invalid_input");
    assignMeetingToSeries(m, input.seriesId);
  }
  if (input.pipeline !== undefined) {
    const prev = parseJson<PipelineConfig | null>(m.pipeline ?? null, null);
    const next = preparePipelineForStore(c.get("user").id, input.pipeline, prev);
    db.query("UPDATE meetings SET pipeline = $p, updated_at = $t WHERE id = $id").run({
      id: m.id,
      p: next ? JSON.stringify(next) : null,
      t: now(),
    });
  }
  if (input.exportSpeakers !== undefined) {
    // Only this one setting, in place: the others are whatever they are by now (a re-transcription may have just changed them).
    db.query("UPDATE meetings SET options = json_set(options, '$.exportSpeakers', json($v)) WHERE id = $id").run({
      id: m.id,
      v: input.exportSpeakers ? "true" : "false",
    });
    rememberExportSpeakers(c.get("user").id, input.exportSpeakers);
  }
  if (input.mySpeakerName !== undefined) {
    const clean = input.mySpeakerName?.trim() || "";
    if (clean) {
      db.query("UPDATE meetings SET options = json_set(options, '$.mySpeakerName', $v) WHERE id = $id").run({ id: m.id, v: clean });
    } else {
      db.query("UPDATE meetings SET options = json_remove(options, '$.mySpeakerName') WHERE id = $id").run({ id: m.id });
    }
  }
  db.query(
    `UPDATE meetings SET title = COALESCE($title, title),
       occurred_at = CASE WHEN $setOcc THEN $occ ELSE occurred_at END, updated_at = $t WHERE id = $id`,
  ).run({
    id: m.id,
    title: input.title ?? null,
    setOcc: input.occurredAt !== undefined ? 1 : 0,
    occ: input.occurredAt ?? null,
    t: now(),
  });
  const updated = getOwnedMeeting(m.id, c.get("user").id)!;
  // M4: attaching a ready meeting to a series from the meeting page populates the series ledger immediately.
  if (input.seriesId && updated.status === "ready") {
    await syncMeetingToSeries(updated, { useLlm: false }).catch(() => undefined);
  }
  touchMeeting(updated);
  return c.json({ meeting: meetingSummary(updated) });
});

meetingRoutes.delete("/:id", async (c) => {
  const m = owned(c, c.req.param("id"));
  const running = db
    .query<SummaryRow, { m: string }>("SELECT * FROM summaries WHERE meeting_id = $m AND status = 'running'")
    .all({ m: m.id });
  const activeJob = db
    .query<{ id: string }, { m: string }>("SELECT id FROM jobs WHERE meeting_id = $m AND status IN ('queued', 'running') LIMIT 1")
    .get({ m: m.id });
  const activeHl = db
    .query<{ id: string }, { m: string }>("SELECT id FROM highlight_reels WHERE meeting_id = $m AND status = 'running' LIMIT 1")
    .get({ m: m.id });
  const activeSg = db
    .query<{ id: string }, { m: string }>("SELECT id FROM study_guides WHERE meeting_id = $m AND status = 'running' LIMIT 1")
    .get({ m: m.id });
  if (running.length > 0 || activeJob || activeHl || activeSg) {
    checkActionLimit(cancelActiveLimiter, c.get("user").id, "Too many active cancellations in a short time. Try again later.");
  }
  for (const s of running) {
    chargeCanceledRunningSummary(m, s);
    cancelSummary(s.id);
  }
  abortAndChargeHighlights(m);
  abortAndChargeStudyGuides(m);
  await deleteMeeting(m);
  return c.json({ ok: true });
});

meetingRoutes.post("/:id/retranscribe", async (c) => {
  const m = owned(c, c.req.param("id"));
  if (m.status === "uploading") httpError(409, "The upload has not finished.", "not_ready");
  noMediaDeleted(m);
  checkActionLimit(retranscribeLimiter, c.get("user").id, "Too many re-transcriptions in an hour. Try again later.");
  const input = await body(c, z.object({ options: optionsSchema.optional(), resetSpeakerNames: z.boolean().default(false) }));
  // Transcribing again runs again, so it is paid for again; the length is known from the first time.
  const hold = requireTranscriptionCredits(c.get("user"), m.duration_sec ?? m.declared_sec, m.id);
  if (input.options) {
    // Whether exports name the speakers is not a matter of transcribing: unless said, it stays.
    const prevOpts = meetingOptions(m);
    const options: TranscribeOptions = {
      ...input.options,
      exportSpeakers: input.options.exportSpeakers ?? prevOpts.exportSpeakers,
      ...(prevOpts.mySpeakerName ? { mySpeakerName: prevOpts.mySpeakerName } : {}),
    };
    db.query("UPDATE meetings SET options = $o WHERE id = $id").run({ id: m.id, o: JSON.stringify(options) });
  }
  // Re-separating speakers relabels them: SPEAKER_00 may then be someone else,
  // so names given to the old labels must not carry over.
  // Their voice samples stay with the voice profiles, no longer tied to a speaker here.
  if (input.resetSpeakerNames) {
    db.transaction(() => {
      db.query("DELETE FROM speakers WHERE meeting_id = $m").run({ m: m.id });
      db.query("UPDATE voice_samples SET speaker_key = NULL WHERE meeting_id = $m").run({ m: m.id });
    })();
  }
  enqueueTranscription(m, hold);
  return c.json({ meeting: meetingSummary(getOwnedMeeting(m.id, c.get("user").id)!) });
});

// ------------------------------------------------------- AI correction

/** Correct the transcript from the meeting's topic with a hosted model (paid like a summary). */
meetingRoutes.post("/:id/refine", (c) => {
  const m = owned(c, c.req.param("id"));
  if (!refineAvailable()) httpError(409, "Transcript correction is not available on this site.", "refine_unavailable");
  if (m.status !== "ready") httpError(409, "The transcript is not ready yet.", "not_ready");
  if (activeRefinement(m.id)) httpError(409, "The transcript is already being corrected.", "refine_running");
  const active =
    db
      .query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM refinements WHERE created_by = $u AND status IN ('queued', 'running')")
      .get({ u: c.get("user").id })?.n ?? 0;
  if (active >= MAX_ACTIVE_REFINEMENTS) {
    httpError(429, `You already have ${active} transcripts being corrected. Wait for one to finish.`, "too_many_refinements");
  }
  try {
    enqueueRefinement(m, c.get("user"));
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "refine");
    throw e;
  }
  return c.json({ meeting: meetingDetail(getOwnedMeeting(m.id, c.get("user").id)!) });
});

/** Put the transcript back as it was before it was corrected. */
meetingRoutes.post("/:id/refine/undo", (c) => {
  const m = owned(c, c.req.param("id"));
  if (activeRefinement(m.id)) httpError(409, "The transcript is being corrected; wait for it to finish.", "refine_running");
  const restored = undoRefinement(m.id);
  return c.json({ restored, meeting: meetingDetail(getOwnedMeeting(m.id, c.get("user").id)!) });
});

/**
 * Decide on corrected sentences one at a time: keep the correction ("accept")
 * or put the sentence back as it was heard ("revert"). `all`: every corrected sentence.
 */
meetingRoutes.post("/:id/refine/review", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(
    c,
    z.union([
      z.object({ action: z.enum(["accept", "revert"]), segments: z.array(z.number().int().positive()).min(1).max(5000) }),
      z.object({ action: z.enum(["accept", "revert"]), all: z.literal(true) }),
    ]),
  );
  if (activeRefinement(m.id)) httpError(409, "The transcript is being corrected; wait for it to finish.", "refine_running");
  const ids =
    "all" in input
      ? db
          .query<{ id: number }, { m: string }>("SELECT id FROM segments WHERE meeting_id = $m AND original_text IS NOT NULL")
          .all({ m: m.id })
          .map((r) => r.id)
      : input.segments;
  const decided = reviewRefinement(m.id, ids, input.action);
  return c.json({ decided, meeting: meetingDetail(getOwnedMeeting(m.id, c.get("user").id)!) });
});

// ------------------------------------------------------------------ media

/** The recording was deleted under the retention period: the transcript stays, the media is gone for good. */
function noMediaDeleted(m: MeetingRow) {
  if (m.media_deleted_at != null) httpError(410, "The recording was deleted after its retention period.", "media_deleted");
}

meetingRoutes.get("/:id/media/audio", (c) => {
  const m = owned(c, c.req.param("id"));
  noMediaDeleted(m);
  if (m.has_playback) return serveFile(c, join(meetingDir(m.id), PLAYBACK_FILE), "audio/mp4");
  if (m.status === "uploading") httpError(404, "Media not available yet.", "not_found");
  return serveFile(c, originalPath(m), mediaTypeFor(m.media_ext));
});

meetingRoutes.get("/:id/media/original", (c) => {
  const m = owned(c, c.req.param("id"));
  noMediaDeleted(m);
  if (m.status === "uploading") httpError(404, "Media not available yet.", "not_found");
  const download = c.req.query("download") === "1";
  return serveFile(c, originalPath(m), mediaTypeFor(m.media_ext), download ? m.media_name : undefined);
});

meetingRoutes.get("/:id/peaks", async (c) => {
  const m = owned(c, c.req.param("id"));
  noMediaDeleted(m);
  const path = join(meetingDir(m.id), PEAKS_FILE);
  if (!m.has_peaks || !existsSync(path)) httpError(404, "No waveform yet.", "not_found");
  return new Response(Bun.file(path), {
    headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=3600" },
  });
});

// ------------------------------------------------------- transcript edits

meetingRoutes.patch("/:id/speakers/:key", async (c) => {
  const m = owned(c, c.req.param("id"));
  // remember: keep this speaker's voice under the name, to recognise them in other recordings.
  const input = await body(c, z.object({ name: z.string().trim().min(1).max(80), remember: z.boolean().default(true) }));
  const key = c.req.param("key");
  const speaker = db
    .query<SpeakerRow, { m: string; key: string }>("SELECT * FROM speakers WHERE meeting_id = $m AND key = $key")
    .get({ m: m.id, key });
  if (!speaker) httpError(404, "Speaker not found.", "not_found");

  // Rename, and update the name in finished summaries where that is safe.
  const { updated, skipped, changed } = renameSpeaker(m.id, key, input.name);
  for (const id of changed) publish(m.owner_id, { type: "summary.updated", meetingId: m.id, summaryId: id });
  const voice = speaker.name === input.name && input.remember ? null : speakerNamed(m, key, input.name, input.remember);
  touchMeeting(m);
  return c.json({ ok: true, summaries: { updated, skipped }, voice });
});

/** Answer voice recognition about a speaker: confirm, reject, forget or remember (see VoiceAction). */
meetingRoutes.post("/:id/speakers/:key/voice", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(c, z.object({ action: z.enum(["confirm", "reject", "forget", "remember"]) }));
  const voice = speakerVoiceAction(m, c.req.param("key"), input.action);
  if (!voice) httpError(404, "Speaker not found.", "not_found");
  touchMeeting(m);
  return c.json({ ok: true, voice });
});

meetingRoutes.patch("/:id/segments/:segId", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(
    c,
    z.object({
      text: z.string().max(20000).optional(),
      speaker: z.string().max(64).nullable().optional(),
    }),
    TEXT_JSON_LIMIT_BYTES,
  );
  const segId = Number(c.req.param("segId"));
  const seg = db
    .query<SegmentRow, { id: number; m: string }>("SELECT * FROM segments WHERE id = $id AND meeting_id = $m")
    .get({ id: segId, m: m.id });
  if (!seg) httpError(404, "Segment not found.", "not_found");
  let target: SpeakerRow | null = null;
  if (input.speaker) {
    target = db
      .query<SpeakerRow, { m: string; k: string }>("SELECT * FROM speakers WHERE meeting_id = $m AND key = $k")
      .get({ m: m.id, k: input.speaker });
    if (!target) httpError(422, "Unknown speaker.", "invalid_input");
  }
  // New words typed by hand are the person's own: an AI correction of the sentence is then
  // settled, so undoing the corrections later leaves the edit alone.
  db.query(
    `UPDATE segments SET text = COALESCE($text, text),
       original_text = CASE WHEN $text IS NOT NULL AND $text != text THEN NULL ELSE original_text END,
       speaker = CASE WHEN $setSpeaker THEN $speaker ELSE speaker END, edited = 1 WHERE id = $id`,
  ).run({
    id: seg.id,
    text: input.text ?? null,
    setSpeaker: input.speaker !== undefined ? 1 : 0,
    speaker: input.speaker ?? null,
  });
  if (input.text !== undefined && input.text !== seg.text) {
    recordSegmentDiffCorrection(m.owner_id, m.id, seg.text, input.text, "manual");
  }
  // A named speaker added by hand has no voice fingerprint until it has speech.
  if (target?.voice_status === "confirmed" && !target.voice && recognitionEnabled(m.owner_id)) enqueueVoiceprint(m, false);
  touchMeeting(m);
  return c.json({ ok: true });
});

/** Add a new speaker label (e.g. when diarization merged two people). */
meetingRoutes.post("/:id/speakers", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(c, z.object({ name: z.string().trim().min(1).max(80) }));
  const existing = db
    .query<SpeakerRow, { m: string }>("SELECT * FROM speakers WHERE meeting_id = $m")
    .all({ m: m.id });
  const key = `MANUAL_${newId(4)}`;
  db.query("INSERT INTO speakers (meeting_id, key, name, color) VALUES ($m, $key, $name, $color)").run({
    m: m.id,
    key,
    name: input.name,
    color: existing.length % 10,
  });
  // Remembered like a renamed speaker, once paragraphs are assigned to it.
  speakerNamed(m, key, input.name);
  touchMeeting(m);
  return c.json({ speaker: { key, name: input.name, color: existing.length % 10 } }, 201);
});

// ---------------------------------------------------------------- export

function srtTime(sec: number, sep: "," | ".") {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n: number, w = 2) => n.toString().padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)}${sep}${p(r, 3)}`;
}

meetingRoutes.get("/:id/export", (c) => {
  const m = owned(c, c.req.param("id"));
  const format = c.req.query("format") ?? "txt";
  // Whether the files say who spoke (the lines, and the JSON's list of speakers) is the meeting's
  // own setting; speakers=0 or 1 asks for one or the other. Anything else is refused, so a
  // mistyped value cannot give names unasked.
  const speakersParam = c.req.query("speakers");
  if (speakersParam !== undefined && speakersParam !== "0" && speakersParam !== "1") httpError(400, "speakers must be 0 or 1.", "bad_request");
  const withNames = speakersParam !== undefined ? speakersParam === "1" : meetingOptions(m).exportSpeakers;
  const segments = db
    .query<SegmentRow, { m: string }>("SELECT * FROM segments WHERE meeting_id = $m ORDER BY idx")
    .all({ m: m.id });
  const speakers = db
    .query<SpeakerRow, { m: string }>("SELECT * FROM speakers WHERE meeting_id = $m")
    .all({ m: m.id });
  const names = new Map(speakers.map((s) => [s.key, s.name]));
  const label = (s: SegmentRow) => (withNames && s.speaker ? names.get(s.speaker) ?? s.speaker : null);
  const safeTitle = m.title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "meeting";
  let content: string;
  let mime = "text/plain; charset=utf-8";
  let ext = format;
  switch (format) {
    case "txt":
      content = renderTranscript(segments, names, withNames) + "\n";
      break;
    case "md":
      content =
        `# ${m.title}\n\n` +
        renderTranscript(segments, names, withNames)
          .split("\n")
          .map((l) => (withNames ? l.replace(/^\[(.+?)\] ([^:]+): /, "**[$1] $2:** ") : l.replace(/^\[(.+?)\] /, "**[$1]** ")))
          .join("\n\n") +
        "\n";
      mime = "text/markdown; charset=utf-8";
      break;
    case "srt":
      content = segments
        .map((s, i) => `${i + 1}\n${srtTime(s.start_sec, ",")} --> ${srtTime(s.end_sec, ",")}\n${label(s) ? `${label(s)}: ` : ""}${s.text}\n`)
        .join("\n");
      break;
    case "vtt":
      content =
        "WEBVTT\n\n" +
        segments
          .map((s) => `${srtTime(s.start_sec, ".")} --> ${srtTime(s.end_sec, ".")}\n${label(s) ? `<v ${label(s)}>` : ""}${s.text}\n`)
          .join("\n");
      mime = "text/vtt; charset=utf-8";
      break;
    case "json":
      content = JSON.stringify(
        {
          title: m.title,
          durationSec: m.duration_sec,
          language: m.language,
          speakers: withNames ? speakers.map((s) => ({ key: s.key, name: s.name })) : [],
          segments: segments.map((s) => ({
            start: s.start_sec,
            end: s.end_sec,
            speaker: label(s),
            text: s.text,
            clock: formatClock(s.start_sec),
          })),
        },
        null,
        2,
      );
      mime = "application/json";
      break;
    default:
      httpError(400, "Unknown export format.", "bad_request");
  }
  return new Response(content, {
    headers: {
      "Content-Type": mime,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${safeTitle}.${ext}`)}`,
    },
  });
});

// ------------------------------------------------------------- summaries

meetingRoutes.post("/:id/summaries", async (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  if (m.status !== "ready") httpError(409, "The transcript is not ready yet.", "not_ready");
  const input = await body(c, summaryRequestSchema, TEXT_JSON_LIMIT_BYTES);
  validateTemplate(user.id, input.templateId);
  // Summaries share the API quota or the local GPU: a few at a time per person.
  const active =
    db
      .query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM summaries WHERE created_by = $u AND status IN ('queued', 'running')")
      .get({ u: user.id })?.n ?? 0;
  if (active >= MAX_ACTIVE_SUMMARIES) {
    httpError(429, `You already have ${active} summaries in progress. Wait for one to finish.`, "too_many_summaries");
  }
  // A prepaid account: what the summary is likely to cost is set aside, and refused (402) when it cannot be paid.
  const hold = requireSummaryCredits(user, summaryInputTokens(m, input.prompt, input.slides));
  const s = enqueueSummary(m, user.id, input, hold);
  return c.json({ summary: summaryPublic(s) }, 201);
});

/** What a summary of this meeting is likely to cost a prepaid person (thousandths of a point), before asking for it. */
meetingRoutes.post("/:id/summaries/estimate", async (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  if (m.status !== "ready" || user.billing !== "prepaid") return c.json({ credits: null });
  const input = await body(c, z.object({ prompt: z.string().max(20_000), slides: z.boolean().default(true) }), TEXT_JSON_LIMIT_BYTES);
  const r = rates();
  if (r.perKInput <= 0 && r.perKOutput <= 0) return c.json({ credits: 0 });
  return c.json({ credits: summaryEstimate(summaryInputTokens(m, input.prompt, input.slides), r), available: availableCredits(user.id) });
});

meetingRoutes.post("/:id/summaries/:sid/cancel", (c) => {
  const m = owned(c, c.req.param("id"));
  const s = db
    .query<SummaryRow, { id: string; m: string }>("SELECT * FROM summaries WHERE id = $id AND meeting_id = $m")
    .get({ id: c.req.param("sid"), m: m.id });
  if (!s) httpError(404, "Summary not found.", "not_found");
  if (s.status === "queued" || s.status === "running") {
    checkActionLimit(cancelActiveLimiter, c.get("user").id, "Too many summary cancellations in a short time. Try again later.");
  }
  if (s.status === "queued") {
    db.query("UPDATE summaries SET status = 'canceled', finished_at = $t WHERE id = $id AND status = 'queued'").run({ id: s.id, t: now() });
    touchMeeting(m);
  } else if (s.status === "running") {
    chargeCanceledRunningSummary(m, s);
    cancelSummary(s.id);
  }
  return c.json({ ok: true });
});

meetingRoutes.patch("/:id/summaries/:sid", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(c, z.object({ content: z.string().max(500000) }), JSON_LIMIT_BYTES);
  const r = db
    .query("UPDATE summaries SET content = $content WHERE id = $id AND meeting_id = $m AND status = 'done'")
    .run({ id: c.req.param("sid"), m: m.id, content: input.content });
  if (r.changes === 0) httpError(404, "Summary not found.", "not_found");
  touchMeeting(m);
  return c.json({ ok: true });
});

/**
 * Resolve speaker names a summary could not update on its own (see
 * SkippedRename): "replace" renames them anyway (never when two speakers
 * share the name), "keep" leaves the text as written and stops asking.
 */
meetingRoutes.post("/:id/summaries/:sid/speaker-names", async (c) => {
  const m = owned(c, c.req.param("id"));
  const input = await body(c, z.object({ action: z.enum(["replace", "keep"]), keys: z.array(z.string().max(80)).min(1).max(100) }));
  const s = db
    .query<SummaryRow, { id: string; m: string }>("SELECT * FROM summaries WHERE id = $id AND meeting_id = $m")
    .get({ id: c.req.param("sid"), m: m.id });
  if (!s) httpError(404, "Summary not found.", "not_found");
  const used = parseNameMap(s.speaker_names);
  if (s.status !== "done" || s.content == null || !used) httpError(409, "This summary has no speaker names to update.", "invalid_input");
  const current = currentSpeakerNames(m.id);
  let content = s.content;
  let names = { ...used };
  if (input.action === "replace") {
    const r = reconcileSpeakerNames(content, used, current, input.keys);
    if (r.skipped.some((x) => input.keys.includes(x.key) && x.reason === "shared")) {
      httpError(409, "Another speaker has the same name, so it cannot be replaced.", "invalid_input");
    }
    content = r.content;
    names = r.names;
  } else {
    for (const k of input.keys) if (k in used && k in current) names[k] = current[k]!;
  }
  db.query("UPDATE summaries SET content = $content, speaker_names = $names WHERE id = $id").run({ id: s.id, content, names: JSON.stringify(names) });
  publish(m.owner_id, { type: "summary.updated", meetingId: m.id, summaryId: s.id });
  touchMeeting(m);
  const updated = db.query<SummaryRow, { id: string }>("SELECT * FROM summaries WHERE id = $id").get({ id: s.id })!;
  return c.json({ summary: summaryPublic(updated) });
});

meetingRoutes.delete("/:id/summaries/:sid", (c) => {
  const m = owned(c, c.req.param("id"));
  const sid = c.req.param("sid");
  // Only a summary of this (owned) meeting may be stopped or deleted.
  const s = db.query<SummaryRow, { id: string; m: string }>("SELECT * FROM summaries WHERE id = $id AND meeting_id = $m").get({ id: sid, m: m.id });
  if (!s) httpError(404, "Summary not found.", "not_found");
  if (s.status === "queued" || s.status === "running") {
    checkActionLimit(cancelActiveLimiter, c.get("user").id, "Too many summary cancellations in a short time. Try again later.");
  }
  if (s.status === "running") chargeCanceledRunningSummary(m, s);
  cancelSummary(s.id);
  db.query("DELETE FROM summaries WHERE id = $id AND meeting_id = $m").run({ id: s.id, m: m.id });
  touchMeeting(m);
  return c.json({ ok: true });
});

// --------------------------------------------------- action items & Todoist

meetingRoutes.get("/:id/summaries/:sid/action-items", (c) => {
  const user = c.get("user");
  checkActionLimit(actionItemsLimiter, user.id, "Too many action item requests. Try again shortly.");
  const m = owned(c, c.req.param("id"));
  const s = db
    .query<SummaryRow, { id: string; m: string }>("SELECT * FROM summaries WHERE id = $id AND meeting_id = $m")
    .get({ id: c.req.param("sid"), m: m.id });
  if (!s) httpError(404, "Summary not found.", "not_found");
  if (s.status !== "done" || s.content == null) httpError(409, "Summary is not ready yet.", "not_ready");

  const nameQuery = c.req.query("name");
  if (nameQuery !== undefined && nameQuery.length > 200) httpError(422, "Name filter is too long.", "invalid_input");
  const opts = meetingOptions(m);
  const effectiveNames =
    nameQuery !== undefined
      ? nameQuery.trim()
        ? effectiveMeetingNames(user.meeting_name, nameQuery)
        : []
      : effectiveMeetingNames(user.meeting_name, opts.mySpeakerName);

  const items = extractActionItems(s.content, effectiveNames);
  const imported = listImportedItems(user.id, s.id);
  const refMs = m.occurred_at ?? m.created_at;
  return c.json({
    items: items.map((it) => ({
      ...it,
      resolvedDue: it.due ? resolveDueDate(it.due, refMs) : null,
      imported: imported.get(it.hash) ?? null,
    })),
    effectiveNames,
    meetingName: user.meeting_name ?? null,
    mySpeakerName: opts.mySpeakerName ?? null,
    todoistConnected: !!user.todoist_token_enc,
    defaultProjectId: user.todoist_project_id ?? null,
  });
});

meetingRoutes.post("/:id/summaries/:sid/todoist", async (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  const s = db
    .query<SummaryRow, { id: string; m: string }>("SELECT * FROM summaries WHERE id = $id AND meeting_id = $m")
    .get({ id: c.req.param("sid"), m: m.id });
  if (!s) httpError(404, "Summary not found.", "not_found");
  if (s.status !== "done" || s.content == null) httpError(409, "Summary is not ready yet.", "not_ready");

  checkActionLimit(todoistImportLimiter, user.id, "Too many Todoist exports in a short time. Try again later.");

  const input = await body(
    c,
    z.object({
      items: z
        .array(
          z.object({
            hash: z.string().max(64).optional(),
            task: z.string().trim().min(1).max(500),
            owner: z.string().trim().max(80).nullable().optional(),
            due: z.string().trim().max(120).nullable().optional(),
            notes: z.string().trim().max(500).nullable().optional(),
            timestampSec: z.number().min(0).max(7 * 24 * 3600).nullable().optional(),
          }),
        )
        .min(1)
        .max(50),
      projectId: z.string().trim().max(64).nullable().optional(),
      labels: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
      saveAsDefaultProject: z.boolean().optional(),
      dueField: z.enum(["auto", "date", "deadline", "both"]).optional(),
    }),
    TEXT_JSON_LIMIT_BYTES,
  );

  if (input.saveAsDefaultProject && input.projectId !== undefined) {
    saveTodoistProject(user.id, input.projectId);
  }

  try {
    const result = await importActionItemsToTodoist(user, m, s.id, input.items, {
      projectId: input.projectId,
      labels: input.labels,
      origin: trustedOrigin(c),
      dueField: input.dueField,
      signal: c.req.raw.signal,
    });
    return c.json(result);
  } catch (e) {
    if (e instanceof TodoistError) httpError(e.status, e.message, e.code);
    throw e;
  }
});

// --------------------------------------------------- flywheel: hints & slides

meetingRoutes.post("/:id/speaker-hints", async (c) => {
  const m = owned(c, c.req.param("id"));
  checkActionLimit(speakerHintsLimiter, c.get("user").id, "Too many speaker-hint updates. Try again shortly.");
  const v = await body(
    c,
    z.object({
      hints: z
        .array(z.object({ at: z.number().min(0).max(7 * 24 * 3600), name: z.string().trim().min(1).max(60), confidence: z.number().min(0).max(1).optional() }))
        .max(1000),
      align: z.boolean().default(true),
    }),
    JSON_LIMIT_BYTES,
  );
  const saved = saveSpeakerHints(m, v.hints);
  const refreshed = getOwnedMeeting(m.id, c.get("user").id)!;
  const aligned = v.align && refreshed.status === "ready" ? alignSpeakerHints(refreshed) : { renamed: [] };
  return c.json({ hints: saved, aligned, meeting: meetingDetail(getOwnedMeeting(m.id, c.get("user").id)!) });
});

meetingRoutes.post("/:id/slides/extract-terms", async (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  checkActionLimit(aiStudioLimiter, user.id, "Too many slide extraction requests. Try again shortly.");
  const est = slideVocabularyEstimatedTokens(m.id);
  let holdId: string | null = null;
  try {
    const hold = tokensHold(user, est.input, est.output);
    holdId = createLlmHold(user.id, hold);
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "summary");
    throw e;
  }
  try {
    const result = await extractSlideVocabulary(m);
    const fresh = getOwnedMeeting(m.id, user.id);
    if (!fresh) httpError(404, "Meeting not found.", "not_found");
    return c.json({ ...result, meeting: meetingDetail(fresh) });
  } finally {
    releaseLlmHold(holdId);
  }
});

// --------------------------------------------------- verbatim highlight reels

meetingRoutes.get("/:id/highlights", (c) => {
  const m = owned(c, c.req.param("id"));
  return c.json({ reels: listHighlightReels(m.id) });
});

meetingRoutes.post("/:id/highlights", async (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  if (m.status !== "ready") httpError(409, "The transcript is not ready yet.", "not_ready");
  if (activeHighlightReel(m.id)) httpError(409, "A highlight reel is already being generated for this meeting.", "already_running");
  const activeCount =
    db
      .query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM highlight_reels WHERE created_by = $u AND status IN ('queued', 'running')")
      .get({ u: user.id })?.n ?? 0;
  if (activeCount >= 2) httpError(429, "You already have highlight reels in progress. Wait for one to finish.", "too_many_jobs");
  checkActionLimit(aiStudioLimiter, user.id, "Too many highlight reel requests. Try again shortly.");
  const v = await body(c, z.object({ targetSec: z.number().int().min(30).max(300).default(120) }).default({ targetSec: 120 }));
  const est = highlightEstimatedTokens(m.id);
  let hold: number | null;
  try {
    hold = tokensHold(user, est.input, est.output);
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "summary");
    throw e;
  }
  const reel = enqueueHighlightReel(m, user.id, v.targetSec, hold);
  return c.json({ reel: highlightPublic(reel) }, 201);
});

meetingRoutes.patch("/:id/highlights/:rid", async (c) => {
  const m = owned(c, c.req.param("id"));
  const v = await body(
    c,
    z.object({
      clips: z
        .array(
          z.object({
            idx: z.number().int().min(0).default(0),
            startSec: z.number().min(0),
            endSec: z.number().positive(),
            speaker: z.string().max(80).nullable().default(null),
            quote: z.string().max(600).default(""),
            label: z.string().max(80).default(""),
            reason: z.string().max(240).default(""),
            slideId: z.string().max(64).nullable().default(null),
          }),
        )
        .max(20),
    }),
    JSON_LIMIT_BYTES,
  );
  const updated = updateHighlightClips(m, c.req.param("rid"), v.clips);
  if (!updated) httpError(404, "Highlight reel not found.", "not_found");
  return c.json({ reel: highlightPublic(updated) });
});

meetingRoutes.delete("/:id/highlights/:rid", (c) => {
  const m = owned(c, c.req.param("id"));
  const existing = getHighlightReel(m.id, c.req.param("rid"));
  if (!existing) httpError(404, "Highlight reel not found.", "not_found");
  if (existing.status === "running") {
    checkActionLimit(cancelActiveLimiter, c.get("user").id, "Too many active cancellations in a short time. Try again later.");
  }
  if (!deleteHighlightReel(m, c.req.param("rid"))) httpError(404, "Highlight reel not found.", "not_found");
  return c.json({ ok: true });
});

// --------------------------------------------------- study guide & Anki .apkg

meetingRoutes.get("/:id/study-guide", (c) => {
  const m = owned(c, c.req.param("id"));
  return c.json({ studyGuide: latestStudyGuide(m.id) });
});

meetingRoutes.post("/:id/study-guide", (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  if (m.status !== "ready") httpError(409, "The transcript is not ready yet.", "not_ready");
  if (activeStudyGuide(m.id)) httpError(409, "A study guide is already being generated for this meeting.", "already_running");
  const activeCount =
    db
      .query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM study_guides WHERE created_by = $u AND status IN ('queued', 'running')")
      .get({ u: user.id })?.n ?? 0;
  if (activeCount >= 2) httpError(429, "You already have study guides in progress. Wait for one to finish.", "too_many_jobs");
  checkActionLimit(aiStudioLimiter, user.id, "Too many study guide requests. Try again shortly.");
  const est = studyGuideEstimatedTokens(m.id);
  let hold: number | null;
  try {
    hold = tokensHold(user, est.input, est.output);
  } catch (e) {
    if (e instanceof CreditsError) insufficient(e, "summary");
    throw e;
  }
  const guide = enqueueStudyGuide(m, user.id, hold);
  return c.json({ studyGuide: studyGuidePublic(guide) }, 201);
});

meetingRoutes.get("/:id/study-guide/anki.apkg", async (c) => {
  const m = owned(c, c.req.param("id"));
  checkActionLimit(ankiExportLimiter, c.get("user").id, "Too many Anki export requests. Try again shortly.");
  const guide = latestStudyGuide(m.id);
  if (!guide || guide.status !== "done" || guide.flashcards.length === 0) {
    httpError(404, "Generate a study guide with flashcards first.", "not_found");
  }
  const apkg = await buildAnkiApkg(m, guide.flashcards);
  const safeTitle = m.title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "study-deck";
  return new Response(new Uint8Array(apkg), {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${safeTitle}.apkg`)}`,
    },
  });
});

meetingRoutes.get("/:id/study-guide/anki.tsv", (c) => {
  const m = owned(c, c.req.param("id"));
  const guide = latestStudyGuide(m.id);
  if (!guide || guide.status !== "done" || guide.flashcards.length === 0) {
    httpError(404, "Generate a study guide with flashcards first.", "not_found");
  }
  const tsv = buildAnkiTsv(guide.flashcards);
  const safeTitle = m.title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "study-deck";
  return new Response(tsv, {
    headers: {
      "Content-Type": "text/tab-separated-values; charset=utf-8",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${safeTitle}-anki.tsv`)}`,
    },
  });
});

// --------------------------------------------------- post-meeting pipelines

meetingRoutes.post("/:id/pipeline/run", async (c) => {
  const user = c.get("user");
  const m = owned(c, c.req.param("id"));
  if (m.status !== "ready") httpError(409, "The transcript is not ready yet.", "not_ready");
  checkActionLimit(pipelineRunLimiter, user.id, "Too many manual pipeline runs. Try again shortly.");
  const run = await runMeetingPipeline(m, { trigger: "manual" });
  if (!run) httpError(400, "No enabled automation pipeline steps configured for this meeting.", "invalid_input");
  return c.json({ run: listPipelineRuns(m.id)[0] ?? null, runs: listPipelineRuns(m.id) });
});

