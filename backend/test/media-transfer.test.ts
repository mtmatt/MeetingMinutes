import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db } from "../src/db";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { meetingDir } from "../src/services/meetings";
import { TRANSFER_FILE, ffmpegBin, probeOriginal, transferTuning, transfersSettled } from "../src/services/mediaTransfer";
import { resetWakeState, wakeSweep } from "../src/services/workerWake";
import { adminClient, app, memberClient, type Client } from "./helpers";

async function call(token: string, method: string, path: string, json?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const url = path.startsWith("/internal/") ? path : `/internal${path}`;
  return app.fetch(new Request(`http://mm.test${url}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }));
}

async function enroll(name: string) {
  const admin = await adminClient();
  const created = (await (await admin.post("/api/admin/worker-keys", { name })).json()) as any;
  const got = (await (await call("", "POST", "/enroll", { code: created.code })).json()) as any;
  return { id: got.workerId as string, token: got.token as string };
}

async function upload(c: Client, name: string, bytes: Uint8Array) {
  const { meeting } = (await (await c.post("/api/meetings", { title: name, file: { name, size: bytes.length } })).json()) as any;
  // In chunks, as the upload page sends them (1 MB in tests).
  for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
    const chunk = bytes.slice(offset, offset + 1024 * 1024);
    const res = await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=${offset}`, { body: chunk, headers: { "content-type": "application/octet-stream" } });
    expect(res.status).toBe(200);
  }
  expect((await c.post(`/api/meetings/${meeting.id}/upload/complete`)).status).toBe(200);
  return meeting.id as string;
}

async function claim(token: string, workerId: string, meetingId: string) {
  for (let i = 0; i < 40; i++) {
    const res = await call(token, "POST", "/jobs/claim", { workerId, kinds: ["transcribe"] });
    if (res.status === 204) {
      // Its audio-only copy is being made: not handed out until it is ready.
      if (i < 39) await transfersSettled();
      continue;
    }
    const { job } = (await res.json()) as any;
    if (job.meetingId === meetingId) return job;
    await call(token, "POST", `/jobs/${job.jobId}/fail`, { workerId, error: "not this test", retryable: false });
  }
  return null;
}

const ffmpeg = ffmpegBin();
const original = transferTuning.minOriginalBytes;

describe("reading an original's header", () => {
  test("finds the bitrate and whether there is video", () => {
    const audio = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'meeting.m4a':",
      "  Duration: 03:01:28.30, start: 0.000000, bitrate: 64 kb/s",
      "  Stream #0:0[0x1](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, mono, fltp, 62 kb/s (default)",
      "  Stream #0:1[0x0]: Video: mjpeg (Baseline), yuvj420p, 600x600, 90k tbr (attached pic)",
    ].join("\n");
    expect(probeOriginal(audio, 88_200_000)).toEqual({ hasVideo: false, kbps: 64, durationSec: 10888.3 });
    const video = "  Duration: 00:10:00.00, start: 0.000000, bitrate: 2150 kb/s\n  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080\n  Stream #0:1: Audio: aac, 48000 Hz, stereo";
    expect(probeOriginal(video, 1)).toEqual({ hasVideo: true, kbps: 2150, durationSec: 600 });
    // No bitrate in the header: from the size and duration (100 s, 1.6 MB: 128 kbit/s).
    const noRate = "  Duration: 00:01:40.00, start: 0.000000, bitrate: N/A\n  Stream #0:0: Audio: opus, 48000 Hz, mono";
    expect(probeOriginal(noRate, 1_600_000)).toEqual({ hasVideo: false, kbps: 128, durationSec: 100 });
    expect(probeOriginal("not media", 1)).toEqual({ hasVideo: null, kbps: null, durationSec: null });
  });
});

describe.skipIf(!ffmpeg)("the audio-only copy a remote worker downloads", () => {
  let video: Uint8Array;
  let compressed: Uint8Array;
  beforeAll(() => {
    // Ten seconds of a moving picture with a tone: a "screen recording".
    const dir = mkdtempSync(join(tmpdir(), "mm-transfer-"));
    const file = join(dir, "screen.mp4");
    const made = Bun.spawnSync([
      ffmpeg!, "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
      "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "2M", "-c:a", "aac", "-b:a", "128k", "-shortest", file,
    ]); // prettier-ignore
    expect(made.exitCode).toBe(0);
    video = new Uint8Array(readFileSync(file));
    // Thirty seconds of already-compressed speech-like audio, as a phone records it.
    const m4a = join(dir, "phone.m4a");
    const audio = Bun.spawnSync([
      ffmpeg!, "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=30",
      "-ac", "1", "-c:a", "aac", "-b:a", "64k", m4a,
    ]); // prettier-ignore
    expect(audio.exitCode).toBe(0);
    compressed = new Uint8Array(readFileSync(m4a));
    transferTuning.minOriginalBytes = 1024;
  });
  afterAll(() => {
    transferTuning.minOriginalBytes = original;
  });

  test("is made when the job is claimed, sent instead of the original, and keeps the video known", async () => {
    const owner = await memberClient("transfer-owner");
    const id = await upload(owner, "screen.mp4", video);
    const { id: keyId, token } = await enroll("Far away GPU");
    const wid = `${keyId}-gpu0`;
    const job = await claim(token, wid, id);
    const url = `${job.media.transfer.url}&workerId=${wid}`;

    // While it is being made: ask again shortly.
    const first = await call(token, "GET", url);
    if (first.status === 202) {
      expect(first.headers.get("retry-after")).toBe("3");
      await transfersSettled();
    }
    const res = await call(token, "GET", url);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-mm-media")).toBe("transfer");
    expect(res.headers.get("content-type")).toBe("audio/ogg");
    const copy = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(copy.slice(0, 4))).toBe("OggS");
    expect(copy.length).toBeLessThan(video.length / 5);
    // Resumable like the original.
    const part = await app.fetch(
      new Request(`http://mm.test${url}`, { headers: { authorization: `Bearer ${token}`, range: "bytes=100-" } }),
    );
    expect(part.status).toBe(206);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(copy.slice(100));
    // The original is still there for older workers.
    const whole = await call(token, "GET", `${job.media.url}?workerId=${wid}`);
    expect(whole.headers.get("x-mm-media")).toBe("original");
    expect((await whole.arrayBuffer()).byteLength).toBe(video.length);

    // The worker saw only audio; the server knows the original was a video.
    const done = await call(token, "POST", `/jobs/${job.jobId}/complete`, {
      workerId: wid,
      result: {
        durationSec: 10, language: "Chinese", hasVideo: false, hasPlayback: false, hasPeaks: false,
        speakers: ["SPEAKER_00"], segments: [{ start: 0, end: 3, speaker: "SPEAKER_00", text: "畫面錄影。" }],
      },
    }); // prettier-ignore
    expect(done.status).toBe(200);
    const m = ((await (await owner.get(`/api/meetings/${id}`)).json()) as any).meeting;
    expect(m.media.hasVideo).toBe(true);
    // Done with: the copy is removed.
    expect(existsSync(join(meetingDir(id), TRANSFER_FILE))).toBe(false);
    expect(existsSync(join(meetingDir(id), "transfer.json"))).toBe(false);
  });

  test("caps the transfer encode duration at maxAudioSec (+2s slack)", async () => {
    const savedMax = transferTuning.maxAudioSec;
    transferTuning.maxAudioSec = 1; // 1 + 2 = 3s cap on the 10s test video
    try {
      const owner = await memberClient("transfer-cap");
      const id = await upload(owner, "long.mp4", video);
      const { id: keyId, token } = await enroll("Cap GPU");
      const wid = `${keyId}-gpu0`;
      const job = await claim(token, wid, id);
      const url = `${job.media.transfer.url}&workerId=${wid}`;
      const first = await call(token, "GET", url);
      if (first.status === 202) await transfersSettled();
      const res = await call(token, "GET", url);
      expect(res.status).toBe(200);
      const oggPath = join(meetingDir(id), TRANSFER_FILE);
      const probe = Bun.spawnSync([ffmpeg!, "-hide_banner", "-i", oggPath], { stderr: "pipe" });
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr.toString());
      expect(m).not.toBeNull();
      const sec = Number(m![1]) * 3600 + Number(m![2]) * 60 + Number(m![3]);
      // 10s source capped to ~3s (1s limit + 2s slack), never the full 10s.
      expect(sec).toBeLessThan(5);
      await call(token, "POST", `/jobs/${job.jobId}/fail`, { workerId: wid, error: "done testing cap", retryable: false });
    } finally {
      transferTuning.maxAudioSec = savedMax;
    }
  });
  test("a worker elsewhere is not handed a recording until its copy is ready", async () => {
    const owner = await memberClient("transfer-hold");
    const id = await upload(owner, "screen.mp4", video);
    db.query("UPDATE jobs SET status = 'canceled' WHERE status = 'queued' AND meeting_id != $m").run({ m: id });
    const { id: keyId, token } = await enroll("Busy GPU");
    const wid = `${keyId}-gpu0`;
    // The first claim starts the copy and gets nothing; once it is made, the job is handed out ready.
    expect((await call(token, "POST", "/jobs/claim", { workerId: wid, kinds: ["transcribe"] })).status).toBe(204);
    await transfersSettled();
    const res = await call(token, "POST", "/jobs/claim", { workerId: wid, kinds: ["transcribe"] });
    expect(res.status).toBe(200);
    const { job } = (await res.json()) as any;
    expect(job.meetingId).toBe(id);
    expect((await call(token, "GET", `${job.media.transfer.url}&workerId=${wid}`)).status).toBe(200);
    await call(token, "POST", `/jobs/${job.jobId}/fail`, { workerId: wid, error: "done testing", retryable: false });
  });

  test("already-compressed audio is sent as it is, without making a copy", async () => {
    const owner = await memberClient("transfer-phone");
    const id = await upload(owner, "phone.m4a", compressed);
    const { id: keyId, token } = await enroll("Phone GPU");
    const wid = `${keyId}-gpu0`;
    const job = await claim(token, wid, id);
    const url = `${job.media.transfer.url}&workerId=${wid}`;
    const first = await call(token, "GET", url);
    if (first.status === 202) await transfersSettled();
    const res = await call(token, "GET", url);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-mm-media")).toBe("original");
    expect((await res.arrayBuffer()).byteLength).toBe(compressed.length);
    expect(existsSync(join(meetingDir(id), TRANSFER_FILE))).toBe(false);
    expect(JSON.parse(readFileSync(join(meetingDir(id), "transfer.json"), "utf8"))).toMatchObject({ use: "original", hasVideo: false });
    await call(token, "POST", `/jobs/${job.jobId}/fail`, { workerId: wid, error: "done testing", retryable: false });
  });

  test("a worker started on demand is woken only once the copy is ready", async () => {
    const calls: unknown[] = [];
    const stand = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        calls.push(await req.json().catch(() => null));
        return new Response("ok");
      },
    });
    const admin = await adminClient();
    const { id: keyId } = await enroll("Modal waits");
    try {
      resetWakeState();
      expect((await admin.req("PUT", `/api/admin/worker-wake/${keyId}`, { json: { url: `http://127.0.0.1:${stand.port}/wake` } })).status).toBe(200);
      const owner = await memberClient("transfer-wake");
      const id = await upload(owner, "screen.mp4", video);
      db.query("UPDATE jobs SET status = 'canceled' WHERE status = 'queued' AND meeting_id != $m").run({ m: id });
      // The copy is started, and nobody is called while it is made.
      expect(await wakeSweep()).toEqual([]);
      expect(calls).toHaveLength(0);
      await transfersSettled();
      // Ready: called at once, without waiting for the next sweep.
      for (let i = 0; i < 50 && calls.length === 0; i++) await Bun.sleep(20);
      expect(calls).toHaveLength(1);
      expect(existsSync(join(meetingDir(id), TRANSFER_FILE))).toBe(true);
    } finally {
      await admin.req("PUT", `/api/admin/worker-wake/${keyId}`, { json: { url: null } });
      db.query("UPDATE jobs SET status = 'canceled' WHERE status = 'queued'").run();
      resetWakeState();
      stand.stop(true);
    }
  });
});
