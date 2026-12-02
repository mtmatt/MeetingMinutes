import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { db } from "../src/db";
import { jpegSize, slideTokens, slidesDir } from "../src/services/slides";
import { summaryInputTokens } from "../src/services/summarizer";
import type { MeetingRow } from "../src/types";
import { Client, adminClient, memberClient, worker } from "./helpers";

const WORKER = "gpu-slides";

/** A JPEG header of the given size (the server reads only the header, never decodes it). */
function jpeg(width: number, height: number, pad = 2000): Uint8Array {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, ...new Array(pad).fill(0x11), 0xff, 0xd9]);
}

async function claim(meetingId: string) {
  for (let i = 0; i < 60; i++) {
    const res = await worker.call("/jobs/claim", { workerId: WORKER, kinds: ["transcribe"] });
    if (res.status === 204) return null;
    const { job } = (await res.json()) as any;
    if (job.meetingId === meetingId) return job;
    await worker.call(`/jobs/${job.jobId}/fail`, { workerId: WORKER, error: "not this test", retryable: false });
  }
  return null;
}

async function uploading(c: Client, summary: unknown = null) {
  const bytes = new Uint8Array(1024).fill(7);
  const res = await c.post("/api/meetings", { title: "產品發表", file: { name: "talk.mp4", size: bytes.length }, summary });
  expect(res.status).toBe(201);
  const { meeting } = (await res.json()) as any;
  await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, { body: bytes, headers: { "content-type": "application/octet-stream" } });
  return meeting.id as string;
}

function sendSlide(c: Client, id: string, at: number, key: string, data: Uint8Array) {
  return c.req("POST", `/api/meetings/${id}/slides?at=${at}&key=${key}`, { body: data, headers: { "content-type": "image/jpeg" } });
}

async function transcribe(id: string, speech = true) {
  const job = await claim(id);
  expect(job).not.toBeNull();
  const done = await worker.call(`/jobs/${job.jobId}/complete`, {
    workerId: WORKER,
    result: {
      durationSec: 900,
      language: "Chinese",
      hasVideo: true,
      hasPlayback: false,
      hasPeaks: false,
      speakers: ["SPEAKER_00"],
      segments: speech
        ? [
            { start: 1, end: 5, speaker: "SPEAKER_00", text: "今天介紹新產品。" },
            { start: 300, end: 310, speaker: "SPEAKER_00", text: "這是價格。" },
          ]
        : [],
    },
  });
  expect(done.status).toBe(200);
}

async function waitSummary(c: Client, id: string) {
  for (let i = 0; i < 100; i++) {
    const { meeting } = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    const s = meeting.summaries[0];
    if (s && (s.status === "done" || s.status === "failed")) return s;
    await Bun.sleep(30);
  }
  throw new Error("summary did not finish");
}

describe("slides", () => {
  test("a picture costs what current Claude models count for it, or what older ones did, whichever is more", () => {
    // 28 x 28-pixel patches after fitting 2,576 px and 4,784 patches; older models width x height / 750 within 1,568 px and 1.15 MP.
    expect(slideTokens(1280, 720)).toBe(1229); // patches: 46 x 26 = 1,196; older: 1,229
    expect(slideTokens(1920, 1080)).toBe(2691); // 69 x 39
    expect(slideTokens(2560, 1440)).toBe(4784); // 92 x 52, the limit
    expect(slideTokens(3840, 2160)).toBeLessThanOrEqual(4784);
    expect(slideTokens(3840, 2160)).toBeGreaterThan(4600);
    expect(slideTokens(200, 200)).toBe(64);
  });

  test("a long turn is cut into lines of about a minute, each with its time", () => {
    const { renderTranscript } = require("../src/services/summarizer") as typeof import("../src/services/summarizer");
    const seg = (i: number, speaker: string) => ({ start_sec: i * 10, end_sec: i * 10 + 9, speaker, text: `第${i}句。` }) as never;
    const lines = renderTranscript([...Array.from({ length: 15 }, (_, i) => seg(i, "A")), seg(15, "B")], new Map([["A", "王"], ["B", "林"]])).split("\n");
    expect(lines.map((l) => l.slice(0, 13))).toEqual(["[00:00:00] 王:", "[00:01:00] 王:", "[00:02:00] 王:", "[00:02:30] 林:"]);
    expect(lines[0]).toBe("[00:00:00] 王: 第0句。 第1句。 第2句。 第3句。 第4句。 第5句。");
  });

  test("reads the size from a JPEG header and refuses other files", () => {
    expect(jpegSize(jpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(jpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 4, 0, 0, 0, 0, 0, 0]))).toBeNull();
    // A huge picture is scaled down first (see the token test above).
    expect(slideTokens(4000, 3000)).toBeLessThanOrEqual(4784);
  });

  test("pictures are added while uploading, checked, stored once, listed in order, served and deleted", async () => {
    const c = await memberClient("slides-owner");
    const id = await uploading(c);

    const first = await sendSlide(c, id, 300.5, "slide-key-0002", jpeg(1280, 720));
    expect(first.status).toBe(201);
    const a = ((await first.json()) as any).slide;
    expect(a).toMatchObject({ at: 300.5, width: 1280, height: 720 });
    // Sent again after a dropped connection: the same picture, stored once.
    const again = await sendSlide(c, id, 300.5, "slide-key-0002", jpeg(1280, 720));
    expect(((await again.json()) as any).slide.id).toBe(a.id);
    expect((await sendSlide(c, id, 2, "slide-key-0001", jpeg(1280, 720))).status).toBe(201);

    // Not a JPEG, too small, too large, no time, a bad id.
    expect((await sendSlide(c, id, 3, "slide-key-0003", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]))).status).toBe(415);
    expect((await sendSlide(c, id, 3, "slide-key-0004", jpeg(32, 32))).status).toBe(415);
    expect((await sendSlide(c, id, 3, "slide-key-0005", jpeg(4000, 3000))).status).toBe(415);
    expect((await sendSlide(c, id, 3, "slide-key-0006", jpeg(1280, 720, 1600 * 1024))).status).toBe(413);
    expect((await c.req("POST", `/api/meetings/${id}/slides?key=slide-key-0007`, { body: jpeg(1280, 720) })).status).toBe(422);
    expect((await sendSlide(c, id, 3, "x/../../y", jpeg(1280, 720))).status).toBe(422);

    // Someone else's meeting does not exist for them.
    const other = await memberClient("slides-other");
    expect((await sendSlide(other, id, 3, "slide-key-0008", jpeg(1280, 720))).status).toBe(404);
    expect((await other.get(`/api/meetings/${id}/slides/${a.id}`)).status).toBe(404);

    expect((await c.post(`/api/meetings/${id}/upload/complete`)).status).toBe(200);
    // Once the recording is in, no more pictures arrive.
    expect((await sendSlide(c, id, 4, "slide-key-0009", jpeg(1280, 720))).status).toBe(409);

    const { meeting } = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(meeting.slides.map((s: any) => s.at)).toEqual([2, 300.5]);

    const img = await c.get(`/api/meetings/${id}/slides/${a.id}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await img.arrayBuffer()).length).toBe(jpeg(1280, 720).length);

    expect((await c.del(`/api/meetings/${id}/slides/${a.id}`)).status).toBe(200);
    expect((await c.get(`/api/meetings/${id}/slides/${a.id}`)).status).toBe(404);
    const after = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    expect(after.meeting.slides).toHaveLength(1);

    // Several at once (the repeats the browser found): only this meeting's, each once.
    const status = (db.query("SELECT status FROM meetings WHERE id = $id").get({ id }) as { status: string }).status;
    db.query("UPDATE meetings SET status = 'uploading' WHERE id = $id").run({ id });
    for (const [k, at] of [["slide-key-0101", 10], ["slide-key-0102", 11], ["slide-key-0103", 12]] as const) {
      expect((await sendSlide(c, id, at, k, jpeg(1280, 720))).status).toBe(201);
    }
    db.query("UPDATE meetings SET status = $s WHERE id = $id").run({ id, s: status });
    const listed = ((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting.slides as { id: string; at: number }[];
    expect(listed.map((s) => s.at)).toEqual([2, 10, 11, 12]);
    const repeats = listed.filter((s) => s.at === 11 || s.at === 12).map((s) => s.id);
    // Not someone else's; nothing given; too many.
    expect((await other.post(`/api/meetings/${id}/slides/delete`, { ids: repeats })).status).toBe(404);
    expect((await c.post(`/api/meetings/${id}/slides/delete`, { ids: [] })).status).toBe(422);
    expect((await c.post(`/api/meetings/${id}/slides/delete`, { ids: Array.from({ length: 301 }, (_, i) => `x${i}`) })).status).toBe(422);
    const removed = await c.post(`/api/meetings/${id}/slides/delete`, { ids: [...repeats, repeats[0], "no-such-picture"] });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ deleted: 2 });
    const left = ((await (await c.get(`/api/meetings/${id}`)).json()) as any).meeting.slides as { at: number }[];
    expect(left.map((s) => s.at)).toEqual([2, 10]);
    for (const sid of repeats) expect((await c.get(`/api/meetings/${id}/slides/${sid}`)).status).toBe(404);

    // Deleting the meeting deletes its pictures.
    expect(existsSync(slidesDir(id))).toBe(true);
    expect((await c.del(`/api/meetings/${id}`)).status).toBe(200);
    expect(existsSync(slidesDir(id))).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM slides WHERE meeting_id = $m").get({ m: id })).toEqual({ n: 0 });
  });

  test("a summary is shown the slides with their times, unless asked not to; the estimate counts them", async () => {
    const admin = await adminClient();
    await admin.del("/api/admin/summarizer"); // the hosted model (the stand-in), which reads pictures
    const c = await memberClient("slides-summary");
    const id = await uploading(c, { templateId: null, prompt: "Write minutes.", outputLanguage: "zh-TW" });
    await sendSlide(c, id, 0, "slide-key-1001", jpeg(1280, 720));
    await sendSlide(c, id, 299, "slide-key-1002", jpeg(1280, 720, 4000));
    expect((await c.post(`/api/meetings/${id}/upload/complete`)).status).toBe(200);
    await transcribe(id);

    const auto = await waitSummary(c, id);
    expect(auto.status).toBe("done");
    expect(auto.withSlides).toBe(true);
    expect(auto.slidesSent).toBe(2);
    const prompt = readFileSync(process.env.FAKE_ANTHROPIC_PROMPT_FILE!, "utf8");
    expect(prompt).toContain("Slide 1, on screen from [00:00:00]:");
    expect(prompt).toContain("Slide 2, on screen from [00:04:59]:");
    expect(prompt.match(/<<image image\/jpeg \d+>>/g)).toHaveLength(2);
    expect(prompt).toContain("<slides>");
    // The pictures come before the instructions and the transcript.
    expect(prompt.indexOf("<<image")).toBeLessThan(prompt.indexOf("<transcript>"));

    const m = db.query<MeetingRow, { id: string }>("SELECT * FROM meetings WHERE id = $id").get({ id })!;
    expect(summaryInputTokens(m, "Write minutes.", true) - summaryInputTokens(m, "Write minutes.", false)).toBe(2 * (1229 + 16));

    // Asked without the slides.
    await c.del(`/api/meetings/${id}/summaries/${auto.id}`);
    const res = await c.post(`/api/meetings/${id}/summaries`, { templateId: null, prompt: "Write minutes.", outputLanguage: "zh-TW", slides: false });
    expect(res.status).toBe(201);
    const plain = await waitSummary(c, id);
    expect(plain.withSlides).toBe(false);
    expect(plain.slidesSent).toBeNull();
    expect(readFileSync(process.env.FAKE_ANTHROPIC_PROMPT_FILE!, "utf8")).not.toContain("<<image");
  });

  test("a meeting with as many slides as allowed and a transcript too long for the window: every request stays within it", async () => {
    const { SLIDE_LIMITS } = await import("../src/services/slides");
    const { estimateTokens } = await import("../src/services/localSummary");
    const admin = await adminClient();
    await admin.del("/api/admin/summarizer");
    const current = ((await (await admin.get("/api/admin/summarizer")).json()) as any).settings;
    // A small window, so the transcript is read in parts and each part gets only some of the slides.
    const CTX = 32_768;
    expect((await admin.req("PUT", "/api/admin/summarizer", { json: { ...current, provider: "api", api: { ...current.api, contextTokens: CTX } } })).status).toBe(200);
    try {
      const c = await memberClient("slides-many");
      const id = await uploading(c);
      // The browser sends at most 1280 px; the server takes pictures up to 2560 px.
      for (let i = 0; i < SLIDE_LIMITS.perMeeting; i++) {
        const big = i % 2 === 1;
        expect((await sendSlide(c, id, i * 3, `many-key-${i}`, big ? jpeg(2560, 1440, 300) : jpeg(1280, 720, 200))).status).toBe(201);
      }
      expect((await sendSlide(c, id, 999, "many-key-over", jpeg(1280, 720, 200))).status).toBe(409);
      expect((await c.post(`/api/meetings/${id}/upload/complete`)).status).toBe(200);
      const job = await claim(id);
      const segments = Array.from({ length: 900 }, (_, i) => ({
        start: i,
        end: i + 0.9,
        speaker: "SPEAKER_00",
        text: `第 ${i} 句：我們討論了投影片上的時程、預算與風險，以及下一步要怎麼分工與追蹤進度。`,
      }));
      const done = await worker.call(`/jobs/${job.jobId}/complete`, {
        workerId: WORKER,
        result: { durationSec: 900, language: "Chinese", hasVideo: true, hasPlayback: false, hasPeaks: false, speakers: ["SPEAKER_00"], segments },
      });
      expect(done.status).toBe(200);
      const log = `${process.env.FAKE_ANTHROPIC_PROMPT_FILE!}.log`;
      require("node:fs").writeFileSync(log, "");
      expect((await c.post(`/api/meetings/${id}/summaries`, { templateId: null, prompt: "Write minutes.", outputLanguage: "zh-TW" })).status).toBe(201);
      const s = await waitSummary(c, id);
      expect(s.status).toBe("done");
      const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { images: number[]; chars: number; maxTokens: number });
      // The pictures' base64 lengths tell them apart: the larger header padding is the 2560 px one.
      const big = Math.ceil((jpeg(2560, 1440, 300).length * 4) / 3);
      // Read in parts, then the notes merged: more than one request, the last without pictures.
      expect(calls.length).toBeGreaterThan(2);
      expect(calls[calls.length - 1]!.images).toHaveLength(0);
      // At most 50 of the 300 go to one summary, and only some of those fit beside the parts.
      expect(s.slidesSent).toBeGreaterThan(0);
      expect(s.slidesSent).toBeLessThanOrEqual(SLIDE_LIMITS.perSummary);
      expect(calls.reduce((n, x) => n + x.images.length, 0)).toBe(s.slidesSent);
      // Each request within the window, counting pictures at what current Claude models charge for them
      // (2560 x 1440: 92 x 52 patches of 28 px = 4,784 tokens; 1280 x 720: 46 x 26 = 1,196), text by the server's own estimate.
      // A lecture (one speaker, no pause) still has a time every minute, so each part of it is
      // shown the slides of its own stretch of the meeting, not only the first ones.
      for (const x of calls.slice(0, -1)) expect(x.images.length).toBeGreaterThan(0);
      const sizes = calls.map((x) => estimateTokens("字".repeat(Math.ceil(x.chars / 2))) + x.images.reduce((n, b) => n + (b >= big ? 4784 : 1196), 0) + x.maxTokens);
      console.log(calls.map((x, i) => `${x.images.length} pictures, ${sizes[i]} tokens`).join("\n"));
      for (const n of sizes) expect(n).toBeLessThanOrEqual(CTX);
    } finally {
      await admin.del("/api/admin/summarizer");
    }
  });

  test("slides the model shows are linked to the stored slides; others and outside pictures are dropped", async () => {
    const admin = await adminClient();
    await admin.del("/api/admin/summarizer");
    const c = await memberClient("slides-shown");
    const id = await uploading(c);
    await sendSlide(c, id, 5, "slide-key-3001", jpeg(1280, 720));
    await sendSlide(c, id, 60, "slide-key-3002", jpeg(1280, 720));
    expect((await c.post(`/api/meetings/${id}/upload/complete`)).status).toBe(200);
    await transcribe(id);
    const res = await c.post(`/api/meetings/${id}/summaries`, { templateId: null, prompt: "SHOW_SLIDES_PLEASE minutes", outputLanguage: "zh-TW" });
    expect(res.status).toBe(201);
    const s = await waitSummary(c, id);
    const { meeting } = (await (await c.get(`/api/meetings/${id}`)).json()) as any;
    const second = meeting.slides.find((x: any) => x.at === 60).id;
    expect(s.content).toContain(`![The cost table](slide:${second})`);
    // The model's "slide:9" (no such slide) is dropped. Matched whole: a stored slide's random id may start with 9.
    expect(s.content).not.toMatch(/slide:9\)/);
    expect(s.content.match(/slide:[\w-]+/g)).toEqual([`slide:${second}`]);
    expect(s.content).not.toContain("evil.example");
    // The prompt asked for it.
    expect(readFileSync(process.env.FAKE_ANTHROPIC_PROMPT_FILE!, "utf8")).toContain("![short description](slide:N)");
  });

  test("no speech: the summary is written from the slides, and is told so", async () => {
    const admin = await adminClient();
    await admin.del("/api/admin/summarizer");
    const c = await memberClient("slides-silent");
    const id = await uploading(c);
    await sendSlide(c, id, 3, "slide-key-4001", jpeg(1280, 720));
    await sendSlide(c, id, 40, "slide-key-4002", jpeg(1280, 720));
    expect((await c.post(`/api/meetings/${id}/upload/complete`)).status).toBe(200);
    await transcribe(id, false);
    const res = await c.post(`/api/meetings/${id}/summaries`, { templateId: null, prompt: "SHOW_SLIDES_PLEASE minutes", outputLanguage: "zh-TW" });
    expect(res.status).toBe(201);
    const s = await waitSummary(c, id);
    expect(s.status).toBe("done");
    expect(s.slidesSent).toBe(2);
    const prompt = readFileSync(process.env.FAKE_ANTHROPIC_PROMPT_FILE!, "utf8");
    expect(prompt).toContain("Speech: none was recognised");
    expect(prompt.match(/<<image /g)).toHaveLength(2);
    expect(s.content).toMatch(/!\[The cost table\]\(slide:[\w-]+\)/);
  });

  test("a model that refuses pictures writes the summary from the transcript alone", async () => {
    const admin = await adminClient();
    await admin.del("/api/admin/summarizer");
    const c = await memberClient("slides-refused");
    const id = await uploading(c);
    await sendSlide(c, id, 10, "slide-key-2001", jpeg(1280, 720));
    expect((await c.post(`/api/meetings/${id}/upload/complete`)).status).toBe(200);
    await transcribe(id);
    const res = await c.post(`/api/meetings/${id}/summaries`, { templateId: null, prompt: "NO_PICTURES_PLEASE minutes", outputLanguage: "zh-TW" });
    expect(res.status).toBe(201);
    const s = await waitSummary(c, id);
    expect(s.status).toBe("done");
    expect(s.slidesSent).toBeNull();
  });

  test("a local model is shown slides only when the administrator says it reads pictures", async () => {
    const admin = await adminClient();
    const cur = (await (await admin.get("/api/admin/summarizer")).json()) as any;
    const local = { ...cur.settings, provider: "local" };
    expect((await admin.req("PUT", "/api/admin/summarizer", { json: local })).status).toBe(200);
    let state = (await (await admin.get("/api/auth/state")).json()) as any;
    expect(state.summarizer.vision).toBe(false);
    expect((await admin.req("PUT", "/api/admin/summarizer", { json: { ...local, local: { ...local.local, vision: true } } })).status).toBe(200);
    state = (await (await admin.get("/api/auth/state")).json()) as any;
    expect(state.summarizer.vision).toBe(true);
    await admin.del("/api/admin/summarizer");
  });
});
