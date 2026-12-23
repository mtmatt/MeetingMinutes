import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { db } from "../src/db";
import { extractCorrectionPair } from "../src/services/flywheel";
import { setHighlightGeneratorForTest, snapClipToSegments } from "../src/services/highlights";
import { outbox } from "../src/services/mail";
import { setAllowLocalWebhookForTest, preparePipelineForStore } from "../src/services/pipelines";
import { extractDecisions } from "../src/services/series";
import { buildAnkiApkg, buildAnkiTsv, detectEmphasisCues, setStudyGuideGeneratorForTest } from "../src/services/studyGuide";
import { isForbiddenIp, isLoopbackIp, isPrivateIp } from "../src/services/summarySettings";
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
    // Give alice a verified email so C2 allows recaps to her own address while blocking arbitrary third parties
    const aliceEmail = "alice-pipe@example.com";
    db.query("UPDATE users SET email = $e, email_verified_at = $t WHERE username = 'alice-pipe'").run({
      e: aliceEmail,
      t: Date.now(),
    });
    const secret = "super_webhook_hmac_secret_123";
    const url = `http://127.0.0.1:${webhookServer.port}/hook`;
    const beforeMail = outbox.length;

    const meetingId = await seedMeetingWithSlide(alice, "Release Sync", {
      autoHighlights: { enabled: true, targetSec: 60 },
      notifyEmail: { enabled: true, recipients: [aliceEmail, "stranger@example.com"] },
      webhook: { enabled: true, kind: "generic", url, secret },
    });

    // Secret must never be returned in meeting detail
    const detail = ((await (await alice.get(`/api/meetings/${meetingId}`)).json()) as any).meeting;
    expect(detail.pipeline.webhook.hasSecret).toBe(true);
    expect(JSON.stringify(detail)).not.toContain(secret);

    // Presets also store & mask pipeline secrets, and creating a meeting with presetId inherits the encrypted secret (H2)
    const presetRes = await alice.post("/api/presets", {
      name: "Team Auto Preset",
      options: { language: "auto", diarize: true, numSpeakers: null, minSpeakers: null, maxSpeakers: null, vocabulary: "", script: "zh-TW", refine: false },
      summary: null,
      pipeline: { webhook: { enabled: true, kind: "generic", url, secret } },
      isDefault: false,
    });
    expect(presetRes.status).toBe(201);
    const presetJson = (await presetRes.json()) as any;
    expect(presetJson.preset.pipeline.webhook.hasSecret).toBe(true);
    expect(JSON.stringify(presetJson)).not.toContain(secret);

    const inheritedRes = await alice.post("/api/meetings", {
      title: "Inherited Secret Meeting",
      file: { name: "a.wav", size: 64, type: "audio/wav" },
      presetId: presetJson.preset.id,
      pipeline: { webhook: { enabled: true, kind: "generic", url } },
    });
    expect(inheritedRes.status).toBe(201);
    const inheritedMeeting = ((await inheritedRes.json()) as any).meeting;
    const inheritedDetail = ((await (await alice.get(`/api/meetings/${inheritedMeeting.id}`)).json()) as any).meeting;
    expect(inheritedDetail.pipeline.webhook.hasSecret).toBe(true);

    // Run pipeline manually and check HMAC signature + email outbox (only verified owner email) + run log
    const runRes = await alice.post(`/api/meetings/${meetingId}/pipeline/run`, {});
    expect(runRes.status).toBe(200);
    const { run } = (await runRes.json()) as any;
    expect(run.status).toBe("done");
    expect(run.steps.map((s: any) => s.step)).toEqual(["highlights", "email", "webhook"]);
    expect(outbox.length).toBe(beforeMail + 1);
    expect(outbox[outbox.length - 1]!.to).toBe(aliceEmail);

    const hit = webhookHits[webhookHits.length - 1]!;
    expect(hit.body.event).toBe("meeting.completed");
    expect(hit.body.meeting.id).toBe(meetingId);
    const expectedSig = `sha256=${createHmac("sha256", secret).update(JSON.stringify(hit.body)).digest("hex")}`;
    expect(hit.sig).toBe(expectedSig);
  });

  test("regression guards: prepaid 402 (C1), Anki 26.11 deck fields & deterministic IDs (H1), clip snapping (H8), Chinese headings (M5), single-char CJK edit (M6)", async () => {
    // C1: prepaid user with 0 credits cannot trigger uncharged LLM endpoints
    const zeroUser = await memberClient("zero-prepaid");
    const meetingId = await seedMeetingWithSlide(zeroUser, "Zero Credit Meeting");
    db.query("UPDATE users SET billing = 'prepaid', credits = 0 WHERE username = 'zero-prepaid'").run();
    expect((await zeroUser.post(`/api/meetings/${meetingId}/highlights`, { targetSec: 60 })).status).toBe(402);
    expect((await zeroUser.post(`/api/meetings/${meetingId}/study-guide`, {})).status).toBe(402);
    expect((await zeroUser.post(`/api/meetings/${meetingId}/slides/extract-terms`, {})).status).toBe(402);
    const sRes = await zeroUser.post("/api/series", { name: "Prepaid Series" });
    const seriesId = ((await sRes.json()) as any).series.id as string;
    await zeroUser.patch(`/api/meetings/${meetingId}`, { seriesId });
    expect((await zeroUser.post(`/api/series/${seriesId}/sync`, { useLlm: true })).status).toBe(402);
    expect((await zeroUser.post(`/api/series/${seriesId}/briefing`, {})).status).toBe(402);

    // H1: buildAnkiApkg is deterministic and includes required Anki 26.11 deck fields
    const cards: any[] = [{ id: "card_1", front: "Q1", back: "A1", slideId: null, timestampSec: 1, tags: ["t1"] }];
    const fakeMeeting: any = { id: "m_anki_test", title: "Anki Deck", owner_id: "u1" };
    const apkg1 = await buildAnkiApkg(fakeMeeting, cards);
    const apkg2 = await buildAnkiApkg(fakeMeeting, cards);
    const latin = Buffer.from(apkg1).toString("latin1");
    expect(latin).toContain('"newToday"');
    expect(latin).toContain('"revToday"');
    expect(latin).toContain('"lrnToday"');
    expect(latin).toContain('"timeToday"');
    expect(latin).toContain('"dyn":0');
    expect(latin).toContain('"conf":1');
    // Same meeting & card -> identical collection bytes length (deterministic IDs & GUIDs)
    expect(apkg1.length).toBe(apkg2.length);

    // Carbon H1: buildAnkiTsv HTML-escapes untrusted flashcard fields & neutralizes leading '#' directives
    const tsv = buildAnkiTsv([
      {
        id: "xss",
        front: "#notetype:Evil <script>pycmd('pwn')</script>",
        back: `<img src=x onerror="alert('x')">`,
        slideId: null,
        timestampSec: 0,
        tags: ["tag<1>"],
      },
    ]);
    expect(tsv.startsWith("#html:true\n#separator:tab\n")).toBe(true);
    expect(tsv).not.toContain("<script>");
    expect(tsv).not.toContain("<img ");
    expect(tsv).toContain("&num;notetype:Evil &lt;script&gt;");
    expect(tsv).toContain("&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;");

    // Carbon H4: preparePipelineForStore drops secretEnc when kind or url changes
    const prevPipe = preparePipelineForStore("u1", {
      webhook: { enabled: true, kind: "generic", url: "https://partner-a.example/hook", secret: "partner-a-secret" },
    });
    expect(prevPipe?.webhook?.secretEnc).toBeTruthy();
    const changedUrl = preparePipelineForStore(
      "u1",
      { webhook: { enabled: true, kind: "generic", url: "https://partner-b.example/hook" } },
      prevPipe,
    );
    expect(changedUrl?.webhook?.secretEnc).toBeNull();
    const changedKind = preparePipelineForStore(
      "u1",
      { webhook: { enabled: true, kind: "line", url: "", lineTargetId: "U123" } },
      prevPipe,
    );
    expect(changedKind?.webhook?.secretEnc).toBeNull();

    // Carbon M1: IPv6 NAT64 / SIIT / 6to4 / multicast SSRF bypasses are blocked
    expect(isForbiddenIp("64:ff9b::a9fe:a9fe")).toBe(true);
    expect(isPrivateIp("64:ff9b::10.0.0.1")).toBe(true);
    expect(isLoopbackIp("::ffff:0:127.0.0.1")).toBe(true);
    expect(isLoopbackIp("2002:7f00:0001::1")).toBe(true);
    expect(isForbiddenIp("ff02::1")).toBe(true);

    // H8: snapClipToSegments does not grab adjacent segment 0-30 when asked for 30-42
    const segs: any[] = [
      { id: 1, meeting_id: "m", idx: 0, start_sec: 0, end_sec: 30, speaker: "A", text: "Previous topic", edited: 0, original_text: null },
      { id: 2, meeting_id: "m", idx: 1, start_sec: 30, end_sec: 42, speaker: "B", text: "Target decision", edited: 0, original_text: null },
      { id: 3, meeting_id: "m", idx: 2, start_sec: 42, end_sec: 50, speaker: "C", text: "Next topic", edited: 0, original_text: null },
    ];
    const snapped = snapClipToSegments(segs, new Map(), 30, 42);
    expect(snapped).not.toBeNull();
    expect(snapped!.startSec).toBe(30);
    expect(snapped!.endSec).toBe(42);
    expect(snapped!.quote).toBe("Target decision");

    // M5: common Chinese and English decision headings
    expect(extractDecisions("## 決策\n- 採用方案 B [00:01:00]").length).toBe(1);
    expect(extractDecisions("## 重要決議\n- 延期一週發布 [00:02:00]").length).toBe(1);
    expect(extractDecisions("## Key decisions\n- Ship v2 on Friday").length).toBe(1);

    // M6: single-character Chinese correction learns full name
    const pair = extractCorrectionPair("今天請王小明報告進度", "今天請王曉明報告進度");
    expect(pair).not.toBeNull();
    expect(pair!.wrong).toContain("小明");
    expect(pair!.right).toContain("曉明");
  });
});
