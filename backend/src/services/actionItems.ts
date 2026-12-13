import { sha256 } from "../lib/util";

export interface ParsedActionItem {
  /** Stable identifier within a summary, derived from normalized owner + task text. */
  hash: string;
  owner: string | null;
  task: string;
  due: string | null;
  notes: string | null;
  timestampSec: number | null;
  completed: boolean;
  isEveryone: boolean;
  matchesUser: boolean;
}

const MAX_ACTION_LINE_CHARS = 4_000;
const MAX_CELL_CHARS = 1_000;
const NAME_SPLIT_RE = /[,，、;\n]+/;
const OWNER_SPLIT_RE = /[,，、/&＆]|\b(?:and|with)\b|[與和及]/i;

/** Normalize a name for comparison across half/full-width characters and letter casing. */
export function normalizeMatchName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Split a comma/newline-separated list of speaker names or aliases into unique display strings. */
export function parseMeetingNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(NAME_SPLIT_RE)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = normalizeMatchName(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** First configured meeting name (used for one-click "This is me" speaker renaming). */
export function primaryMeetingName(raw: string | null | undefined): string | null {
  return parseMeetingNames(raw)[0] ?? null;
}

/**
 * Resolve the effective names to match for a specific meeting.
 * When a per-meeting override is set, it takes precedence; if it matches one of the
 * account's aliases, the remaining aliases stay included.
 */
export function effectiveMeetingNames(
  userMeetingName: string | null | undefined,
  meetingOverride: string | null | undefined,
): string[] {
  const account = parseMeetingNames(userMeetingName);
  const override = parseMeetingNames(meetingOverride);
  if (override.length === 0) return account;
  const overrideNorms = new Set(override.map(normalizeMatchName));
  if (account.some((a) => overrideNorms.has(normalizeMatchName(a)))) {
    const combined = [...override];
    for (const a of account) {
      if (!overrideNorms.has(normalizeMatchName(a))) combined.push(a);
    }
    return combined;
  }
  return override;
}

function stripMarkdownLinks(s: string): string {
  if (!s.includes("[")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf("[", i);
    if (open < 0) {
      out += s.slice(i);
      break;
    }
    const closeBracket = s.indexOf("]", open + 1);
    if (closeBracket <= open + 1 || s[closeBracket + 1] !== "(") {
      out += s.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    const closeParen = s.indexOf(")", closeBracket + 2);
    if (closeParen < 0) {
      out += s.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    out += s.slice(i, open) + s.slice(open + 1, closeBracket);
    i = closeParen + 1;
  }
  return out;
}

function stripInlineMarkdown(s: string): string {
  return stripMarkdownLinks(s)
    .replace(/\*\*([^*\n]{1,300})\*\*/g, "$1")
    .replace(/__([^_\n]{1,300})__/g, "$1")
    .replace(/`([^`\n]{1,300})`/g, "$1")
    .replace(/(?<!\w)\*([^*\n]{1,300})\*(?!\w)/g, "$1")
    .replace(/^\*+/, "")
    .replace(/\*+$/, "")
    .trim();
}

export function isPlaceholderOwner(owner: string): boolean {
  const norm = normalizeMatchName(stripInlineMarkdown(owner));
  return /^(?:[-—–]+|n\/?a|tbd|none|unassigned|未指定|待定|無|尚未指派|待指派|待認領)$/.test(norm);
}

export function isEveryoneOwner(owner: string | null | undefined): boolean {
  if (!owner) return false;
  const norm = normalizeMatchName(stripInlineMarkdown(owner));
  return /^(?:all|everyone|team|all team|全體|所有人|全員|大家|全組|團隊)$/.test(norm);
}

export function ownerMatchesNames(owner: string | null, userNames: string[]): boolean {
  if (!owner || userNames.length === 0) return false;
  const cleaned = stripInlineMarkdown(owner);
  if (!cleaned || isPlaceholderOwner(cleaned)) return false;
  const targets = new Set(userNames.map(normalizeMatchName).filter(Boolean));
  if (targets.size === 0) return false;
  const collapsed = cleaned.replace(/\s+/g, " ");
  if (targets.has(normalizeMatchName(collapsed))) return true;
  for (const part of collapsed.split(OWNER_SPLIT_RE)) {
    const norm = normalizeMatchName(part);
    if (norm && targets.has(norm)) return true;
  }
  return false;
}

const DUE_PLACEHOLDER_REMARK_RE =
  /^(?:[-—–]+|n\/?a|tbd|none|unspecified|not specified|未定|未指定|無|尚無|待定)\s*[（(]([^()（）]+)[）)]$/i;

function cleanDue(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = stripInlineMarkdown(raw).trim();
  if (!cleaned) return null;
  const norm = normalizeMatchName(cleaned);
  if (/^(?:[-—–]+|n\/?a|tbd|none|unspecified|not specified|未定|未指定|無|尚無|待定)$/.test(norm)) {
    return null;
  }
  return cleaned;
}

/**
 * Extract the first [hh:mm:ss] or [mm:ss] timestamp (including Markdown-linked [#t=123])
 * and return the cleaned text alongside the timestamp in seconds.
 */
export function extractTimestamp(text: string): { cleanText: string; timestampSec: number | null } {
  let firstSec: number | null = null;
  const parseClock = (hStr: string | undefined, mStr: string, sStr: string): number | null => {
    const h = hStr ? Number(hStr) : 0;
    const m = Number(mStr);
    const s = Number(sStr);
    if (!Number.isInteger(h) || !Number.isInteger(m) || !Number.isInteger(s)) return null;
    if (m >= 60 || s >= 60 || h < 0 || m < 0 || s < 0) return null;
    return h * 3600 + m * 60 + s;
  };
  let cleanText = text.replace(/\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\](?:\(#t=\d+(?:\.\d+)?\))?/g, (_m, h, m, s) => {
    const sec = parseClock(h, m, s);
    if (sec !== null && firstSec === null) firstSec = sec;
    return "";
  });
  cleanText = cleanText
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:!?，。；：！？])/g, "$1")
    .trim();
  return { cleanText, timestampSec: firstSec };
}

function actionHash(owner: string | null, task: string): string {
  const normOwner = owner ? normalizeMatchName(owner) : "";
  const normTask = normalizeMatchName(task);
  return sha256(`${normOwner}|${normTask}`).slice(0, 16);
}

function stripHeadingDecoration(raw: string): string {
  return stripInlineMarkdown(raw)
    .replace(/^\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]\s*/, "")
    .replace(/^(?:\d+[.)]\s*)/, "")
    .trim();
}

const ACTION_HEADING_RE =
  /^(?:action\s*items?|tasks?|to-?dos?|follow-?ups?|next\s*steps?|待辦事項|待辦|行動項目|行動清單|後續追蹤|後續事項|下一步)(?:\s*[:：].*)?$/i;

const EXCLUDED_OWNER_HEADING_RE =
  /^(?:summary|tl;?dr|overview|discussion(?:\s+by\s+topic)?|decisions?(?:\s+log)?|dependencies|open\s+questions?(?:\s+and\s+risks)?|risks?(?:\s+and\s+concerns)?|asks?|key\s+concepts|q&a|review\s+questions|notable\s+quotes|follow-?ups?|next\s*steps?|action\s*items?|tasks?|to-?dos?|待辦事項|待辦|行動項目|行動清單|後續追蹤|後續事項|下一步|摘要|重點|概要|總結|討論|討論內容|議題討論|決議|決議事項|決定|相依|相依性|相依關係|待解決問題|待解決|未決問題|風險|提問|關鍵概念|問答|複習問題|會議資訊|參與者)$/i;

const PLACEHOLDER_TASK_RE = /^(?:[-—–]+|none|none recorded\.?|n\/?a|no action items\.?|無|沒有|無待辦事項|無紀錄)\.?$/i;

const NON_OWNER_PREFIX_RE =
  /^(?:note|notes|tip|outcome|result|status|priority|due|deadline|context|summary|warning|reminder|follow-?up|dependency|blocker|risk|important|備註|說明|結果|狀態|優先級|期限|截止|提醒|背景|問題|風險|相依|結論|重點)$/i;

const TAIL_TIMESTAMP_RE = /^\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\](?:\(#t=\d+(?:\.\d+)?\))?$/;
const TAIL_DUE_PAREN_RE = /^[（(]\s*(?:due|deadline|by|期限|截止|截止日期|截止時間|到期|到期日)\s*[:：]\s*([^()（）]{1,160}?)\s*[）)]$/i;
const TAIL_OWNER_PAREN_RE = /^[（(]\s*(?:owner|assignee|who|負責人|負責|執行人|承辦人)\s*[:：]\s*([^()（）]{1,120}?)\s*[）)]$/i;

function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\" && line[i + 1] === "|") {
      current += "|";
      i++;
    } else if (ch === "|") {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  if (cells.length > 0 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]!.trim() === "") cells.pop();
  return cells.map((c) => c.trim().slice(0, MAX_CELL_CHARS));
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function classifyTableHeaders(headers: string[]): {
  ownerCol: number;
  taskCol: number;
  dueCol: number;
  notesCol: number;
} {
  let ownerCol = -1;
  let taskCol = -1;
  let dueCol = -1;
  let notesCol = -1;
  headers.forEach((raw, idx) => {
    const h = normalizeMatchName(stripInlineMarkdown(raw));
    if (ownerCol < 0 && /^(?:owner|assignee|who|responsible|負責人|負責|執行人|承辦人|指派|對象)$/.test(h)) {
      ownerCol = idx;
    } else if (taskCol < 0 && /^(?:task|action\s*items?|items?|actions?|description|to-?dos?|任務|事項|待辦事項|行動項目|項目|內容|工作|待辦)$/.test(h)) {
      taskCol = idx;
    } else if (dueCol < 0 && /^(?:due|due\s*date|deadline|by|date|when|期限|截止|截止日期|截止時間|時間|日期|到期|到期日)$/.test(h)) {
      dueCol = idx;
    } else if (notesCol < 0 && /^(?:notes?|details?|context|remarks?|備註|說明|補充)$/.test(h)) {
      notesCol = idx;
    }
  });
  return { ownerCol, taskCol, dueCol, notesCol };
}

function extractTrailingDueAndOwner(raw: string): {
  text: string;
  due: string | null;
  owner: string | null;
} {
  let text = raw.replace(/[ \t]+/g, " ").trim();
  let due: string | null = null;
  let owner: string | null = null;
  for (let pass = 0; pass < 3; pass++) {
    let tailTs = "";
    let withoutTailTs = text;
    if (text.endsWith("]") || /\(#t=\d{1,12}(?:\.\d{1,6})?\)$/.test(text.slice(-32))) {
      const lb = text.lastIndexOf("[");
      if (lb >= 0 && text.length - lb <= 40 && TAIL_TIMESTAMP_RE.test(text.slice(lb))) {
        tailTs = text.slice(lb);
        withoutTailTs = text.slice(0, lb).trimEnd();
      }
    }

    if (withoutTailTs.endsWith(")") || withoutTailTs.endsWith("）")) {
      const lp = Math.max(withoutTailTs.lastIndexOf("("), withoutTailTs.lastIndexOf("（"));
      if (lp >= 0 && withoutTailTs.length - lp <= 200) {
        const tail = withoutTailTs.slice(lp);
        const dm = tail.match(TAIL_DUE_PAREN_RE);
        if (dm && due === null) {
          due = cleanDue(dm[1]);
          text = (withoutTailTs.slice(0, lp).trimEnd() + (tailTs ? " " + tailTs : "")).trim();
          continue;
        }
        const om = tail.match(TAIL_OWNER_PAREN_RE);
        if (om && owner === null) {
          const candidate = stripInlineMarkdown(om[1]!);
          owner = isPlaceholderOwner(candidate) ? null : candidate;
          text = (withoutTailTs.slice(0, lp).trimEnd() + (tailTs ? " " + tailTs : "")).trim();
          continue;
        }
      }
    }
    break;
  }
  return { text, due, owner };
}

function parseLeadingOwner(raw: string): { owner: string | null; text: string } {
  // Bold prefix: **Alice**: task / **Alice** - task
  const boldMatch = raw.match(/^\*\*([^*]{1,40})\*\*\s*(?:[:：]|[-—–])\s*(.+)$/);
  if (boldMatch) {
    const candidate = boldMatch[1]!.trim();
    if (!NON_OWNER_PREFIX_RE.test(candidate) && !/^\d{1,2}:\d{2}/.test(candidate)) {
      return { owner: isPlaceholderOwner(candidate) ? null : candidate, text: boldMatch[2]!.trim() };
    }
  }
  // Bracket prefix: [Alice] task / 【Alice】task (ignore timestamps like [00:12:34])
  const bracketMatch = raw.match(/^(?:\[([^\]\n]{1,40})\]|【([^】\n]{1,40})】)\s*(.+)$/);
  if (bracketMatch) {
    const candidate = (bracketMatch[1] ?? bracketMatch[2] ?? "").trim();
    if (!/^\d{1,2}:\d{2}(?::\d{2})?$/.test(candidate) && !NON_OWNER_PREFIX_RE.test(candidate)) {
      return { owner: isPlaceholderOwner(candidate) ? null : candidate, text: bracketMatch[3]!.trim() };
    }
  }
  // Colon prefix: Alice：task or Alice: task (short single/multi-word name, not URL)
  const colonMatch = raw.match(/^([^:：\n]{1,30}?)\s*(?:：\s*|:\s+)(.+)$/);
  if (colonMatch) {
    const candidate = stripInlineMarkdown(colonMatch[1]!);
    const wordCount = candidate.split(/\s+/).length;
    if (
      candidate &&
      wordCount <= 3 &&
      !/^https?$/i.test(candidate) &&
      !/^\d+$/.test(candidate) &&
      !NON_OWNER_PREFIX_RE.test(candidate)
    ) {
      return { owner: isPlaceholderOwner(candidate) ? null : candidate, text: colonMatch[2]!.trim() };
    }
  }
  return { owner: null, text: raw };
}

/**
 * Extract structured action items from a finished Markdown summary.
 * Supports Markdown tables (Meeting minutes), owner-grouped checklists (Action items),
 * and flat bullet lists under Action Items / Follow-ups sections.
 */
export function extractActionItems(markdown: string, userNames: string[] = []): ParsedActionItem[] {
  if (!markdown || !markdown.trim()) return [];
  const stripped = markdown.replace(/```[\s\S]*?```/g, "").replace(/~~~[\s\S]*?~~~/g, "");
  const lines = stripped.split(/\r?\n/);

  const items: ParsedActionItem[] = [];
  const seenHashes = new Set<string>();
  const consumedLines = new Set<number>();

  const pushItem = (raw: {
    owner: string | null;
    task: string;
    due: string | null;
    notes: string | null;
    completed: boolean;
  }) => {
    const taskTs = extractTimestamp(stripInlineMarkdown(raw.task));
    const cleanText = taskTs.cleanText;
    if (!cleanText || PLACEHOLDER_TASK_RE.test(cleanText)) return;
    const ownerClean = raw.owner ? stripInlineMarkdown(raw.owner) : null;
    const owner = ownerClean && !isPlaceholderOwner(ownerClean) ? ownerClean : null;

    const dueTs = raw.due ? extractTimestamp(stripInlineMarkdown(raw.due)) : { cleanText: "", timestampSec: null };
    const notesTs = raw.notes ? extractTimestamp(stripInlineMarkdown(raw.notes)) : { cleanText: "", timestampSec: null };
    let due = cleanDue(dueTs.cleanText);
    let notes: string | null = notesTs.cleanText || null;
    if (notes && PLACEHOLDER_TASK_RE.test(notes)) notes = null;

    if (due) {
      const remarkMatch = due.match(DUE_PLACEHOLDER_REMARK_RE);
      if (remarkMatch) {
        const extra = remarkMatch[1]!.trim();
        due = null;
        if (extra && (!notes || !notes.includes(extra))) {
          notes = notes ? `${notes} · ${extra}` : extra;
        }
      }
    }

    const timestampSec = taskTs.timestampSec ?? dueTs.timestampSec ?? notesTs.timestampSec;
    const hash = actionHash(owner, cleanText);
    if (seenHashes.has(hash)) return;
    seenHashes.add(hash);
    items.push({
      hash,
      owner,
      task: cleanText,
      due,
      notes: notes || null,
      timestampSec,
      completed: raw.completed,
      isEveryone: isEveryoneOwner(owner),
      matchesUser: ownerMatchesNames(owner, userNames),
    });
  };

  let inActionSection = false;
  let actionSectionLevel = 0;
  let ownerSection: { owner: string | null; level: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    if (consumedLines.has(i)) continue;
    const line = lines[i]!;
    if (line.length > MAX_ACTION_LINE_CHARS) continue;
    const trimmed = line.trim();

    // Headings control section & owner context.
    const hm = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hm) {
      const level = hm[1]!.length;
      const title = stripHeadingDecoration(hm[2]!.replace(/#+$/, "").trim());
      if (ACTION_HEADING_RE.test(title)) {
        inActionSection = true;
        actionSectionLevel = level;
        ownerSection = null;
      } else {
        if (inActionSection && level <= actionSectionLevel) {
          inActionSection = false;
          actionSectionLevel = 0;
        }
        if (level >= 2 && !EXCLUDED_OWNER_HEADING_RE.test(title) && title.length <= 80) {
          ownerSection = { owner: isPlaceholderOwner(title) ? null : title, level };
        } else {
          ownerSection = null;
        }
      }
      continue;
    }

    // 1) Markdown tables (header line followed by separator line)
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed);
      const cols = classifyTableHeaders(headers);
      const qualifies = (cols.ownerCol >= 0 && cols.taskCol >= 0) || (inActionSection && cols.taskCol >= 0);
      if (qualifies) {
        consumedLines.add(i);
        consumedLines.add(i + 1);
        let r = i + 2;
        while (r < lines.length) {
          const rowRaw = lines[r]!;
          if (rowRaw.length > MAX_ACTION_LINE_CHARS) {
            r++;
            continue;
          }
          const rowTrimmed = rowRaw.trim();
          if (!rowTrimmed || !rowTrimmed.includes("|") || /^#{1,6}\s/.test(rowTrimmed)) break;
          consumedLines.add(r);
          const cells = splitTableRow(rowTrimmed);
          const rawTask = cells[cols.taskCol] ?? "";
          const { text: taskWithoutDue, due: inlineDue, owner: inlineOwner } = extractTrailingDueAndOwner(rawTask);
          const rawOwner = cols.ownerCol >= 0 ? (cells[cols.ownerCol] ?? null) : inlineOwner;
          const rawDue = cols.dueCol >= 0 ? (cells[cols.dueCol] ?? null) : inlineDue;
          const rawNotes = cols.notesCol >= 0 ? (cells[cols.notesCol] ?? null) : null;
          const completed = /^\[[xX]\]\s+/.test(taskWithoutDue);
          const cleanTask = taskWithoutDue.replace(/^\[[ xX]\]\s+/, "");
          pushItem({
            owner: rawOwner,
            task: cleanTask,
            due: rawDue,
            notes: rawNotes,
            completed,
          });
          r++;
        }
        i = r - 1;
        continue;
      }
    }

    // 2) Checklist / bullet lines
    const bm = trimmed.match(/^(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.+)$/);
    if (!bm) continue;
    const hasCheckbox = bm[1] !== undefined;
    const completed = bm[1]?.toLowerCase() === "x";
    const bodyRaw = bm[2]!.trim();

    if (hasCheckbox && ownerSection !== null && ownerSection.level >= 2) {
      // Owner-grouped checklist (e.g. builtin-actions `## Alice` or `## Action items` -> `### Alice`)
      const { text, due, owner: trailingOwner } = extractTrailingDueAndOwner(bodyRaw);
      pushItem({
        owner: trailingOwner ?? ownerSection.owner,
        task: text,
        due,
        notes: null,
        completed,
      });
      continue;
    }

    if (inActionSection && ownerSection !== null && ownerSection.level > actionSectionLevel) {
      // Plain bullet inside an owner subsection under Action items
      const { text, due, owner: trailingOwner } = extractTrailingDueAndOwner(bodyRaw);
      pushItem({
        owner: trailingOwner ?? ownerSection.owner,
        task: text,
        due,
        notes: null,
        completed,
      });
      continue;
    }

    if (inActionSection) {
      // Flat bullets under Action items / Follow-ups
      const { text: withoutTail, due, owner: trailingOwner } = extractTrailingDueAndOwner(bodyRaw);
      const { owner: leadingOwner, text } = parseLeadingOwner(withoutTail);
      pushItem({
        owner: trailingOwner ?? leadingOwner,
        task: text,
        due,
        notes: null,
        completed,
      });
    }
  }

  return items;
}
