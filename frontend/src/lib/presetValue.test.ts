import { describe, expect, test } from "bun:test";
import type { TranscribeOptions } from "../api/types";
import { samePresetValue } from "./presetValue";

const options = (more: Partial<TranscribeOptions> = {}): TranscribeOptions => ({
  language: "auto",
  diarize: true,
  numSpeakers: null,
  minSpeakers: null,
  maxSpeakers: null,
  vocabulary: "",
  script: "zh-TW",
  refine: false,
  ...more,
});

describe("a preset compared with the upload form", () => {
  test("whether exports name the speakers counts once both say", () => {
    const form = { options: options({ exportSpeakers: false }), summary: null };
    expect(samePresetValue({ options: options({ exportSpeakers: false }), summary: null }, form)).toBe(true);
    expect(samePresetValue({ options: options({ exportSpeakers: true }), summary: null }, form)).toBe(false);
  });

  test("a preset from before that setting is not 'changed' by it", () => {
    const old = { options: options(), summary: null };
    expect(samePresetValue(old, { options: options({ exportSpeakers: false }), summary: null })).toBe(true);
    expect(samePresetValue(old, { options: options({ exportSpeakers: true }), summary: null })).toBe(true);
    // Its other settings still count.
    expect(samePresetValue(old, { options: options({ exportSpeakers: true, language: "English" }), summary: null })).toBe(false);
  });
});
