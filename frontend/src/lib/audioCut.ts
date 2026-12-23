/**
 * Cutting a browser recording, in the browser, before anything is uploaded.
 *
 * The compressed sound is copied packet by packet and the packets inside a cut
 * are left out, so nothing is encoded again: no loss of quality, and hours take
 * seconds. A packet is a few hundredths of a second, which is how exact a cut is.
 *
 * Loaded only when a recording is edited (it brings the WebM/MP4 reader along).
 */
import {
  AudioSampleSink,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  MP4,
  Mp4OutputFormat,
  OGG,
  OggOutputFormat,
  Output,
  WEBM,
  WebMOutputFormat,
} from "mediabunny";
import { MIN_CUT_SEC, PEAK_SEC, cutAt, hintsAfterCuts, slidesAfterCuts, type TimeRange } from "./cuts";
import type { RecordedFile } from "./useRecording";

/** What browsers record in (recorder.ts). */
const FORMATS = [WEBM, MP4, OGG];

async function openTrack(file: Blob) {
  const input = new Input({ source: new BlobSource(file), formats: FORMATS });
  const track = await input.getPrimaryAudioTrack();
  if (!track) {
    input.dispose();
    throw new Error("The recording has no audio track.");
  }
  return { input, track };
}

function outputFormat(mimeType: string) {
  if (mimeType.includes("mp4")) return new Mp4OutputFormat({ fastStart: "in-memory" });
  if (mimeType.includes("ogg")) return new OggOutputFormat();
  return new WebMOutputFormat();
}

/** A recording with the parts in `cuts` (normalized) taken out of its sound and its slides. */
export async function cutRecording(whole: RecordedFile, cuts: TimeRange[]): Promise<RecordedFile> {
  const total = whole.durationMs / 1000;
  // The length was measured by a clock: a cut up to the end takes whatever there is past it too.
  const ranges = cuts.map((c) => (c.end >= total - MIN_CUT_SEC ? { ...c, end: Infinity } : c));
  const { blob, durationSec } = await cutAudio(whole.file, ranges);
  return {
    ...whole,
    file: new File([blob], whole.file.name, { type: whole.file.type, lastModified: whole.file.lastModified }),
    durationMs: durationSec * 1000,
    slides: slidesAfterCuts(whole.slides, ranges),
    speakerHints: hintsAfterCuts(whole.speakerHints ?? [], ranges),
    cuts,
  };
}

/** `file` without `cuts`, in the same format. */
export async function cutAudio(file: Blob, cuts: readonly TimeRange[]): Promise<{ blob: Blob; durationSec: number }> {
  const { input, track } = await openTrack(file);
  try {
    const codec = await track.getCodec();
    const decoderConfig = await track.getDecoderConfig();
    if (!codec || !decoderConfig) throw new Error("The recording's audio codec is not known.");
    const target = new BufferTarget();
    const output = new Output({ format: outputFormat(file.type), target });
    const source = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(source);
    await output.start();
    let end = 0;
    // How much earlier packets are placed than they were recorded.
    let shift = 0;
    let dropped = false;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      // By its middle, so a cut is off by half a packet at most.
      if (cutAt(cuts, packet.timestamp + packet.duration / 2)) {
        dropped = true;
        continue;
      }
      // Right after what was kept before the cut.
      if (dropped) shift = packet.timestamp - end;
      dropped = false;
      const timestamp = Math.max(0, packet.timestamp - shift);
      end = timestamp + packet.duration;
      await source.add(packet.clone({ timestamp }), { decoderConfig });
    }
    if (end === 0) {
      await output.cancel();
      throw new Error("Nothing is left of the recording.");
    }
    await output.finalize();
    return { blob: new Blob([target.buffer!], { type: file.type }), durationSec: end };
  } finally {
    input.dispose();
  }
}

/**
 * How loud the recording is over time (0..1 for each PEAK_SEC), filled in as it
 * is decoded: `onProgress` is called now and then with the array so far.
 * Rejects when this browser cannot decode it piece by piece.
 */
export async function audioPeaks(file: Blob, durationSec: number, signal: AbortSignal, onProgress: (peaks: Float32Array, done: number) => void): Promise<void> {
  const { input, track } = await openTrack(file);
  try {
    if (!(await track.canDecode())) throw new Error("This browser cannot decode the recording.");
    const peaks = new Float32Array(Math.max(1, Math.ceil(durationSec / PEAK_SEC)));
    let buf = new Float32Array(0);
    let told = performance.now();
    for await (const sample of new AudioSampleSink(track).samples()) {
      if (signal.aborted) {
        sample.close();
        return;
      }
      const { timestamp, sampleRate, numberOfFrames, numberOfChannels } = sample;
      if (buf.length < numberOfFrames) buf = new Float32Array(numberOfFrames);
      for (let planeIndex = 0; planeIndex < numberOfChannels; planeIndex++) {
        sample.copyTo(buf, { planeIndex, format: "f32-planar" });
        for (let i = 0; i < numberOfFrames; i++) {
          const bin = Math.floor((timestamp + i / sampleRate) / PEAK_SEC);
          const v = Math.abs(buf[i]!);
          if (bin >= 0 && bin < peaks.length && v > peaks[bin]!) peaks[bin] = v;
        }
      }
      sample.close();
      if (performance.now() - told > 250) {
        told = performance.now();
        onProgress(peaks, Math.min(1, timestamp / durationSec));
      }
    }
    if (!signal.aborted) onProgress(peaks, 1);
  } finally {
    input.dispose();
  }
}
