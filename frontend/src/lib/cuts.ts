/**
 * The parts of a recording left out before it is uploaded: plain arithmetic on
 * time ranges, in seconds of the original recording. audioCut.ts makes the
 * file from them.
 */

export interface TimeRange {
  start: number;
  end: number;
}

/** Shorter than this is a slip of the hand, not a cut. */
export const MIN_CUT_SEC = 0.1;
/** The waveform has the loudest moment of each stretch this long. */
export const PEAK_SEC = 0.02;
/** At least this much of a recording has to be left. */
export const MIN_KEPT_SEC = 1;

/** In order, inside the recording, with those that touch or overlap joined. */
export function normalizeCuts(cuts: readonly TimeRange[], duration: number): TimeRange[] {
  const sorted = cuts
    .map((c) => ({ start: Math.max(0, c.start), end: Math.min(duration, c.end) }))
    .filter((c) => c.end - c.start >= MIN_CUT_SEC)
    .sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (last && c.start - last.end < MIN_CUT_SEC) last.end = Math.max(last.end, c.end);
    else out.push(c);
  }
  return out;
}

export function cutSeconds(cuts: readonly TimeRange[]): number {
  return cuts.reduce((sum, c) => sum + (c.end - c.start), 0);
}

export function sameCuts(a: readonly TimeRange[], b: readonly TimeRange[]): boolean {
  return a.length === b.length && a.every((c, i) => c.start === b[i]!.start && c.end === b[i]!.end);
}

/** The cut this moment falls in (its end is the first moment kept again). `cuts` normalized. */
export function cutAt(cuts: readonly TimeRange[], t: number): TimeRange | undefined {
  return cuts.find((c) => t >= c.start && t < c.end);
}

/** Where a moment of the original is once the cuts are made. A moment inside a cut is where the cut was. */
export function afterCuts(cuts: readonly TimeRange[], t: number): number {
  let removed = 0;
  for (const c of cuts) {
    if (t <= c.start) break;
    removed += Math.min(t, c.end) - c.start;
  }
  return t - removed;
}

/**
 * The slides of the shortened recording, at their new times. Only a picture
 * that was itself on screen at some moment that is kept stays; anything less
 * certain goes, since it may show what was cut. One that first came up inside
 * a cut starts where it is first seen after it.
 */
export function slidesAfterCuts<S extends { at: number; seen?: TimeRange[] }>(slides: readonly S[], cuts: readonly TimeRange[]): S[] {
  return slides
    .flatMap((s) => {
      const first = (s.seen ?? []).map((r) => firstKept(cuts, r)).find((t) => t !== null);
      if (first == null) return [];
      return [{ ...s, at: afterCuts(cuts, cutAt(cuts, s.at) ? first : s.at) }];
    })
    .sort((a, b) => a.at - b.at);
}

/**
 * Remap live speaker hints after cuts: drop hints that fell inside a cut, and
 * shift surviving hints to their new timestamps so voiceprint alignment stays accurate.
 */
export function hintsAfterCuts<H extends { at: number }>(hints: readonly H[], cuts: readonly TimeRange[]): H[] {
  if (!hints.length || !cuts.length) return [...hints];
  return hints
    .filter((h) => !cutAt(cuts, h.at))
    .map((h) => ({ ...h, at: afterCuts(cuts, h.at) }))
    .sort((a, b) => a.at - b.at);
}

/** The first moment of `range` that no cut takes. */
function firstKept(cuts: readonly TimeRange[], range: TimeRange): number | null {
  let t = range.start;
  for (let cut = cutAt(cuts, t); cut; cut = cutAt(cuts, t)) t = cut.end;
  return t <= range.end ? t : null;
}

/** "1:02:03.4": a moment precise enough to cut at. */
export function cutClock(sec: number): string {
  const tenths = Math.max(0, Math.round(sec * 10));
  const s = Math.floor(tenths / 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${pad(m)}` : m}:${pad(s % 60)}.${tenths % 10}`;
}

/** Reads "1:02:03.4", "62:03" or "75" (seconds); null when it is not a time. */
export function parseCutClock(text: string): number | null {
  const parts = text.trim().replace(/：/g, ":").split(":");
  if (parts.length > 3 || !parts.every((p, i) => (i === parts.length - 1 ? /^\d+(\.\d*)?$/ : /^\d+$/).test(p))) return null;
  return parts.reduce((sum, p) => sum * 60 + Number(p), 0);
}
