import type { SummaryRequest, TranscribeOptions } from "../api/types";

/** What a preset holds, as compared with the upload form: the transcription options and the automatic summary. */
export interface PresetValue {
  options: TranscribeOptions;
  summary: SummaryRequest | null;
}

/**
 * Same settings, whatever the key order or the spacing of the vocabulary. A preset saved before
 * exports could leave out who spoke says nothing of it, so it is not compared on that.
 */
export function samePresetValue(a: PresetValue, b: PresetValue): boolean {
  const bothSay = a.options.exportSpeakers != null && b.options.exportSpeakers != null;
  const norm = (v: PresetValue) =>
    JSON.stringify({
      o: { ...v.options, vocabulary: v.options.vocabulary.trim(), exportSpeakers: bothSay ? v.options.exportSpeakers : undefined },
      s: v.summary && { templateId: v.summary.templateId, prompt: v.summary.prompt.trim(), outputLanguage: v.summary.outputLanguage },
    });
  return norm(a) === norm(b);
}
