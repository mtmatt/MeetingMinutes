/**
 * Browser-side Verbatim Highlight Reel exporters:
 * 1) Lossless spliced audio download via Mediabunny (reuses `cutAudio` with complement ranges — zero re-encoding!).
 * 2) Rendered HD 1280×720 highlight video (.webm) with slide visuals, speaker badges, and burned-in Traditional Chinese subtitles.
 */
import type { HighlightClip, MeetingDetail } from "../api/types";
import { mediaUrl } from "../api/client";
import { slideUrl } from "../components/MeetingSlides";
import { normalizeCuts, type TimeRange } from "./cuts";
import { clock } from "./format";

/** Convert kept clip ranges into complement cut ranges for `cutAudio`. */
export function keepRangesToCuts(clips: readonly { startSec: number; endSec: number }[], totalDurationSec: number): TimeRange[] {
  const sorted = [...clips]
    .filter((c) => c.endSec > c.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  if (sorted.length === 0) return [];
  const cuts: TimeRange[] = [];
  let cursor = 0;
  for (const clip of sorted) {
    if (clip.startSec > cursor + 0.05) {
      cuts.push({ start: cursor, end: clip.startSec });
    }
    cursor = Math.max(cursor, clip.endSec);
  }
  const endLimit = Math.max(totalDurationSec, cursor) + 5;
  if (cursor < endLimit - 0.05) {
    cuts.push({ start: cursor, end: endLimit });
  }
  return normalizeCuts(cuts, endLimit);
}

/**
 * Splice only the selected highlight clips from the meeting's playback audio
 * without re-encoding, using Mediabunny packet copying.
 */
export async function exportHighlightAudio(
  meeting: MeetingDetail,
  clips: readonly HighlightClip[],
  onProgress?: (pct: number) => void,
): Promise<{ blob: Blob; ext: string; durationSec: number }> {
  if (!clips.length) throw new Error("Select at least one clip.");
  onProgress?.(0.15);
  const res = await fetch(mediaUrl.audio(meeting.id), { credentials: "same-origin" });
  if (!res.ok) throw new Error(`Could not load meeting audio (HTTP ${res.status}).`);
  const sourceBlob = await res.blob();
  onProgress?.(0.55);
  const totalDur = meeting.durationSec ?? Math.max(...clips.map((c) => c.endSec)) + 10;
  const cuts = keepRangesToCuts(clips, totalDur);
  const { cutAudio } = await import("./audioCut");
  const { blob, durationSec } = await cutAudio(sourceBlob, cuts);
  onProgress?.(1);
  const ext = sourceBlob.type.includes("mp4") || sourceBlob.type.includes("m4a") ? "m4a" : sourceBlob.type.includes("ogg") ? "ogg" : "webm";
  return { blob, ext, durationSec };
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const chars = [...text.trim()];
  const lines: string[] = [];
  let cur = "";
  for (const ch of chars) {
    const test = cur + ch;
    if (ctx.measureText(test).width > maxWidth && cur.length > 0) {
      lines.push(cur.trim());
      cur = ch;
      if (lines.length >= maxLines - 1) break;
    } else {
      cur = test;
    }
  }
  if (cur.trim()) {
    let last = cur.trim();
    if (lines.length === maxLines - 1 && chars.length > lines.join("").length + last.length) {
      last = last.slice(0, -1) + "…";
    }
    lines.push(last);
  }
  return lines;
}

async function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "use-credentials";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/**
 * Render a 1280×720 highlight video (.webm) in the browser combining:
 * - Verbatim audio clips spliced cleanly with short fades
 * - Captured slide visuals (or editorial quote cards when no slide exists)
 * - Speaker name pill, chapter header, timestamp, burned-in subtitles, and reel progress bar
 */
export async function exportHighlightVideo(
  meeting: MeetingDetail,
  clips: readonly HighlightClip[],
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<{ blob: Blob; ext: string }> {
  if (!clips.length) throw new Error("Select at least one clip.");
  if (typeof MediaRecorder === "undefined") throw new Error("This browser does not support video rendering.");

  onProgress?.(0.05);
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };
  checkAbort();
  const audioRes = await fetch(mediaUrl.audio(meeting.id), { credentials: "same-origin", signal });
  if (!audioRes.ok) throw new Error(`Could not load meeting audio (HTTP ${audioRes.status}).`);
  const audioArrayBuf = await audioRes.arrayBuffer();
  checkAbort();

  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(audioArrayBuf.slice(0));
    checkAbort();
    onProgress?.(0.2);

    // Preload unique slide images referenced by clips
    const slideImages = new Map<string, HTMLImageElement>();
    for (const c of clips) {
      checkAbort();
      if (c.slideId && !slideImages.has(c.slideId)) {
        const img = await loadImage(slideUrl(meeting.id, c.slideId));
        if (img) slideImages.set(c.slideId, img);
      }
    }
    checkAbort();

    // Build concatenated AudioBuffer with 0.25s silence gap between clips & 60ms fade edges
    const sr = decoded.sampleRate;
    const chCount = decoded.numberOfChannels;
    const gapSamples = Math.floor(sr * 0.25);
    const fadeSamples = Math.floor(sr * 0.06);

    const timeline: { clip: HighlightClip; startOutSec: number; endOutSec: number; srcStartSample: number; lengthSamples: number }[] = [];
    let totalSamples = 0;
    for (const clip of clips) {
      const s0 = Math.max(0, Math.min(decoded.length - 1, Math.floor(clip.startSec * sr)));
      const s1 = Math.max(s0 + Math.floor(sr * 0.5), Math.min(decoded.length, Math.floor(clip.endSec * sr)));
      const len = s1 - s0;
      const startOutSec = totalSamples / sr;
      totalSamples += len;
      const endOutSec = totalSamples / sr;
      timeline.push({ clip, startOutSec, endOutSec, srcStartSample: s0, lengthSamples: len });
      totalSamples += gapSamples;
    }

    const combined = ctx.createBuffer(chCount, Math.max(1, totalSamples), sr);
    for (let ch = 0; ch < chCount; ch++) {
      const src = decoded.getChannelData(ch);
      const dst = combined.getChannelData(ch);
      let cursor = 0;
      for (const item of timeline) {
        for (let i = 0; i < item.lengthSamples; i++) {
          let gain = 1;
          if (i < fadeSamples) gain = i / fadeSamples;
          else if (i > item.lengthSamples - fadeSamples) gain = (item.lengthSamples - i) / fadeSamples;
          dst[cursor + i] = (src[item.srcStartSample + i] ?? 0) * gain;
        }
        cursor += item.lengthSamples + gapSamples;
      }
    }

    const totalSec = combined.duration;
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const g = canvas.getContext("2d")!;

    const drawFrame = (elapsedSec: number) => {
      const activeIdx = Math.max(
        0,
        timeline.findIndex((item) => elapsedSec >= item.startOutSec && elapsedSec <= item.endOutSec + 0.25),
      );
      const item = timeline[activeIdx] ?? timeline[timeline.length - 1]!;
      const clip = item.clip;
      const slideImg = clip.slideId ? slideImages.get(clip.slideId) ?? null : null;

      // Background
      g.fillStyle = "#161412";
      g.fillRect(0, 0, 1280, 720);

      if (slideImg) {
        // Fit slide inside upper stage area (leaving room for header + subtitle bar)
        const stageTop = 64;
        const stageBottom = 548;
        const stageH = stageBottom - stageTop;
        const stageW = 1180;
        const scale = Math.min(stageW / slideImg.width, stageH / slideImg.height);
        const w = slideImg.width * scale;
        const h = slideImg.height * scale;
        const x = (1280 - w) / 2;
        const y = stageTop + (stageH - h) / 2;
        g.drawImage(slideImg, x, y, w, h);
      } else {
        // Editorial quote card when no slide exists
        g.fillStyle = "#221f1c";
        g.fillRect(64, 80, 1152, 440);
        g.strokeStyle = "#3a352f";
        g.lineWidth = 2;
        g.strokeRect(64, 80, 1152, 440);

        g.fillStyle = "#e8e3dc";
        g.font = "600 34px -apple-system, BlinkMacSystemFont, 'Noto Sans TC', sans-serif";
        const quoteLines = wrapLines(g, `「${clip.quote}」`, 1040, 5);
        quoteLines.forEach((line, li) => {
          g.fillText(line, 112, 185 + li * 54);
        });
        if (clip.reason) {
          g.fillStyle = "#a89f94";
          g.font = "400 22px -apple-system, BlinkMacSystemFont, 'Noto Sans TC', sans-serif";
          g.fillText(clip.reason.slice(0, 70), 112, 470);
        }
      }

      // Top header bar
      g.fillStyle = "rgba(18, 16, 14, 0.9)";
      g.fillRect(0, 0, 1280, 56);
      g.fillStyle = "#f4efe8";
      g.font = "600 20px -apple-system, BlinkMacSystemFont, 'Noto Sans TC', sans-serif";
      g.fillText(meeting.title.slice(0, 48), 32, 35);
      g.fillStyle = "#d97757";
      g.font = "600 18px ui-monospace, SFMono-Regular, monospace";
      const badge = `${activeIdx + 1}/${timeline.length}  ·  ${clip.label.slice(0, 26)}  [${clock(clip.startSec)}]`;
      const bw = g.measureText(badge).width;
      g.fillText(badge, 1248 - bw, 35);

      // Bottom subtitle tray
      g.fillStyle = "rgba(18, 16, 14, 0.92)";
      g.fillRect(0, 556, 1280, 164);
      if (clip.speaker) {
        g.fillStyle = "#d97757";
        g.font = "600 20px -apple-system, BlinkMacSystemFont, 'Noto Sans TC', sans-serif";
        g.fillText(clip.speaker, 40, 592);
      }
      g.fillStyle = "#faf8f5";
      g.font = "500 26px -apple-system, BlinkMacSystemFont, 'Noto Sans TC', sans-serif";
      const subLines = wrapLines(g, clip.quote, 1200, 3);
      subLines.forEach((line, li) => {
        g.fillText(line, 40, 628 + li * 34);
      });

      // Progress bar at very bottom
      g.fillStyle = "#332e29";
      g.fillRect(0, 712, 1280, 8);
      g.fillStyle = "#d97757";
      g.fillRect(0, 712, Math.min(1280, (elapsedSec / Math.max(0.1, totalSec)) * 1280), 8);
    };

    const audioDest = ctx.createMediaStreamDestination();
    const srcNode = ctx.createBufferSource();
    srcNode.buffer = combined;
    srcNode.connect(audioDest);

    const videoStream = canvas.captureStream(24);
    const mergedStream = new MediaStream([...videoStream.getVideoTracks(), ...audioDest.stream.getAudioTracks()]);
    const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
      ? "video/webm;codecs=vp9,opus"
      : MediaRecorder.isTypeSupported("video/webm")
        ? "video/webm"
        : "";
    const recorder = new MediaRecorder(mergedStream, mime ? { mimeType: mime, videoBitsPerSecond: 2_500_000 } : undefined);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };

    drawFrame(0);
    const donePromise = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || "video/webm" }));
      recorder.onerror = () => reject(new Error("Video recording failed."));
    });

    const onAbort = () => {
      try {
        srcNode.stop();
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        /* ignore */
      }
    };
    signal?.addEventListener("abort", onAbort);

    recorder.start(250);
    const startWall = performance.now();
    srcNode.start();

    const timer = window.setInterval(() => {
      const elapsed = (performance.now() - startWall) / 1000;
      drawFrame(Math.min(totalSec, elapsed));
      onProgress?.(0.2 + 0.78 * Math.min(1, elapsed / Math.max(0.1, totalSec)));
      if (elapsed >= totalSec + 0.15) {
        window.clearInterval(timer);
        if (recorder.state !== "inactive") recorder.stop();
      }
    }, 42);

    try {
      const blob = await donePromise;
      checkAbort();
      onProgress?.(1);
      const ext = (recorder.mimeType || "").toLowerCase().includes("mp4") ? "mp4" : "webm";
      return { blob, ext };
    } finally {
      window.clearInterval(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
