import type { Locale, MeetingDetail, Segment, Summary } from "../api/types";
import { downloadBlob } from "./download";

/** "00:12:40": the same form the summary uses for its citations. */
export function stamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/** Local time with its UTC offset, e.g. 2026-09-24T14:00:00+08:00. */
function localIso(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(off / 60)}:${p(off % 60)}`
  );
}

const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;

/** Joins segment texts: no space between Chinese characters, one between Latin words. */
function joinText(parts: string[]): string {
  let out = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    if (out && !CJK.test(out.at(-1)!) && !CJK.test(part[0]!)) out += " ";
    out += part;
  }
  return out;
}

export interface TranscriptRun {
  start: number;
  /** The speaker's current name; null for lines without a speaker. */
  who: string | null;
  text: string;
}

/**
 * Consecutive lines by the same speaker become one paragraph. `breaks`: times
 * at which a new paragraph starts anyway (where a slide appeared, so it can sit
 * between them).
 */
export function transcriptRuns(meeting: MeetingDetail, breaks: number[] = []): TranscriptRun[] {
  const cuts = [...breaks].sort((a, b) => a - b);
  let nextCut = 0;
  const names = new Map(meeting.speakers.map((s) => [s.key, s.name]));
  const runs: TranscriptRun[] = [];
  let run: { speaker: string | null; start: number; parts: string[] } | null = null;
  const flush = () => {
    if (!run) return;
    const text = joinText(run.parts);
    const who = run.speaker ? (names.get(run.speaker) ?? run.speaker) : null;
    if (text) runs.push({ start: run.start, who, text });
    run = null;
  };
  for (const s of meeting.segments as Segment[]) {
    let cut = false;
    while (nextCut < cuts.length && cuts[nextCut]! <= s.start + 0.5) {
      nextCut++;
      cut = true;
    }
    if (run && run.speaker === s.speaker && !cut) run.parts.push(s.text);
    else {
      flush();
      run = { speaker: s.speaker, start: s.start, parts: [s.text] };
    }
  }
  flush();
  return runs;
}

/** "：" after a name in Chinese, ": " in English. */
export const nameColon = (locale: Locale) => (locale === "zh-TW" ? "：" : ": ");

/** The transcript as paragraphs, each led by its time and, with `speakerNames`, who spoke. */
function transcriptMarkdown(meeting: MeetingDetail, locale: Locale, speakerNames: boolean): string {
  const colon = nameColon(locale);
  return transcriptRuns(meeting)
    .map((r) => (speakerNames ? `**[${stamp(r.start)}]${r.who ? ` ${r.who}` : ""}${colon}**${r.text}` : `**[${stamp(r.start)}]** ${r.text}`))
    .join("\n\n");
}

const TIMESTAMP = /\[?\b(\d{1,2}):(\d{2}):(\d{2})\b\]?/g;

/**
 * Turn [hh:mm:ss] mentions in a summary into `#t=seconds` links, which the
 * app shows as seek buttons and exports point back at the recording.
 */
export function linkTimestamps(md: string, duration: number): string {
  // Leave fenced code blocks untouched.
  return md
    .split(/(```[\s\S]*?```)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(TIMESTAMP, (m, h, mi, s, offset, whole) => {
            // Skip timestamps that are already link text: [..](..)
            if (whole[offset + m.length] === "(") return m;
            const sec = Number(h) * 3600 + Number(mi) * 60 + Number(s);
            // A time of day ("10:30:00") beyond the recording is left as text.
            if (duration > 0 && sec > duration + 5) return m;
            return `[${h.padStart(2, "0")}:${mi}:${s}](#t=${sec})`;
          }),
    )
    .join("");
}

export interface SummaryExport {
  meeting: MeetingDetail;
  summary: Summary;
  version: number;
  /** Localized template name as shown in the app. */
  templateLabel: string;
  withTranscript: boolean;
  /**
   * Say who spoke. Off: the transcript's paragraphs carry only their time, and the
   * meeting's details do not list the speakers. The summary's own text is the
   * model's and stays as written.
   */
  speakerNames: boolean;
  locale: Locale;
  transcriptHeading: string;
  /** Lead with YAML front matter carrying the meeting details (default true; a file needs it, pasted text does not). */
  frontMatter?: boolean;
  /**
   * Show the meeting's slides as pictures (PDF only: a Google Doc or a
   * Markdown file cannot fetch them, they need the sign-in): the ones the
   * summary shows where it shows them, and all of them in the transcript, where
   * they appeared. Otherwise a slide the summary shows becomes a line of text.
   */
  slideImages?: (id: string) => string;
  /** "Slide" in the reader's language, for those lines. */
  slideWord?: string;
}

/** A slide the summary shows: ![description](slide:<id>). */
export const SLIDE_REF = /!\[([^\]\n]*)\]\(slide:([\w-]+)\)/g;

/** Slides the summary shows, as a line of text: "(Slide [00:12:34]: the cost table)". */
export function slideRefsAsText(md: string, meeting: MeetingDetail, word: string): string {
  const at = new Map((meeting.slides ?? []).map((s) => [s.id, s.at]));
  return md.replace(SLIDE_REF, (_m, alt: string, id: string) => {
    const t = at.get(id);
    if (t == null) return "";
    return `*(${word} [${stamp(t)}]${alt.trim() ? `: ${alt.trim()}` : ""})*`;
  });
}

/**
 * The summary as a standalone Markdown file. Front matter carries the meeting
 * details (title, date, length, speakers, which summary version) so the file
 * still makes sense once it leaves the app; the body is the summary exactly as
 * shown, optionally followed by the transcript its timestamps point into.
 */
export function summaryMarkdown(x: SummaryExport): string {
  const { meeting, summary } = x;
  const q = (v: string) => JSON.stringify(v); // JSON strings are valid YAML scalars.
  const fm = [
    "---",
    `title: ${q(meeting.title)}`,
    `date: ${q(localIso(meeting.occurredAt ?? meeting.createdAt))}`,
  ];
  if (meeting.durationSec != null) fm.push(`duration: ${q(stamp(meeting.durationSec))}`);
  if (x.speakerNames && meeting.speakers.length) fm.push(`speakers: [${meeting.speakers.map((s) => q(s.name)).join(", ")}]`);
  fm.push(
    `summary_template: ${q(x.templateLabel)}`,
    `summary_version: ${x.version}`,
    `summary_generated: ${q(localIso(summary.finishedAt ?? summary.createdAt))}`,
    `link: ${q(`${window.location.origin}/m/${meeting.id}`)}`,
    "---",
  );
  const body = slideRefsAsText((summary.content ?? "").trim(), meeting, x.slideWord ?? "Slide");
  let out = `${x.frontMatter === false ? "" : `${fm.join("\n")}\n\n`}${body}\n`;
  if (x.withTranscript && meeting.segments.length) {
    out += `\n---\n\n## ${x.transcriptHeading}\n\n${transcriptMarkdown(meeting, x.locale, x.speakerNames)}\n`;
  }
  return out;
}

/** A file name that is safe on Windows, macOS and Linux. */
export function safeFileName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+/, "")
      .slice(0, 120) || "meeting"
  );
}

export function downloadText(filename: string, text: string, type = "text/markdown;charset=utf-8") {
  downloadBlob(filename, new Blob([text], { type }));
}
