import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { db } from "../src/db";
import { setHighlightGeneratorForTest } from "../src/services/highlights";
import { outbox } from "../src/services/mail";
import { setAllowLocalWebhookForTest } from "../src/services/pipelines";
import { detectEmphasisCues, setStudyGuideGeneratorForTest } from "../src/services/studyGuide";
import { BUILTIN_TEMPLATES } from "../src/services/templates";
import { Client, memberClient, waitFor, worker } from "./helpers";

let webhookServer: ReturnType<typeof Bun.serve>;
const webhookHits: { sig: string | null; body: any }[] = [];

beforeAll(() => {
  setAllowLocalWebhookForTest(true);
  webhookServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const raw = await req.text();
      webhookHits.push({ sig: req.headers.get("x-minutes-signature"), body: JSON.parse(raw) });
      return Response.json({ ok: true });
    },
  });
});

afterEach(() => {
  setHighlightGeneratorForTest(null);
  setStudyGuideGeneratorForTest(null);
});

afterAll(() => {
  setAllowLocalWebhookForTest(false);
  webhookServer.stop(true);
});

function minimalJpeg(width = 200, height = 120): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

async function seedMeetingWithSlide(c: Client, title: string, pipeline?: any) {
  const bytes = new Uint8Array(64);
  const res = await c.post("/api/meetings", {
    title,
    file: { name: "lecture.wav", size: bytes.length, type: "audio/wav" },
    ...(pipeline ? { pipeline } : {}),
  });
  const { meeting } = (await res.json()) as any;
  await c.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, {
    body: bytes,
    headers: { "content-type": "application/octet-stream" },
  });
  await c.req("POST", `/api/meetings/${meeting.id}/slides?at=2.0&key=study_slide_0001`, {
    body: minimalJpeg(),
    headers: { "content-type": "image/jpeg" },
  });
  await c.post(`/api/meetings/${meeting.id}/upload/complete`);
  const job = await waitFor(async () => {
    const r = await worker.call("/jobs/claim", { workerId: "studio-w", info: {} });
    if (r.status === 204) return null;
    const { job } = (await r.json()) as any;
    if (job.meetingId === meeting.id) return job;
    await worker.call(`/jobs/${job.jobId}/fail`, { workerId: "studio-w", error: "wrong", retryable: false });
    return null;
  });
  await worker.call(`/jobs/${job.jobId}/complete`, {
    workerId: "studio-w",
    result: {
      durationSec: 120,
      language: "Chinese",
      hasVideo: false,
      hasPlayback: false,
      hasPeaks: false,
      speakers: ["SPEAKER_00"],
      segments: [
        { start: 0, end: 12, speaker: "SPEAKER_00", text: "今天要講解注意力機制的核心公式，期中考必考這個推導。" },
        { start: 15, end: 32, speaker: "SPEAKER_00", text: "我們最後決議先採用 FlashAttention 並在週五前完成壓測。" },
      ],
    },
  });
  const sumId = `sum_${Math.random().toString(36).slice(2, 10)}`;
  const t = Date.now();
  db.query(
    `INSERT INTO summaries (id, meeting_id, created_by, template_id, template_name, prompt, output_language, status, content, created_at, finished_at)
     SELECT $id, id, owner_id, 'builtin-minutes', 'Meeting minutes', 'p', 'zh-TW', 'done', '# Lecture\n\n## Summary\nCovered FlashAttention.\n\n## Action items\n- Alice: Run benchmark (due: Friday) [00:00:15]', $t, $t
     FROM meetings WHERE id = $m`,
  ).run({ id: sumId, m: meeting.id, t });
  return meeting.id as string;
}

describe("highlight reels, study guide, Anki .apkg, diagram template & pipelines", () => {
  test("built-in visual diagram template is registered", () => {
    expect(BUILTIN_TEMPLATES.some((t) => t.id === "builtin-diagram")).toBe(true);
  });

  test("highlight reel snaps clips to exact segment boundaries, links slides, and supports editing/deletion", async () => {
    const alice = await memberClient("alice-hl");
    const bob = await memberClient("bob-hl");
    const meetingId = await seedMeetingWithSlide(alice, "AI Systems Lecture");

    setHighlightGeneratorForTest(async () => ({
      title: "AI Systems 精華",
      clips: [
        { startSec: 1, endSec: 11, speaker: null, quote: "", label: "必考重點", reason: "期中考必考" },
        { startSec: 16, endSec: 30, speaker: null, quote: "", label: "最終決議", reason: "決定採用 FlashAttention" },
      ],
    }));

    const postRes = await alice.post(`/api/meetings/${meetingId}/highlights`, { targetSec: 60 });
    expect(postRes.status).toBe(201);
    const { reel } = (await postRes.json()) as any;

    const doneReel = await waitFor(async () => {
      const r = (await (await alice.get(`/api/meetings/${meetingId}/highlights`)).json()) as any;
      const found = r.reels.find((x: any) => x.id === reel.id);
      return found?.status === "done" ? found : null;
    });

    expect(doneReel.clips.length).toBe(2);
    // Snapped to exact segment boundaries [0, 12] and [15, 32]
    expect(doneReel.clips[0].startSec).toBe(0);
    expect(doneReel.clips[0].endSec).toBe(12);
    expect(doneReel.clips[1].slideId).toBeTruthy();

    // Cross-user isolation
    expect((await bob.get(`/api/meetings/${meetingId}/highlights`)).status).toBe(404);

    // Edit clips (keep only clip 1)
    const patchRes = await alice.patch(`/api/meetings/${meetingId}/highlights/${reel.id}`, {
      clips: [doneReel.clips[1]],
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as any).reel.clips.length).toBe(1);

    // Delete reel
    expect((await alice.del(`/api/meetings/${meetingId}/highlights/${reel.id}`)).status).toBe(200);
  });

  test("study guide detects exam cues and exports genuine binary Anki .apkg with embedded slide image", async () => {
    const alice = await memberClient("alice-study");
    const meetingId = await seedMeetingWithSlide(alice, "Deep Learning 101");

    const detail = ((await (await alice.get(`/api/meetings/${meetingId}`)).json()) as any).meeting;
    const cues = detectEmphasisCues(
      detail.segments.map((s: any, idx: number) => ({
        id: s.id,
        meeting_id: meetingId,
        idx,
        start_sec: s.start,
        end_sec: s.end,
        speaker: s.speaker,
        text: s.text,
        edited: 0,
        original_text: null,
      })),
    );
    expect(cues.length).toBe(1);
    expect(["必考", "核心公式", "期中考"]).toContain(cues[0]!.cue);

    const slideId = detail.slides[0].id as string;
    setStudyGuideGeneratorForTest(async () => ({
      overview: "Scaled dot-product attention overview",
      slides: [
        {
          slideId,
          slideIndex: 0,
          atSec: 2,
          endSec: 120,
          title: "Attention Mechanism",
          bullets: ["Scales dot product by sqrt(d_k)"],
          formulas: ["\\text{Attention}(Q,K,V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V"],
          examTips: ["期中考必考推導 [00:00:00]"],
        },
      ],
      flashcards: [
        {
          id: "fc1",
          front: "Write the scaled dot-product attention formula.",
          back: "$\\text{softmax}(QK^T/\\sqrt{d_k})V$",
          slideId,
          timestampSec: 2,
          tags: ["attention", "midterm"],
        },
      ],
    }));

    const postRes = await alice.post(`/api/meetings/${meetingId}/study-guide`, {});
    expect(postRes.status).toBe(201);

    const ready = await waitFor(async () => {
      const r = (await (await alice.get(`/api/meetings/${meetingId}/study-guide`)).json()) as any;
      return r.studyGuide?.status === "done" ? r.studyGuide : null;
    });
    expect(ready.flashcards.length).toBe(1);

    // Download genuine .apkg ZIP archive
    const apkgRes = await alice.get(`/api/meetings/${meetingId}/study-guide/anki.apkg`);
    expect(apkgRes.status).toBe(200);
    const buf = new Uint8Array(await apkgRes.arrayBuffer());
    // PKZIP local header magic "PK\x03\x04"
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
    expect(buf[2]).toBe(0x03);
    expect(buf[3]).toBe(0x04);
    const asLatin1 = Buffer.from(buf).toString("latin1");
    expect(asLatin1).toContain("collection.anki2");
    expect(asLatin1).toContain("media");
    expect(asLatin1).toContain(`mm_slide_${slideId}.jpg`);

    // TSV export works too
    const tsvRes = await alice.get(`/api/meetings/${meetingId}/study-guide/anki.tsv`);
    expect(tsvRes.status).toBe(200);
    expect(await tsvRes.text()).toContain("scaled dot-product attention");
  });

  test("post-meeting pipeline encrypts webhook secret, runs email + signed webhook + highlights, and records step history", async () => {
    const alice = await memberClient("alice-pipe");
    const secret = "super_webhook_hmac_secret_123";
    const url = `http://127.0.0.1:${webhookServer.port}/hook`;
    const beforeMail = outbox.length;

    const meetingId = await seedMeetingWithSlide(alice, "Release Sync", {
      autoHighlights: { enabled: true, targetSec: 60 },
      notifyEmail: { enabled: true, recipients: ["team@example.com"] },
      webhook: { enabled: true, kind: "generic", url, secret },
    });

    // Secret must never be returned in meeting detail
    const detail = ((await (await alice.get(`/api/meetings/${meetingId}`)).json()) as any).meeting;
    expect(detail.pipeline.webhook.hasSecret).toBe(true);
    expect(JSON.stringify(detail)).not.toContain(secret);

    // Presets also store & mask pipeline secrets
    const presetRes = await alice.post("/api/presets", {
      name: "Team Auto Preset",
      options: { language: "auto", diarize: true, numSpeakers: null, minSpeakers: null, maxSpeakers: null, vocabulary: "", script: "zh-TW", refine: false },
      summary: null,
      pipeline: { webhook: { enabled: true, kind: "generic", url, secret } },
      isDefault: false,
    });
    expect(presetRes.status).toBe(201);
    const presetJson = await presetRes.json();
    expect((presetJson as any).preset.pipeline.webhook.hasSecret).toBe(true);
    expect(JSON.stringify(presetJson)).not.toContain(secret);

    // Run pipeline manually and check HMAC signature + email outbox + run log
    const runRes = await alice.post(`/api/meetings/${meetingId}/pipeline/run`, {});
    expect(runRes.status).toBe(200);
    const { run } = (await runRes.json()) as any;
    expect(run.status).toBe("done");
    expect(run.steps.map((s: any) => s.step)).toEqual(["highlights", "email", "webhook"]);
    expect(outbox.length).toBeGreaterThan(beforeMail);
    expect(outbox[outbox.length - 1]!.to).toBe("team@example.com");

    const hit = webhookHits[webhookHits.length - 1]!;
    expect(hit.body.event).toBe("meeting.completed");
    expect(hit.body.meeting.id).toBe(meetingId);
    const expectedSig = `sha256=${createHmac("sha256", secret).update(JSON.stringify(hit.body)).digest("hex")}`;
    expect(hit.sig).toBe(expectedSig);
  });
});
