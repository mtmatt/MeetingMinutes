import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { db } from "../src/db";
import { Client, adminClient, memberClient, waitFor, worker } from "./helpers";

const CHUNK = 1024 * 1024;

async function createAndUpload(c: Client, bytes: Uint8Array, extra: Record<string, unknown> = {}) {
  const res = await c.post("/api/meetings", {
    title: "Weekly sync",
    file: { name: "sync.m4a", size: bytes.length, type: "audio/mp4" },
    ...extra,
  });
  expect(res.status).toBe(201);
  const { meeting, chunkSize } = (await res.json()) as any;
  expect(chunkSize).toBe(CHUNK);
  for (let off = 0; off < bytes.length; off += chunkSize) {
    const r = await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=${off}`, {
      body: bytes.slice(off, off + chunkSize),
      headers: { "content-type": "application/octet-stream" },
    });
    expect(r.status).toBe(200);
  }
  const done = await c.post(`/api/meetings/${meeting.id}/upload/complete`);
  expect(done.status).toBe(200);
  return meeting.id as string;
}

async function claimFor(meetingId: string, workerId = "gpu0") {
  // Claim until we get the job for this meeting (tests share one queue).
  for (let i = 0; i < 20; i++) {
    const res = await worker.call("/jobs/claim", { workerId, info: {} });
    if (res.status === 204) return null;
    const { job } = (await res.json()) as any;
    if (job.meetingId === meetingId) return job;
    await worker.call(`/jobs/${job.jobId}/fail`, { workerId, error: "not this test", retryable: false });
  }
  return null;
}

const RESULT = {
  durationSec: 125.5,
  language: "Chinese",
  hasVideo: false,
  hasPlayback: true,
  hasPeaks: true,
  speakers: ["SPEAKER_00", "SPEAKER_01"],
  segments: [
    { start: 0.5, end: 4.2, speaker: "SPEAKER_00", text: "大家好，我們開始今天的 weekly sync。" },
    { start: 4.4, end: 9.0, speaker: "SPEAKER_01", text: "上週的 release 已經部署完成。" },
    { start: 9.1, end: 12.0, speaker: "SPEAKER_01", text: "下週三前要補齊測試。" },
  ],
};

/**
 * A transcribed meeting (RESULT) owned by `c`, optionally with a finished
 * summary. Tests that read meetings create their own, so they pass in any order.
 */
async function transcribedMeeting(c: Client, summary?: { prompt: string }) {
  const id = await createAndUpload(c, new Uint8Array(1024), summary ? { summary: { ...summary, outputLanguage: "zh-TW" } } : {});
  const job = await claimFor(id);
  expect(job).not.toBeNull();
  expect((await worker.call(`/jobs/${job.jobId}/complete`, { workerId: "gpu0", result: RESULT })).status).toBe(200);
  if (summary) {
    await waitFor(async () => {
      const d = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
      return d.meeting.summaries[0]?.status === "done";
    });
  }
  return id;
}

describe("meeting lifecycle", () => {
  test("rejects unsupported file types and oversize files", async () => {
    const c = await adminClient();
    const bad = await c.post("/api/meetings", { title: "x", file: { name: "notes.pdf", size: 10 } });
    expect(bad.status).toBe(415);
    const big = await c.post("/api/meetings", { title: "x", file: { name: "a.mp3", size: 11 * 1024 * 1024 } });
    expect(big.status).toBe(413);
    // The client needs both numbers to explain the problem.
    expect(await big.json()).toMatchObject({ code: "too_large", size: 11 * 1024 * 1024, limitBytes: config.maxUploadBytes });
    const state = (await (await c.get("/api/auth/state")).json()) as any;
    expect(state.uploadLimitBytes).toBe(config.maxUploadBytes);
  });

  test("chunked upload detects offset mismatch and incomplete uploads", async () => {
    const c = await adminClient();
    const res = await c.post("/api/meetings", { title: "Partial", file: { name: "p.wav", size: 3000 } });
    const { meeting } = (await res.json()) as any;
    const wrong = await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=5`, { body: new Uint8Array(10) });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as any).received).toBe(0);
    await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, { body: new Uint8Array(1000) });
    const early = await c.post(`/api/meetings/${meeting.id}/upload/complete`);
    expect(early.status).toBe(409);
    // Past the declared size: a transfer error the client can resume from, not "file too large".
    const tooMuch = await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=1000`, { body: new Uint8Array(2500) });
    expect(tooMuch.status).toBe(400);
    expect(await tooMuch.json()).toMatchObject({ code: "bad_chunk", received: 1000 });
  });

  test("upload -> worker -> transcript -> automatic summary", async () => {
    const c = await adminClient();
    const bytes = new Uint8Array(2.5 * CHUNK).map((_, i) => i % 251);
    const id = await createAndUpload(c, bytes, {
      options: { language: "auto", diarize: true, vocabulary: "Kubernetes, 王小明", script: "zh-TW" },
      summary: { templateId: "builtin-minutes", prompt: "Write minutes.", outputLanguage: "zh-TW" },
    });
    const stored = readFileSync(join(config.mediaDir, id, "original.m4a"));
    expect(Buffer.compare(stored, Buffer.from(bytes))).toBe(0);

    const job = await claimFor(id);
    expect(job).not.toBeNull();
    expect(job.options.vocabulary).toBe("Kubernetes, 王小明");
    expect(job.mediaPath).toBe(join(config.mediaDir, id, "original.m4a"));

    const prog = await worker.call(`/jobs/${job.jobId}/progress`, { workerId: "gpu0", stage: "transcribing", progress: 0.5 });
    expect(((await prog.json()) as any).continue).toBe(true);
    const mid = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(mid.meeting.status).toBe("processing");
    expect(mid.meeting.stage).toBe("transcribing");

    // A different worker cannot complete someone else's job.
    const hijack = await worker.call(`/jobs/${job.jobId}/complete`, { workerId: "gpu1", result: RESULT });
    expect(hijack.status).toBe(409);

    writeFileSync(join(job.outDir, "playback.m4a"), new Uint8Array(4096).map((_, i) => i % 256));
    writeFileSync(join(job.outDir, "peaks.json"), JSON.stringify({ version: 1, peaks: [0.1, 0.5] }));
    const done = await worker.call(`/jobs/${job.jobId}/complete`, {
      workerId: "gpu0",
      result: { ...RESULT, diarization: { status: "ok", speakers: 2 } },
    });
    expect(done.status).toBe(200);

    const detail = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(detail.meeting.status).toBe("ready");
    expect(detail.meeting.segments).toHaveLength(3);
    expect(detail.meeting.speakers.map((s: any) => s.name)).toEqual(["Speaker 1", "Speaker 2"]);
    expect(detail.meeting.media.hasPlayback).toBe(true);
    expect(detail.meeting.diarization).toEqual({ status: "ok", speakers: 2 });

    const summary = await waitFor(async () => {
      const d = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
      const s = d.meeting.summaries[0];
      return s && s.status === "done" ? s : null;
    });
    expect(summary.content).toContain("# Fake minutes");
    expect(summary.templateName).toBe("Meeting minutes");
    expect(summary.usage.input_tokens).toBe(100);

    expect(summary.provider).toBe("api");
    expect(summary.model).toBe("claude-haiku-5-5");
    const prompt = readFileSync(process.env.FAKE_ANTHROPIC_PROMPT_FILE!, "utf8");
    expect(prompt).toContain("Write minutes.");
    expect(prompt).toContain("[00:00:04] Speaker 2: 上週的 release 已經部署完成。 下週三前要補齊測試。");
    expect(prompt).toContain("繁體中文");
  });

  test("whether exports say who spoke is chosen with the recording, and the account remembers it", async () => {
    const c = await memberClient("export-speakers-person");
    const me = async () => ((await (await c.get("/api/auth/state")).json()) as any).user.exportSpeakers;
    expect(await me()).toBe(true);

    // Added with names off: the meeting keeps it, and so does the account, for the next one.
    const id = await createAndUpload(c, new Uint8Array(5000), { options: { exportSpeakers: false } });
    const job = await claimFor(id);
    // The worker is handed the recording's settings whole; this one is not for it, and does no harm.
    expect(job.options.language).toBe("auto");
    await worker.call(`/jobs/${job.jobId}/complete`, { workerId: "gpu0", result: RESULT });
    const meeting = ((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting;
    expect(meeting.options.exportSpeakers).toBe(false);
    expect(await me()).toBe(false);
    const plain = await (await c.get(`/api/meetings/${id}/export?format=txt`)).text();
    expect(plain).not.toContain("Speaker 1");
    expect(await (await c.get(`/api/meetings/${id}/export?format=txt&speakers=1`)).text()).toContain("Speaker 1: ");

    // Transcribing again keeps the choice, with the settings it had or with ones that do not say (an older page).
    expect((await c.post(`/api/meetings/${id}/retranscribe`, { options: meeting.options })).status).toBe(200);
    expect(((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting.options.exportSpeakers).toBe(false);
    const job2 = await claimFor(id);
    await worker.call(`/jobs/${job2.jobId}/complete`, { workerId: "gpu0", result: RESULT });
    expect((await c.post(`/api/meetings/${id}/retranscribe`, { options: { language: "Chinese" } })).status).toBe(200);
    const again = ((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting.options;
    expect([again.language, again.exportSpeakers]).toEqual(["Chinese", false]);

    // A recording added without saying (an older page, a script) takes the account's choice and leaves it alone.
    const quiet = await createAndUpload(c, new Uint8Array(5000));
    expect(((await (await c.get(`/api/meetings/${quiet}`)).json()) as any).meeting.options.exportSpeakers).toBe(false);
    expect(await me()).toBe(false);

    // A recording from before the setting existed names its speakers.
    db.query("UPDATE meetings SET options = '{\"language\":\"auto\"}' WHERE id = $id").run({ id });
    expect(((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting.options.exportSpeakers).toBe(true);

    // The next one added with names on moves the account's choice back.
    await createAndUpload(c, new Uint8Array(5000), { options: { exportSpeakers: true } });
    expect(await me()).toBe(true);
    expect((await c.post("/api/meetings", { title: "x", file: { name: "a.m4a", size: 10, type: "audio/mp4" }, options: { exportSpeakers: "no" } })).status).toBe(422);
  });

  test("speaker rename, segment edit, exports and range requests", async () => {
    const c = await adminClient();
    const id = await createAndUpload(c, new Uint8Array(5000));
    const job = await claimFor(id);
    writeFileSync(join(job.outDir, "playback.m4a"), new Uint8Array(4096).map((_, i) => i % 256));
    await worker.call(`/jobs/${job.jobId}/complete`, { workerId: "gpu0", result: RESULT });

    expect((await c.patch(`/api/meetings/${id}/speakers/SPEAKER_00`, { name: "王小明" })).status).toBe(200);
    const detail = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    const seg = detail.meeting.segments[0];
    expect((await c.patch(`/api/meetings/${id}/segments/${seg.id}`, { text: "大家好。" })).status).toBe(200);
    expect((await c.patch(`/api/meetings/${id}/segments/${seg.id}`, { speaker: "NOPE" })).status).toBe(422);

    const srt = await (await c.get(`/api/meetings/${id}/export?format=srt`)).text();
    expect(srt).toContain("00:00:00,500 --> 00:00:04,200\n王小明: 大家好。");
    const vtt = await (await c.get(`/api/meetings/${id}/export?format=vtt`)).text();
    expect(vtt.startsWith("WEBVTT")).toBe(true);
    expect(vtt).toContain("00:00:00.500 --> 00:00:04.200\n<v 王小明>大家好。");
    const json = (await (await c.get(`/api/meetings/${id}/export?format=json`)).json()) as any;
    expect(json.segments[0].speaker).toBe("王小明");
    expect(json.speakers.map((s: any) => s.name)).toContain("王小明");
    const txt = await (await c.get(`/api/meetings/${id}/export?format=txt`)).text();
    expect(txt).toContain("[00:00:00] 王小明: 大家好。");
    const md = await (await c.get(`/api/meetings/${id}/export?format=md`)).text();
    expect(md).toContain("**[00:00:00] 王小明:** 大家好。");

    // speakers=0: the same files without who spoke; a change of speaker still starts a new line.
    const bare = async (format: string) => (await c.get(`/api/meetings/${id}/export?format=${format}&speakers=0`)).text();
    for (const format of ["txt", "md", "srt", "vtt", "json"]) {
      const text = await bare(format);
      expect(text).not.toContain("王小明");
      expect(text).not.toContain("Speaker 2");
      expect(text).toContain("大家好。");
    }
    expect(await bare("txt")).toContain("[00:00:00] 大家好。");
    expect((await bare("txt")).trim().split("\n").length).toBe(txt.trim().split("\n").length);
    expect(await bare("md")).toContain("**[00:00:00]** 大家好。");
    expect(await bare("srt")).toContain("00:00:00,500 --> 00:00:04,200\n大家好。");
    expect(await bare("vtt")).not.toContain("<v ");
    const bareJson = JSON.parse(await bare("json"));
    expect(bareJson.speakers).toEqual([]);
    expect(bareJson.segments.every((s: any) => s.speaker === null)).toBe(true);
    expect(bareJson.segments[0].text).toBe("大家好。");
    // Only 0 or 1: a mistyped value is refused rather than answered with names.
    expect(await (await c.get(`/api/meetings/${id}/export?format=txt&speakers=1`)).text()).toBe(txt);
    for (const v of ["false", "off", "", "no"]) expect((await c.get(`/api/meetings/${id}/export?format=txt&speakers=${v}`)).status).toBe(400);

    // The meeting's own setting decides when the address does not say: on for a recording
    // added without it, changed from the Export menu, and kept with the meeting.
    expect(detail.meeting.options.exportSpeakers).toBe(true);
    const off = ((await (await c.patch(`/api/meetings/${id}`, { exportSpeakers: false })).json()) as any).meeting;
    expect(off.options.exportSpeakers).toBe(false);
    // The other settings and the title are left alone.
    expect({ ...off.options, exportSpeakers: true }).toEqual(detail.meeting.options);
    expect(off.title).toBe(detail.meeting.title);
    expect(await (await c.get(`/api/meetings/${id}/export?format=txt`)).text()).toBe(await bare("txt"));
    expect(await (await c.get(`/api/meetings/${id}/export?format=txt&speakers=1`)).text()).toBe(txt);
    // The account remembers the last choice, for the next recording added anywhere.
    const me = async () => ((await (await c.get("/api/auth/state")).json()) as any).user.exportSpeakers;
    expect(await me()).toBe(false);
    expect((await c.patch(`/api/meetings/${id}`, { exportSpeakers: "no" })).status).toBe(422);
    expect((await c.patch(`/api/meetings/${id}`, { title: "改名" })).status).toBe(200);
    expect(((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting.options.exportSpeakers).toBe(false);
    await c.patch(`/api/meetings/${id}`, { exportSpeakers: true });
    expect(await me()).toBe(true);
    expect(await (await c.get(`/api/meetings/${id}/export?format=txt`)).text()).toBe(txt);

    const range = await c.req("GET", `/api/meetings/${id}/media/audio`, { headers: { range: "bytes=100-199" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe("bytes 100-199/4096");
    const buf = new Uint8Array(await range.arrayBuffer());
    expect(buf.length).toBe(100);
    expect(buf[0]).toBe(100);
    const suffix = await c.req("GET", `/api/meetings/${id}/media/audio`, { headers: { range: "bytes=-10" } });
    expect(suffix.headers.get("content-range")).toBe("bytes 4086-4095/4096");
    const bad = await c.req("GET", `/api/meetings/${id}/media/audio`, { headers: { range: "bytes=5000-" } });
    expect(bad.status).toBe(416);

    // Re-transcription keeps renamed speakers.
    await c.post(`/api/meetings/${id}/retranscribe`, {});
    const job2 = await claimFor(id);
    await worker.call(`/jobs/${job2.jobId}/complete`, { workerId: "gpu0", result: RESULT });
    const after = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(after.meeting.speakers[0].name).toBe("王小明");

    // Re-separating speakers (with a head count) resets names: labels may now mean other people.
    const again = await c.post(`/api/meetings/${id}/retranscribe`, {
      options: { language: "auto", diarize: true, numSpeakers: 3, minSpeakers: null, maxSpeakers: null, vocabulary: "", script: "zh-TW" },
      resetSpeakerNames: true,
    });
    expect(again.status).toBe(200);
    const job3 = await claimFor(id);
    expect(job3.options.numSpeakers).toBe(3);
    await worker.call(`/jobs/${job3.jobId}/complete`, { workerId: "gpu0", result: RESULT });
    const relabeled = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(relabeled.meeting.speakers.map((s: any) => s.name)).toEqual(["Speaker 1", "Speaker 2"]);
    // Transcripts completed by older workers carry no diarization outcome.
    expect(relabeled.meeting.diarization).toBeNull();
  });

  test("users cannot see each other's meetings", async () => {
    const admin = await adminClient();
    const id = await createAndUpload(admin, new Uint8Array(100));
    const other = await memberClient("henry");
    expect((await other.get(`/api/meetings/${id}`)).status).toBe(404);
    expect((await other.get(`/api/meetings/${id}/media/original`)).status).toBe(404);
    expect((await other.del(`/api/meetings/${id}`)).status).toBe(404);
    const list = (await (await other.get("/api/meetings")).json()) as any;
    expect(list.meetings).toHaveLength(0);
  });

  test("failed summaries surface the error from the provider; manual re-run works", async () => {
    const c = await adminClient();
    const id = await createAndUpload(c, new Uint8Array(100));
    const job = await claimFor(id);
    await worker.call(`/jobs/${job.jobId}/complete`, { workerId: "gpu0", result: RESULT });
    const res = await c.post(`/api/meetings/${id}/summaries`, { templateId: null, prompt: "FAIL_PLEASE", outputLanguage: "en" });
    expect(res.status).toBe(201);
    const failed = await waitFor(async () => {
      const d = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
      const s = d.meeting.summaries[0];
      return s && s.status === "failed" ? s : null;
    });
    expect(failed.error).toContain("usage limit reached");
  });

  test("a running summary can be canceled", async () => {
    const c = await adminClient();
    const id = await createAndUpload(c, new Uint8Array(100));
    const job = await claimFor(id);
    await worker.call(`/jobs/${job.jobId}/complete`, { workerId: "gpu0", result: RESULT });
    const { summary } = (await (await c.post(`/api/meetings/${id}/summaries`, { prompt: "SLOW_PLEASE", outputLanguage: "en" })).json()) as any;
    await waitFor(async () => {
      const d = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
      return d.meeting.summaries[0].status === "running";
    });
    await c.post(`/api/meetings/${id}/summaries/${summary.id}/cancel`);
    const s = await waitFor(async () => {
      const d = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
      return d.meeting.summaries[0].status === "canceled" ? d.meeting.summaries[0] : null;
    });
    expect(s.status).toBe("canceled");
  });

  test("worker failure retries, then marks the meeting failed", async () => {
    const c = await adminClient();
    const id = await createAndUpload(c, new Uint8Array(100));
    for (let attempt = 1; attempt <= config.jobMaxAttempts; attempt++) {
      const job = await claimFor(id);
      expect(job.attempt).toBe(attempt);
      await worker.call(`/jobs/${job.jobId}/fail`, { workerId: "gpu0", error: "CUDA out of memory", retryable: true });
    }
    const d = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(d.meeting.status).toBe("failed");
    expect(d.meeting.error).toContain("CUDA out of memory");
  });

  test("deleting a meeting removes its files and cancels the job", async () => {
    const c = await adminClient();
    const id = await createAndUpload(c, new Uint8Array(100));
    const job = await claimFor(id);
    expect((await c.del(`/api/meetings/${id}`)).status).toBe(200);
    const prog = await worker.call(`/jobs/${job.jobId}/progress`, { workerId: "gpu0", stage: "x", progress: 0.1 });
    expect(((await prog.json()) as any).continue).toBe(false);
    expect((await c.get(`/api/meetings/${id}`)).status).toBe(404);
  });

  test("search matches transcript text", async () => {
    const c = await memberClient("search-owner");
    const id = await transcribedMeeting(c);
    const list = (await (await c.get(`/api/meetings?q=${encodeURIComponent("補齊測試")}`)).json()) as any;
    expect(list.meetings.map((m: any) => m.id)).toEqual([id]);
    const none = (await (await c.get(`/api/meetings?q=${encodeURIComponent("%")}`)).json()) as any;
    expect(none.meetings).toHaveLength(0);
  });
});

describe("templates", () => {
  test("built-ins are listed and read-only; users manage their own", async () => {
    const c = await memberClient("ivy");
    const list = (await (await c.get("/api/templates")).json()) as any;
    expect(list.templates.filter((t: any) => t.builtin).length).toBeGreaterThanOrEqual(5);
    expect((await c.patch("/api/templates/builtin-minutes", { name: "hack" })).status).toBe(404);
    const created = (await (await c.post("/api/templates", { name: "Mine", body: "Summarise." })).json()) as any;
    expect(created.template.builtin).toBe(false);
    const other = await memberClient("jack");
    expect((await other.patch(`/api/templates/${created.template.id}`, { name: "x" })).status).toBe(404);
    expect((await c.del(`/api/templates/${created.template.id}`)).status).toBe(200);
  });
});

describe("list previews", () => {
  test("search results include the matching transcript context", async () => {
    const c = await memberClient("preview-search");
    const id = await transcribedMeeting(c);
    const list = (await (await c.get(`/api/meetings?q=${encodeURIComponent("release")}`)).json()) as any;
    const hit = list.meetings.find((m: any) => m.id === id);
    expect(hit.match.text.toLowerCase()).toContain("release");
    expect(typeof hit.match.start).toBe("number");
  });

  test("summarized meetings expose a summary excerpt", async () => {
    const c = await memberClient("preview-excerpt");
    const id = await transcribedMeeting(c, { prompt: "Write minutes." });
    const list = (await (await c.get("/api/meetings")).json()) as any;
    const withSummary = list.meetings.find((m: any) => m.id === id);
    expect(withSummary.latestSummary?.status).toBe("done");
    expect(withSummary.summaryExcerpt).toContain("Prompt length");
  });
});
