import { describe, expect, test } from "bun:test";
import { BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink, Input, Output, WEBM, WebMOutputFormat } from "mediabunny";
import { cutRecording } from "./audioCut";
import type { RecordedFile } from "./useRecording";

const PACKET_SEC = 0.06;

/** A WebM like the recorder's: 60 ms Opus packets, each carrying its own number instead of sound. */
async function recording(sec: number, clockSec = sec): Promise<RecordedFile> {
  const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
  const source = new EncodedAudioPacketSource("opus");
  output.addAudioTrack(source);
  await output.start();
  for (let i = 0; i < Math.round(sec / PACKET_SEC); i++) {
    // 0x18: one 60 ms SILK frame.
    const data = new Uint8Array([0x18, i >> 8, i & 255, 1, 2, 3]);
    await source.add(new EncodedPacket(data, "key", i * PACKET_SEC, PACKET_SEC), { decoderConfig: { codec: "opus", sampleRate: 48000, numberOfChannels: 1 } });
  }
  await output.finalize();
  return {
    file: new File([output.target.buffer!], "recording.weba", { type: "audio/webm", lastModified: 5 }),
    recordingId: "r",
    startedAt: 0,
    source: "meeting",
    durationMs: clockSec * 1000,
    slides: [],
  };
}

/** When each packet of a file was recorded, and when it plays now. */
async function packets(file: File): Promise<{ was: number; now: number }[]> {
  const input = new Input({ source: new BlobSource(file), formats: [WEBM] });
  const out: { was: number; now: number }[] = [];
  for await (const p of new EncodedPacketSink((await input.getPrimaryAudioTrack())!).packets()) {
    out.push({ was: ((p.data[1]! << 8) | p.data[2]!) * PACKET_SEC, now: p.timestamp });
  }
  return out;
}

describe("cutting a recording", () => {
  test("leaves out what is cut and closes the gap", async () => {
    const r = await cutRecording(await recording(30), [
      { start: 0, end: 3 },
      { start: 10, end: 20 },
    ]);
    const left = await packets(r.file);
    const off = PACKET_SEC;
    expect(left.filter((p) => p.was < 3 - off || (p.was > 10 && p.was < 20 - off))).toEqual([]);
    expect(left[0]!.now).toBe(0);
    for (let i = 1; i < left.length; i++) expect(Math.abs(left[i]!.now - left[i - 1]!.now - PACKET_SEC)).toBeLessThan(0.002);
    expect(Math.abs(r.durationMs / 1000 - 17)).toBeLessThan(2 * off);
    expect([r.file.name, r.file.type, r.file.lastModified]).toEqual(["recording.weba", "audio/webm", 5]);
  });

  test("a cut to the end takes the sound past the measured length, and its slides", async () => {
    const whole = await recording(30.6, 30.04);
    whole.slides = [{ key: "k", slot: "k", at: 25, blob: new Blob(), width: 1, height: 1, seen: [{ start: 25, end: 30.03 }] }];
    const r = await cutRecording(whole, [{ start: 20, end: 30 }]);
    expect((await packets(r.file)).filter((p) => p.was > 20)).toEqual([]);
    expect(r.slides).toEqual([]);
  });

  test("with nothing left it fails rather than hand back a file", async () => {
    await expect(cutRecording(await recording(3), [{ start: 0, end: 3 }])).rejects.toThrow();
  });
});
