import type { PipelineConfigInput, SummaryRequest, TranscribeOptions } from "../api/types";

/** What a preset holds, as compared with the upload form: the transcription options, the automatic summary, and optional post-meeting pipeline. */
export interface PresetValue {
  options: TranscribeOptions;
  summary: SummaryRequest | null;
  pipeline?: PipelineConfigInput | null;
}

/**
 * Same settings, whatever the key order or the spacing of the vocabulary. A preset saved before
 * exports could leave out who spoke says nothing of it, so it is not compared on that.
 */
export function samePresetValue(
  a: { options: TranscribeOptions; summary: SummaryRequest | null },
  b: { options: TranscribeOptions; summary: SummaryRequest | null },
): boolean {
  const bothSay = a.options.exportSpeakers != null && b.options.exportSpeakers != null;
  const norm = (v: { options: TranscribeOptions; summary: SummaryRequest | null }) =>
    JSON.stringify({
      o: { ...v.options, vocabulary: v.options.vocabulary.trim(), exportSpeakers: bothSay ? v.options.exportSpeakers : undefined },
      s: v.summary && { templateId: v.summary.templateId, prompt: v.summary.prompt.trim(), outputLanguage: v.summary.outputLanguage },
    });
  return norm(a) === norm(b);
}
