import { afterEach, describe, expect, test } from "bun:test";
import { db } from "../src/db";
import { extractCorrectionPair, mergeVocabulary, setSlideExtractorForTest } from "../src/services/flywheel";
import { app, memberClient, waitFor, worker } from "./helpers";

/** Minimal valid 100x80 baseline JPEG (SOI + SOF0 + EOI). */
function minimalJpeg(width = 100, height = 80): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0, len=11, 8-bit
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

afterEach(() => {
  setSlideExtractorForTest(null);
});

describe("multimodal accuracy flywheel", () => {
  test("mergeVocabulary preserves user terms, deduplicates, and respects budget", () => {
    const merged = mergeVocabulary("NTU COOL, PyTorch", ["pytorch", "Kubernetes", "Qwen3-ASR", "NTU COOL"], 60);
    expect(merged).toBe("NTU COOL, PyTorch, Kubernetes, Qwen3-ASR");
  });

  test("extractCorrectionPair pinpoints targeted CJK and English substitutions", () => {
    expect(extractCorrectionPair("我們今天部署到庫伯內提斯上面", "我們今天部署到Kubernetes上面")).toEqual({
      wrong: "庫伯內提斯",
      right: "Kubernetes",
    });
    expect(extractCorrectionPair("Check the Qwen model output", "Check the Qwen3-ASR model output")).toEqual({
      wrong: "Qwen",
      right: "Qwen3-ASR",
    });
    // Full rewrite is ignored
    expect(extractCorrectionPair("Hello world this is one completely different sentence here", "Totally rewritten brand new text without overlap")).toBeNull();
  });

  test("slide OCR auto-injects vocabulary before ASR and speaker hints auto-name speakers after diarization", async () => {
    const alice = await memberClient("alice-flywheel");

    setSlideExtractorForTest(async (slides) => ({
      terms: ["Mediabunny", "pyannoteAI", "NTU COOL"],
      perSlide: Object.fromEntries(
        slides.map((s) => [s.id, { terms: ["Mediabunny", "pyannoteAI"], text: "Architecture overview using Mediabunny" }]),
      ),
    }));

    const audio = new Uint8Array(64);
    const created = await alice.post("/api/meetings", {
      title: "Architecture Sync",
      file: { name: "sync.wav", size: audio.length, type: "audio/wav" },
      options: { vocabulary: "MeetingMinutes" },
      speakerHints: [
        { at: 2.0, name: "陳小明", confidence: 1 },
        { at: 6.0, name: "陳小明", confidence: 1 },
        { at: 15.0, name: "Grace Lin", confidence: 1 },
        { at: 18.0, name: "Grace Lin", confidence: 1 },
      ],
    });
    expect(created.status).toBe(201);
    const { meeting } = (await created.json()) as any;

    // Upload audio + 1 slide before completing
    await alice.req("PUT", `/api/meetings/${meeting.id}/upload?offset=0`, {
      body: audio,
      headers: { "content-type": "application/octet-stream" },
    });
    const slideRes = await alice.req("POST", `/api/meetings/${meeting.id}/slides?at=1.0&key=slide_key_0001`, {
      body: minimalJpeg(320, 180),
      headers: { "content-type": "image/jpeg" },
    });
    expect(slideRes.status).toBe(201);

    // Completing upload triggers slide vocabulary extraction BEFORE worker claims the job!
    const doneUpload = await alice.post(`/api/meetings/${meeting.id}/upload/complete`);
    expect(doneUpload.status).toBe(200);

    const job = await waitFor(async () => {
      const r = await worker.call("/jobs/claim", { workerId: "fw-worker", info: {} });
      if (r.status === 204) return null;
      const { job } = (await r.json()) as any;
      if (job.meetingId === meeting.id) return job;
      await worker.call(`/jobs/${job.jobId}/fail`, { workerId: "fw-worker", error: "wrong", retryable: false });
      return null;
    });

    // Worker received both user vocabulary AND slide-discovered terms!
    expect(job.options.vocabulary).toContain("MeetingMinutes");
    expect(job.options.vocabulary).toContain("Mediabunny");
    expect(job.options.vocabulary).toContain("pyannoteAI");

    // Worker completes diarization with generic SPEAKER_00 / SPEAKER_01 + voice embeddings
    await worker.call(`/jobs/${job.jobId}/complete`, {
      workerId: "fw-worker",
      result: {
        durationSec: 30,
        language: "Chinese",
        hasVideo: false,
        hasPlayback: false,
        hasPeaks: false,
        speakers: ["SPEAKER_00", "SPEAKER_01"],
        voiceModel: "pyannote-test",
        voices: {
          SPEAKER_00: { embedding: [1, 0, 0, 0, 0, 0, 0, 0], speechSec: 12 },
          SPEAKER_01: { embedding: [0, 1, 0, 0, 0, 0, 0, 0], speechSec: 12 },
        },
        segments: [
          { start: 0, end: 10, speaker: "SPEAKER_00", text: "今天我們介紹庫伯內提斯部署架構" },
          { start: 12, end: 24, speaker: "SPEAKER_01", text: "好的我們下週開始測試" },
        ],
      },
    });

    // Speaker hints aligned with diarization: strangers were auto-named AND enrolled in voice profiles!
    const detail = ((await (await alice.get(`/api/meetings/${meeting.id}`)).json()) as any).meeting;
    const names = new Map(detail.speakers.map((s: any) => [s.key, s.name]));
    expect(names.get("SPEAKER_00")).toBe("陳小明");
    expect(names.get("SPEAKER_01")).toBe("Grace Lin");
    expect(detail.slideVocabulary).toContain("Mediabunny");

    const voices = ((await (await alice.get("/api/voices")).json()) as any).profiles;
    expect(voices.some((p: any) => p.name === "陳小明")).toBe(true);
    expect(voices.some((p: any) => p.name === "Grace Lin")).toBe(true);

    // Manual edit teaches the glossary distillation flywheel!
    const segId = detail.segments[0].id;
    await alice.patch(`/api/meetings/${meeting.id}/segments/${segId}`, {
      text: "今天我們介紹Kubernetes部署架構",
    });

    const sugRes = await alice.get("/api/glossaries/suggestions");
    const suggestions = ((await sugRes.json()) as any).suggestions;
    expect(suggestions.some((s: any) => s.term === "Kubernetes")).toBe(true);
    expect(suggestions.some((s: any) => s.term === "Mediabunny")).toBe(true);

    // Accept Kubernetes into a new glossary -> disappears from suggestions
    const accRes = await alice.post("/api/glossaries/suggestions/accept", {
      terms: ["Kubernetes"],
      newGlossaryName: "Infra Terms",
    });
    expect(accRes.status).toBe(200);
    const accData = (await accRes.json()) as any;
    expect(accData.glossary.terms).toContain("Kubernetes");
    expect(accData.suggestions.some((s: any) => s.term === "Kubernetes")).toBe(false);

    // Dismiss Mediabunny -> disappears from suggestions
    const disRes = await alice.post("/api/glossaries/suggestions/dismiss", { term: "Mediabunny" });
    expect(((await disRes.json()) as any).suggestions.some((s: any) => s.term === "Mediabunny")).toBe(false);
  });

  test("MCP list_glossaries and upsert_glossary sync repo symbols with scope enforcement", async () => {
    const alice = await memberClient("alice-mcp-gl");
    const readTok = ((await (await alice.post("/api/me/mcp-tokens", { name: "Read", scope: "read" })).json()) as any).token;
    const rwTok = ((await (await alice.post("/api/me/mcp-tokens", { name: "RW", scope: "read_write" })).json()) as any).token;

    const call = (tok: string, name: string, args: Record<string, unknown>) =>
      app.fetch(
        new Request("http://mm.test/mcp", {
          method: "POST",
          headers: { host: "mm.test", authorization: `Bearer ${tok}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        }),
      );

    // Read-only token cannot upsert glossary
    const denied = (await (await call(readTok, "upsert_glossary", { name: "Repo", terms: ["Hono"] })).json()) as any;
    expect(denied.result.isError).toBe(true);

    // Read-write token creates then merges terms
    const created = (await (await call(rwTok, "upsert_glossary", { name: "Repo", terms: ["Hono", "Mediabunny"] })).json()) as any;
    expect(JSON.parse(created.result.content[0].text)).toMatchObject({
      action: "created",
      glossary: { name: "Repo", terms: ["Hono", "Mediabunny"] },
    });

    const merged = (await (await call(rwTok, "upsert_glossary", { name: "repo", terms: ["Qwen3-ASR"], mode: "merge" })).json()) as any;
    expect(JSON.parse(merged.result.content[0].text).glossary.terms).toEqual(["Hono", "Mediabunny", "Qwen3-ASR"]);

    const listed = (await (await call(readTok, "list_glossaries", {})).json()) as any;
    expect(JSON.parse(listed.result.content[0].text).glossaries.length).toBe(1);
  });
});
