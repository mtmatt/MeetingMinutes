import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { CreditsError, MILLI, chargeTranscription, jobCreditLimit, lapseEnded, summaryHold, transcriptionCost } from "./credits";
import { open } from "node:fs/promises";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config";
import { db, now } from "../db";
import { newId, parseJson } from "../lib/util";
import type { JobKind, JobRow, MeetingRow, SegmentRow, SpeakerRow, SummaryRequest, SummaryRow, TranscribeOptions, UserRow } from "../types";
import { publish } from "./events";
import { enqueueSummary, summaryInputTokens, summaryPublic } from "./summarizer";
import {
  announceSummaryChanges,
  completeVoiceprint,
  identifySpeakers,
  recognitionEnabled,
  speakerVoices,
  storeTranscriptVoices,
  voiceprintSpans,
  type Voice,
} from "./voices";
import {
  type JobAsrSettings,
  type WorkerCapabilities,
  canRun,
  jobAsrSettings,
  jobDiarizationSettings,
} from "./transcriberSettings";
import { scheduleWakeCheck } from "./workerWake";
import { mediaRetention } from "./mediaRetention";
import { listSlides, removeSlides, slidePublic } from "./slides";
import { enqueueCompactions } from "./mediaCompaction";
import { archiveUsage } from "./usage";
import { activeRefinement, enqueueRefinementAfterTranscription, latestRefinement, refineAvailable } from "./refine";
import { LOCAL_PROFILE, effectiveSettings, fallbackDelaySec } from "./workerProfiles";
import { alignSpeakerHints } from "./flywheel";
import { listHighlightReels } from "./highlights";
import { listPipelineRuns, publicPipeline } from "./pipelines";
import { suggestSeriesForMeeting } from "./series";
import { latestStudyGuide } from "./studyGuide";
import type { PipelineConfig, SpeakerHint } from "../types";

export const SPEAKER_COLORS = 10;

export const DEFAULT_OPTIONS: TranscribeOptions = {
  language: "auto",
  diarize: true,
  numSpeakers: null,
  minSpeakers: null,
  maxSpeakers: null,
  vocabulary: "",
  script: "zh-TW",
  refine: false,
};

/** A recording's settings; those added since it was made have their defaults (its exports name the speakers). */
export function meetingOptions(m: Pick<MeetingRow, "options">): TranscribeOptions & { exportSpeakers: boolean } {
  return { ...DEFAULT_OPTIONS, exportSpeakers: true, ...parseJson<Partial<TranscribeOptions>>(m.options, {}) };
}

export const AUDIO_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma", "amr", "aiff", "aif", "caf", "weba"];
export const VIDEO_EXTENSIONS = ["mp4", "mov", "mkv", "webm", "avi", "m4v", "wmv", "flv", "ts", "mts", "m2ts", "3gp", "mpeg", "mpg"];

/**
 * Content type for serving an original file, from its (allow-listed) extension.
 * Never the type the browser declared at upload: that is user input, and e.g.
 * "text/html" would be served from this site's origin.
 */
const MEDIA_TYPES: Record<string, string> = {
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg",
  oga: "audio/ogg", opus: "audio/ogg", wma: "audio/x-ms-wma", amr: "audio/amr", aiff: "audio/aiff", aif: "audio/aiff",
  caf: "audio/x-caf", weba: "audio/webm", mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska",
  webm: "video/webm", avi: "video/x-msvideo", m4v: "video/mp4", wmv: "video/x-ms-wmv", flv: "video/x-flv",
  ts: "video/mp2t", mts: "video/mp2t", m2ts: "video/mp2t", "3gp": "video/3gpp", mpeg: "video/mpeg", mpg: "video/mpeg",
};

export function mediaTypeFor(ext: string): string {
  return MEDIA_TYPES[ext] ?? "application/octet-stream";
}

export function meetingDir(id: string): string {
  return join(config.mediaDir, id);
}

export function originalPath(m: Pick<MeetingRow, "id" | "media_ext">): string {
  return join(meetingDir(m.id), `original.${m.media_ext}`);
}

export const PLAYBACK_FILE = "playback.m4a";

/** Extension of a compacted original (Ogg Opus). */
export const COMPACT_EXT = "opus";

/**
 * Files a remote worker sends for a transcription it runs, with the most each
 * may be. They wait as incoming-<job>-<name> in the meeting's folder and are
 * put in place only when that job completes.
 */
export const INCOMING_FILES = {
  "playback.m4a": 1024 * 1024 * 1024,
  "peaks.json": 16 * 1024 * 1024,
} as const;
export type IncomingName = keyof typeof INCOMING_FILES;

function incomingPath(meetingId: string, jobId: string, name: IncomingName): string {
  return join(meetingDir(meetingId), `incoming-${jobId}-${name}`);
}

const incomingLocks = new Map<string, Promise<unknown>>();

/** Append a chunk at `offset` (serialized per job file so concurrent PUTs cannot interleave). */
export async function writeIncoming(job: JobRow, name: IncomingName, offset: number, chunk: Uint8Array) {
  const lockKey = `${job.id}:${name}`;
  const prev = incomingLocks.get(lockKey) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      const path = incomingPath(job.meeting_id, job.id, name);
      const have = existsSync(path) ? statSync(path).size : 0;
      if (offset !== have) return { error: "Offset mismatch.", received: have };
      if (offset + chunk.byteLength > INCOMING_FILES[name]) return { error: "The file is too large.", received: have };
      const fh = await open(path, offset === 0 ? "w" : "r+");
      try {
        await fh.write(chunk, 0, chunk.byteLength, offset);
      } finally {
        await fh.close();
      }
      return { received: offset + chunk.byteLength };
    });
  const tracked = run.finally(() => {
    if (incomingLocks.get(lockKey) === tracked) incomingLocks.delete(lockKey);
  });
  incomingLocks.set(lockKey, tracked);
  return run;
}

/** Put a remote worker's files in place for the job that completes (a waveform must be JSON). */
function adoptIncoming(job: JobRow) {
  const dir = meetingDir(job.meeting_id);
  for (const name of Object.keys(INCOMING_FILES) as IncomingName[]) {
    const path = incomingPath(job.meeting_id, job.id, name);
    if (!existsSync(path)) continue;
    if (name === "peaks.json") {
      try {
        JSON.parse(readFileSync(path, "utf8"));
      } catch {
        rmSync(path, { force: true });
        continue;
      }
    }
    renameSync(path, join(dir, name));
  }
  removeIncoming(job.meeting_id);
}

/** Forget files remote workers sent for jobs that did not complete. */
export function removeIncoming(meetingId: string, jobId?: string) {
  const dir = meetingDir(meetingId);
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) {
    if (f.startsWith(jobId ? `incoming-${jobId}-` : "incoming-")) rmSync(join(dir, f), { force: true });
  }
}

/**
 * A claimed job as a remote worker sees it: where to download the recording
 * and upload its files, never paths on this server.
 */
export function remoteJobView(job: ClaimedJob) {
  const { mediaPath: _path, outDir: _dir, ...rest } = job;
  const m = getMeeting(job.meetingId);
  return {
    ...rest,
    media: {
      url: `/internal/jobs/${job.jobId}/media`,
      size: m && existsSync(originalPath(m)) ? statSync(originalPath(m)).size : null,
      ext: m?.media_ext ?? "bin",
      // The audio-only copy, usually far smaller (workers from before it use `url`).
      transfer: { url: `/internal/jobs/${job.jobId}/media?variant=audio` },
    },
    ...(job.kind === "transcribe"
      ? { uploads: { url: `/internal/jobs/${job.jobId}/files`, files: Object.keys(INCOMING_FILES), chunkBytes: config.uploadChunkBytes } }
      : {}),
  };
}

/** Where a worker writes the compact copy; the backend moves it into place once it checks out. */
export function compactTempPath(id: string): string {
  return join(meetingDir(id), `original.compact.${COMPACT_EXT}`);
}
export const PEAKS_FILE = "peaks.json";

export function ensureMeetingDir(id: string) {
  mkdirSync(meetingDir(id), { recursive: true });
}

export function getMeeting(id: string): MeetingRow | null {
  return db.query<MeetingRow, { id: string }>("SELECT * FROM meetings WHERE id = $id").get({ id });
}

export function getOwnedMeeting(id: string, userId: string): MeetingRow | null {
  return db
    .query<MeetingRow, { id: string; u: string }>("SELECT * FROM meetings WHERE id = $id AND owner_id = $u")
    .get({ id, u: userId });
}

export function touchMeeting(m: MeetingRow) {
  publish(m.owner_id, { type: "meeting.updated", meetingId: m.id });
}

/** Plain text of a Markdown line, for previews. */
function plain(md: string): string {
  return md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#|]+/g, "")
    .replace(/^\s*([-+]|\d+\.)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The gist of a summary for list previews: the paragraph under a
 * "Summary / 摘要 / TL;DR" heading when present, otherwise the first prose
 * paragraph after the title.
 */
export function summaryExcerpt(content: string, max = 180): string | null {
  const lines = content.replace(/```[\s\S]*?```/g, "").split("\n");
  const isHeading = (l: string) => /^#{1,6}\s/.test(l);
  const gist = /^#{1,4}\s*(summary|tl;?dr|overview|摘要|重點|概要|總結)/i;
  const collect = (from: number) => {
    const out: string[] = [];
    for (let i = from; i < lines.length; i++) {
      const l = lines[i]!.trim();
      if (isHeading(l)) {
        if (out.length) break;
        continue;
      }
      if (!l) {
        if (out.length) break;
        continue;
      }
      if (/^\|/.test(l)) continue;
      out.push(plain(l));
    }
    return out.join(" ").trim();
  };
  const at = lines.findIndex((l) => gist.test(l.trim()));
  let text = at >= 0 ? collect(at + 1) : "";
  if (!text) {
    // Skip the title and a short metadata line directly under it.
    const first = lines.findIndex((l) => /^#\s/.test(l.trim()));
    text = collect(first >= 0 ? first + 1 : 0);
    if (text.length < 40) text = collect(lines.findIndex((l, i) => i > first + 1 && isHeading(l.trim())) + 1) || text;
  }
  if (!text) return null;
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

export function meetingSummary(m: MeetingRow) {
  const latest = db
    .query<Pick<SummaryRow, "id" | "status" | "created_at">, { m: string }>(
      "SELECT id, status, created_at FROM summaries WHERE meeting_id = $m ORDER BY created_at DESC LIMIT 1",
    )
    .get({ m: m.id });
  const speakerCount =
    db.query<{ n: number }, { m: string }>("SELECT COUNT(*) AS n FROM speakers WHERE meeting_id = $m").get({ m: m.id })?.n ?? 0;
  const latestDone = db
    .query<{ content: string | null }, { m: string }>(
      "SELECT content FROM summaries WHERE meeting_id = $m AND status = 'done' ORDER BY created_at DESC LIMIT 1",
    )
    .get({ m: m.id });
  const preview = db
    .query<{ text: string }, { m: string }>(
      "SELECT group_concat(text, ' ') AS text FROM (SELECT text FROM segments WHERE meeting_id = $m ORDER BY idx LIMIT 6)",
    )
    .get({ m: m.id })?.text;
  const options = meetingOptions(m);
  const seriesName = m.series_id
    ? (db.query<{ name: string }, { id: string }>("SELECT name FROM series WHERE id = $id").get({ id: m.series_id })?.name ?? null)
    : null;
  return {
    id: m.id,
    title: m.title,
    occurredAt: m.occurred_at,
    status: m.status,
    stage: m.stage,
    progress: m.progress,
    error: m.error,
    media: {
      name: m.media_name,
      mime: m.media_mime,
      size: m.media_size,
      received: m.media_received,
      hasVideo: !!m.has_video,
      hasPlayback: !!m.has_playback,
      hasPeaks: !!m.has_peaks,
      /** The original was replaced by an audio-only copy (any video is gone). */
      compacted: m.compacted_at != null,
      /** The recording was deleted under the retention period (deletedAt), or will be (deletesAt). */
      ...mediaRetention(m),
    },
    durationSec: m.duration_sec,
    language: m.language,
    options,
    speakerCount,
    diarization: parseJson<DiarizationOutcome | null>(m.diarization, null),
    seriesId: m.series_id ?? null,
    seriesName,
    preview: preview ? preview.slice(0, 220) : null,
    summaryExcerpt: latestDone?.content ? summaryExcerpt(latestDone.content) : null,
    latestSummary: latest ? { id: latest.id, status: latest.status, createdAt: latest.created_at } : null,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    transcribedAt: m.transcribed_at,
  };
}

/**
 * The points (thousandths) a prepaid account paid for this meeting: its
 * transcriptions, the summaries it still has, and the AI corrections. Null when
 * nothing was charged (a free account, free rates, or work from before points).
 */
export function meetingPoints(meetingId: string) {
  const r = db
    .query<{ transcription: number | null; summaries: number | null; refinements: number | null }, { m: string }>(
      `SELECT
         (SELECT SUM(charged) FROM jobs WHERE meeting_id = $m AND kind = 'transcribe') AS transcription,
         (SELECT SUM(charged) FROM summaries WHERE meeting_id = $m) AS summaries,
         (SELECT SUM(charged) FROM refinements WHERE meeting_id = $m) AS refinements`,
    )
    .get({ m: meetingId });
  if (!r || (r.transcription == null && r.summaries == null && r.refinements == null)) return null;
  const transcription = r.transcription ?? 0;
  const summaries = r.summaries ?? 0;
  const refinements = r.refinements ?? 0;
  return { transcription, summaries, refinements, total: transcription + summaries + refinements };
}

export function meetingDetail(m: MeetingRow) {
  const speakers = db
    .query<SpeakerRow, { m: string }>("SELECT * FROM speakers WHERE meeting_id = $m ORDER BY key")
    .all({ m: m.id });
  const segments = db
    .query<SegmentRow, { m: string }>("SELECT * FROM segments WHERE meeting_id = $m ORDER BY idx")
    .all({ m: m.id });
  const summaries = db
    .query<SummaryRow, { m: string }>("SELECT * FROM summaries WHERE meeting_id = $m ORDER BY created_at DESC")
    .all({ m: m.id });
  const voices = speakerVoices(m.id);
  return {
    ...meetingSummary(m),
    autoSummary: parseJson<SummaryRequest | null>(m.auto_summary, null),
    voiceRecognition: recognitionEnabled(m.owner_id),
    speakers: speakers.map((s) => ({ key: s.key, name: s.name, color: s.color, voice: voices.get(s.key) ?? null })),
    segments: segments.map((s) => ({
      id: s.id,
      start: s.start_sec,
      end: s.end_sec,
      speaker: s.speaker,
      text: s.text,
      edited: !!s.edited,
      /** The text before an AI correction (absent when not corrected). */
      ...(s.original_text != null ? { original: s.original_text } : {}),
    })),
    refinement: latestRefinement(m.id),
    points: meetingPoints(m.id),
    /** What was on screen, picked in the uploader's browser, in order. */
    slides: listSlides(m.id).map(slidePublic),
    summaries: summaries.map(summaryPublic),
    slideVocabulary: parseJson<string[]>(m.slide_vocabulary ?? null, []),
    speakerHints: parseJson<SpeakerHint[]>(m.speaker_hints ?? null, []),
    pipeline: publicPipeline(parseJson<PipelineConfig | null>(m.pipeline ?? null, null)),
    pipelineRuns: listPipelineRuns(m.id),
    highlightReels: listHighlightReels(m.id),
    studyGuide: latestStudyGuide(m.id),
    seriesSuggestion: m.status === "ready" ? suggestSeriesForMeeting(m) : null,
  };
}

export async function deleteMeeting(m: MeetingRow) {
  db.query("UPDATE jobs SET status = 'canceled', finished_at = $t WHERE meeting_id = $m AND status IN ('queued','running')").run({
    m: m.id,
    t: now(),
  });
  db.transaction(() => {
    archiveUsage(m.id);
    db.query("DELETE FROM meetings WHERE id = $id").run({ id: m.id });
  })();
  await rm(meetingDir(m.id), { recursive: true, force: true });
  await removeSlides(m.id);
  publish(m.owner_id, { type: "meeting.deleted", meetingId: m.id });
}

/** Uploads one person may have unfinished at once: each can be as large as MAX_UPLOAD_MB on disk. */
export const MAX_PENDING_UPLOADS = 5;
/** An upload that has received nothing for this long is given up, and its partial file removed. */
export const ABANDONED_UPLOAD_MS = 24 * 3600 * 1000;

export function pendingUploads(userId: string): number {
  return db.query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM meetings WHERE owner_id = $u AND status = 'uploading'").get({ u: userId })?.n ?? 0;
}

/** Removes uploads nobody finished (the page was closed, or someone only meant to fill the disk). Returns how many. */
export async function purgeAbandonedUploads(t = now()): Promise<number> {
  const stale = db
    .query<MeetingRow, { before: number }>("SELECT * FROM meetings WHERE status = 'uploading' AND updated_at < $before")
    .all({ before: t - ABANDONED_UPLOAD_MS });
  for (const m of stale) await deleteMeeting(m);
  return stale.length;
}

// -------------------------------------------------------------- job queue

/**
 * Queue (again) the transcription of a meeting. `hold`: for a prepaid owner,
 * the points set aside for it (see credits.ts); null when nothing is.
 */
export function enqueueTranscription(m: MeetingRow, hold: number | null = null) {
  removeIncoming(m.id);
  db.transaction(() => {
    db.query("UPDATE jobs SET status = 'canceled', finished_at = $t WHERE meeting_id = $m AND status IN ('queued','running')").run({
      m: m.id,
      t: now(),
    });
    db.query("INSERT INTO jobs (id, meeting_id, status, created_at, hold) VALUES ($id, $m, 'queued', $t, $h)").run({
      id: newId(12),
      m: m.id,
      t: now(),
      h: hold,
    });
    db.query(
      "UPDATE meetings SET status = 'queued', stage = NULL, progress = 0, error = NULL, updated_at = $t WHERE id = $id",
    ).run({ id: m.id, t: now() });
  })();
  touchMeeting(m);
  // A worker started on demand (Modal) is called if none that could take it is running.
  scheduleWakeCheck();
}

export interface ClaimedJob {
  jobId: string;
  kind: JobKind;
  meetingId: string;
  attempt: number;
  mediaPath: string;
  outDir: string;
  /**
   * Transcription options; for a voiceprint `{ speakers: { key: [[start, end], …] } }`;
   * for a compaction the bitrate and the file to write.
   */
  options: TranscribeOptions | { speakers: Record<string, [number, number][]> } | { bitrateKbps: number; output: string };
  title: string;
  /** Transcriptions only: where speech is recognised, as the admin has it set when the job is claimed. */
  asr?: JobAsrSettings;
  /** Transcriptions and voiceprints: who separates speakers (and so which model makes voice fingerprints). */
  diarization?: { engine: "local" | "cpu" | "pyannoteai" };
  /** Prepaid owners: the most audio (seconds) their points pay for; a longer recording is refused before speech is recognised. */
  credits?: { maxSec: number };
}

/**
 * The next job for a worker that can run `kinds` (workers from before
 * voiceprints did not say, and run transcriptions only). Transcriptions go
 * first: people wait for those, while voiceprints work in the background.
 */
export function claimJob(
  workerId: string,
  kinds: JobKind[] = ["transcribe"],
  capabilities?: WorkerCapabilities,
  profileId: string = LOCAL_PROFILE,
  /** Whether to pass over a meeting for now (a remote worker would only wait for its audio-only copy). */
  notNow?: (meetingId: string) => boolean,
): ClaimedJob | null {
  return db.transaction((): ClaimedJob | null => {
    // The settings of the machine asking (its own, or the site-wide ones), and only what it can do under them.
    const settings = effectiveSettings(profileId);
    const can = canRun(capabilities, settings);
    // A fallback machine leaves new work to the others for a while.
    const before = now() - fallbackDelaySec(profileId) * 1000;
    const job = db
      .query<JobRow, { t: number; v: number; c: number; before: number }>(
        `SELECT j.* FROM jobs j JOIN meetings jm ON jm.id = j.meeting_id WHERE j.status = 'queued'
           AND ((j.kind = 'transcribe' AND $t AND j.created_at <= $before) OR (j.kind = 'voiceprint' AND $v AND j.created_at <= $before)
             OR (j.kind = 'compact' AND $c))
           -- A paying owner's transcriptions run one at a time: each is told what the points left pay for,
           -- which two running at once would both be told, and both spend.
           AND NOT (j.kind = 'transcribe' AND j.hold IS NOT NULL AND EXISTS (
             SELECT 1 FROM jobs r JOIN meetings rm ON rm.id = r.meeting_id
              WHERE r.status = 'running' AND r.kind = 'transcribe' AND r.hold IS NOT NULL AND rm.owner_id = jm.owner_id))
         ORDER BY j.kind = 'compact', j.kind = 'voiceprint', j.created_at ASC LIMIT 20`,
      )
      .all({
        t: kinds.includes("transcribe") && can.transcribe ? 1 : 0,
        v: kinds.includes("voiceprint") && can.voiceprint ? 1 : 0,
        c: kinds.includes("compact") ? 1 : 0,
        before,
      })
      // In the order they would be handed out: the first that is not passed over.
      .find((j) => j.kind === "compact" || !notNow?.(j.meeting_id));
    if (!job) return null;
    const t = now();
    db.query(
      "UPDATE jobs SET status = 'running', worker_id = $w, attempts = attempts + 1, claimed_at = $t, heartbeat_at = $t WHERE id = $id",
    ).run({ id: job.id, w: workerId, t });
    const m = getMeeting(job.meeting_id)!;
    const base = {
      jobId: job.id,
      kind: job.kind,
      meetingId: m.id,
      attempt: job.attempts + 1,
      mediaPath: originalPath(m),
      outDir: meetingDir(m.id),
      title: m.title,
    };
    // A voiceprint leaves the meeting as it is: it stays ready and readable.
    if (job.kind === "voiceprint") return { ...base, options: { speakers: voiceprintSpans(m.id) }, diarization: jobDiarizationSettings(settings) };
    // So does a compaction: the meeting is swapped to the copy only when it is done.
    if (job.kind === "compact") return { ...base, options: { bitrateKbps: config.media.compactKbps, output: compactTempPath(m.id) } };
    db.query("UPDATE meetings SET status = 'processing', stage = 'starting', progress = 0, updated_at = $t WHERE id = $id").run({
      id: m.id,
      t,
    });
    touchMeeting(m);
    // The worker may transcribe as much as the points left pay for (the length the browser declared
    // can be wrong, or false). All of that is set aside while it runs, so that what it may spend
    // cannot also be spent on a summary or a correction meanwhile; the real cost is charged when it
    // is done, and the rest comes back.
    // A plan that ended while the job waited first loses what was not set aside by then, so that
    // raising the hold below cannot keep more of it.
    if (job.hold != null) lapseEnded(m.owner_id, t);
    const maxSec = jobCreditLimit(m.owner_id, m.id, job.hold);
    const cover = maxSec != null && job.hold != null ? Math.max(job.hold, transcriptionCost(maxSec)) : job.hold;
    db.query("UPDATE jobs SET max_sec = $s, hold = $h WHERE id = $id").run({ id: job.id, s: maxSec, h: cover });
    return {
      ...base,
      options: meetingOptions(m),
      asr: jobAsrSettings(settings),
      diarization: jobDiarizationSettings(settings),
      ...(maxSec != null ? { credits: { maxSec } } : {}),
    };
  })();
}

export function getRunningJob(jobId: string, workerId: string): JobRow | null {
  return db
    .query<JobRow, { id: string; w: string }>("SELECT * FROM jobs WHERE id = $id AND worker_id = $w AND status = 'running'")
    .get({ id: jobId, w: workerId });
}

/** Returns false when the job is no longer ours (canceled, reassigned or deleted). */
export function reportProgress(jobId: string, workerId: string, stage: string, progress: number): boolean {
  const job = getRunningJob(jobId, workerId);
  if (!job) return false;
  const t = now();
  db.query("UPDATE jobs SET heartbeat_at = $t WHERE id = $id").run({ id: jobId, t });
  // Background jobs (voiceprints, compactions) leave the meeting's status alone.
  if (job.kind !== "transcribe") return true;
  db.query("UPDATE meetings SET stage = $stage, progress = $p, updated_at = $t WHERE id = $id").run({
    id: job.meeting_id,
    stage: stage.slice(0, 64),
    p: Math.max(0, Math.min(1, progress)),
    t,
  });
  const m = getMeeting(job.meeting_id);
  if (m) touchMeeting(m);
  return true;
}

export interface TranscriptResult {
  durationSec: number;
  language: string | null;
  hasVideo: boolean;
  hasPlayback: boolean;
  hasPeaks: boolean;
  speakers: string[];
  segments: { start: number; end: number; speaker: string | null; text: string }[];
  diarization?: DiarizationOutcome;
  /** Embedding model of `voices`; fingerprints of different models are never compared. */
  voiceModel?: string;
  /** Speaker key → voice fingerprint. */
  voices?: Record<string, Voice>;
}

export interface VoiceprintResult {
  voiceModel: string;
  voices: Record<string, Voice>;
}

export function completeVoiceprintJob(jobId: string, workerId: string, result: VoiceprintResult): boolean {
  const job = getRunningJob(jobId, workerId);
  if (!job || job.kind !== "voiceprint") return false;
  const t = now();
  // One transaction: if storing fails, the job is still running and can be failed and retried.
  const done = db.transaction(() => {
    db.query("UPDATE jobs SET status = 'done', finished_at = $t, heartbeat_at = $t WHERE id = $id").run({ id: jobId, t });
    return completeVoiceprint(job, result.voiceModel, result.voices);
  })();
  if (done) {
    announceSummaryChanges(done.m, done.changed);
    touchMeeting(done.m);
  }
  return true;
}

/**
 * What happened to speaker diarization in a transcription:
 * ok (ran), off (not requested), unavailable (model could not be loaded),
 * failed (ran into an error; the transcript has no speakers).
 */
export interface DiarizationOutcome {
  status: "ok" | "off" | "unavailable" | "failed";
  reason?: string | null;
  speakers?: number;
}

export function completeJob(jobId: string, workerId: string, result: TranscriptResult): boolean {
  const job = getRunningJob(jobId, workerId);
  if (!job || job.kind !== "transcribe") return false;
  const t = now();
  let meeting: MeetingRow | null = null;
  // A remote worker's playback copy and waveform, before their presence is recorded.
  adoptIncoming(job);
  db.transaction(() => {
    db.query("UPDATE jobs SET status = 'done', finished_at = $t, heartbeat_at = $t WHERE id = $id").run({ id: jobId, t });
    const m = job.meeting_id;
    // Keep user-assigned speaker names across re-transcriptions where keys match.
    const previous = db.query<SpeakerRow, { m: string }>("SELECT * FROM speakers WHERE meeting_id = $m").all({ m });
    const previousNames = new Map(previous.map((s) => [s.key, s.name]));
    db.query("DELETE FROM segments WHERE meeting_id = $m").run({ m });
    db.query("DELETE FROM speakers WHERE meeting_id = $m").run({ m });
    // Existing summaries describe the previous transcript, whose speaker keys
    // may now be other people: renaming a speaker no longer edits them.
    db.query("UPDATE summaries SET speaker_names = '{}' WHERE meeting_id = $m AND content IS NOT NULL").run({ m });
    const insSpeaker = db.query("INSERT INTO speakers (meeting_id, key, name, color) VALUES ($m, $key, $name, $color)");
    result.speakers.forEach((key, i) => {
      insSpeaker.run({ m, key, name: previousNames.get(key) ?? `Speaker ${i + 1}`, color: i % SPEAKER_COLORS });
    });
    const insSeg = db.query(
      "INSERT INTO segments (meeting_id, idx, start_sec, end_sec, speaker, text) VALUES ($m, $idx, $s, $e, $sp, $text)",
    );
    const known = new Set(result.speakers);
    result.segments.forEach((seg, idx) => {
      insSeg.run({
        m,
        idx,
        s: seg.start,
        e: seg.end,
        sp: seg.speaker && known.has(seg.speaker) ? seg.speaker : null,
        text: seg.text,
      });
    });
    storeTranscriptVoices(getMeeting(m)!, previous, result.voiceModel, result.voices);
    chargeJob(job, result.durationSec);
    db.query(
      `UPDATE meetings SET status = 'ready', stage = NULL, progress = 1, error = NULL, duration_sec = $d, language = $lang,
         has_video = $hv, has_playback = $hp, has_peaks = $hk, diarization = $dz, transcribed_at = $t, updated_at = $t WHERE id = $id`,
    ).run({
      id: m,
      d: result.durationSec,
      lang: result.language,
      hv: result.hasVideo ? 1 : 0,
      hp: result.hasPlayback && existsSync(join(meetingDir(m), PLAYBACK_FILE)) ? 1 : 0,
      hk: result.hasPeaks && existsSync(join(meetingDir(m), PEAKS_FILE)) ? 1 : 0,
      dz: result.diarization ? JSON.stringify(result.diarization) : null,
      t,
    });
    meeting = getMeeting(m);
  })();
  const m = meeting as MeetingRow | null;
  if (m) {
    // Name the people whose voices are known before anything (a summary) uses the names.
    announceSummaryChanges(m, db.transaction(() => identifySpeakers(m))());
    // Also align any on-screen speaker hints captured during online meeting recording (and enroll their voiceprints).
    alignSpeakerHints(m);
    touchMeeting(m);
    const auto = parseJson<SummaryRequest | null>(m.auto_summary, null);
    // Auto-summarise only once: the first successful transcription.
    const hasSummary = db.query<{ n: number }, { m: string }>("SELECT COUNT(*) AS n FROM summaries WHERE meeting_id = $m").get({ m: m.id })?.n;
    const wantsSummary = auto && auto.prompt.trim() && !hasSummary ? auto : null;
    // Correct the transcript first when asked (the summary then reads the corrected one); else summarise now.
    const opts = parseJson<Partial<TranscribeOptions>>(m.options, {});
    const refining = !!opts.refine && refineAvailable() && !activeRefinement(m.id) && enqueueRefinementAfterTranscription(m, wantsSummary);
    if (wantsSummary && !refining) enqueueAutoSummary(m, wantsSummary);
    // A video becomes audio only now that it is transcribed (when nothing else needs it first).
    if (m.has_video) {
      enqueueCompactions();
      scheduleWakeCheck();
    }
  }
  return true;
}

/** A prepaid owner pays for a finished transcription by its real length (in the completing transaction). */
function chargeJob(job: JobRow, durationSec: number) {
  if (job.hold == null) return;
  const m = getMeeting(job.meeting_id);
  if (!m) return;
  // The worker reports the length, and was told the most the points pay for: nothing beyond that is charged,
  // so the balance cannot go below zero (at most the second of slack the worker allows for rounding is free).
  const charged = job.max_sec != null ? Math.min(durationSec, job.max_sec) : durationSec;
  const cost = chargeTranscription(m.owner_id, m, charged, job.created_at);
  if (cost != null) db.query("UPDATE jobs SET charged = $c WHERE id = $id").run({ id: job.id, c: cost });
}

/** The summary asked for when the recording was added: paid for like one asked for later, or recorded as refused. */
export function enqueueAutoSummary(m: MeetingRow, req: SummaryRequest) {
  const owner = db.query<UserRow, { id: string }>("SELECT * FROM users WHERE id = $id").get({ id: m.owner_id });
  if (!owner) return;
  try {
    enqueueSummary(m, owner.id, req, summaryHold(owner, summaryInputTokens(m, req.prompt, req.slides !== false)));
  } catch (e) {
    if (!(e instanceof CreditsError)) throw e;
    const pts = (n: number) => (n / MILLI).toFixed(1);
    enqueueSummary(m, owner.id, req, null, `Not enough points for the summary: it needs about ${pts(e.needed)}, ${pts(e.available)} left. Buy points, then write it again.`);
  }
}

export function failJob(jobId: string, workerId: string, error: string, retryable: boolean): boolean {
  const job = getRunningJob(jobId, workerId);
  if (!job) return false;
  finishFailedJob(job, error, retryable);
  return true;
}

function finishFailedJob(job: JobRow, error: string, retryable: boolean) {
  const t = now();
  removeIncoming(job.meeting_id, job.id);
  const retry = retryable && job.attempts < config.jobMaxAttempts;
  if (job.kind !== "transcribe") {
    // The meeting itself is unaffected: "find voices" shows a voiceprint that could
    // not be made, and the admin page a compaction (the original stays as it was).
    if (retry) db.query("UPDATE jobs SET status = 'queued', worker_id = NULL, error = $e WHERE id = $id").run({ id: job.id, e: error });
    else db.query("UPDATE jobs SET status = 'failed', error = $e, finished_at = $t WHERE id = $id").run({ id: job.id, e: error, t });
    return;
  }
  if (retry) {
    db.query("UPDATE jobs SET status = 'queued', worker_id = NULL, error = $e WHERE id = $id").run({ id: job.id, e: error });
    db.query("UPDATE meetings SET status = 'queued', stage = 'retrying', progress = 0, updated_at = $t WHERE id = $id").run({
      id: job.meeting_id,
      t,
    });
  } else {
    db.query("UPDATE jobs SET status = 'failed', error = $e, finished_at = $t WHERE id = $id").run({ id: job.id, e: error, t });
    db.query("UPDATE meetings SET status = 'failed', stage = NULL, error = $e, updated_at = $t WHERE id = $id").run({
      id: job.meeting_id,
      e: error.slice(0, 2000),
      t,
    });
  }
  const m = getMeeting(job.meeting_id);
  if (m) touchMeeting(m);
}

/** Put jobs back in the queue (a revoked remote worker's), as if their worker had stopped. */
export function requeueJobs(jobIds: string[], reason: string) {
  for (const id of jobIds) {
    const job = db.query<JobRow, { id: string }>("SELECT * FROM jobs WHERE id = $id AND status = 'running'").get({ id });
    if (job) finishFailedJob(job, reason, true);
  }
}

/** Requeue jobs whose worker stopped sending heartbeats. */
export function reapStaleJobs() {
  const cutoff = now() - config.jobStaleSeconds * 1000;
  const stale = db
    .query<JobRow, { c: number }>("SELECT * FROM jobs WHERE status = 'running' AND heartbeat_at < $c")
    .all({ c: cutoff });
  for (const job of stale) {
    console.warn(`[jobs] job ${job.id} lost its worker (${job.worker_id}); requeueing`);
    finishFailedJob(job, "The worker stopped responding.", true);
  }
}

export function queueStats() {
  const rows = db
    .query<{ kind: JobKind; status: string; n: number }, []>(
      "SELECT kind, status, COUNT(*) AS n FROM jobs WHERE status IN ('queued','running') GROUP BY kind, status",
    )
    .all();
  const count = (kind: JobKind, status: string) => rows.find((r) => r.kind === kind && r.status === status)?.n ?? 0;
  return {
    queued: count("transcribe", "queued"),
    running: count("transcribe", "running"),
    voiceprints: { queued: count("voiceprint", "queued"), running: count("voiceprint", "running") },
    compactions: { queued: count("compact", "queued"), running: count("compact", "running") },
  };
}
