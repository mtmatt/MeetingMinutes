import { config } from "../config";
import { db, now } from "../db";
import { decryptSecret, encryptSecret, isLegacySecretFormat } from "../lib/crypto";
import { safeFetch } from "../lib/safeFetch";
import { formatClock, sha256 } from "../lib/util";
import type { MeetingRow, UserRow } from "../types";
import { normalizeMatchName } from "./actionItems";

const PROD_BASE = "https://api.todoist.com/api/v1";
let testBaseUrl: string | null = null;

/** Override the Todoist API base URL in tests (points at a local fake Todoist server). */
export function setTodoistBaseUrlForTest(url: string | null) {
  if (!config.isTest) throw new Error("setTodoistBaseUrlForTest is only allowed in test environment.");
  testBaseUrl = url ? url.replace(/\/+$/, "") : null;
}

function apiBase(): string {
  return testBaseUrl ?? PROD_BASE;
}

export type TodoistDueField = "auto" | "date" | "deadline" | "both";

export interface ResolvedDue {
  date: string;
  time: string | null;
}

export interface TodoistUserProfile {
  isPremium: boolean;
  timezone: string | null;
  gmtOffsetMin: number | null;
}

export type TodoistErrorCode =
  | "todoist_not_connected"
  | "todoist_unauthorized"
  | "todoist_forbidden"
  | "todoist_rate_limited"
  | "todoist_bad_request"
  | "todoist_unreachable";

export class TodoistError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 429 | 502 | 503,
    readonly code: TodoistErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface TodoistProject {
  id: string;
  name: string;
  inboxProject: boolean;
}

export interface TodoistImportInput {
  hash?: string;
  task: string;
  owner?: string | null;
  due?: string | null;
  notes?: string | null;
  timestampSec?: number | null;
}

export interface ImportedTodoistInfo {
  taskId: string;
  url: string | null;
  importedAt: number;
}

export interface TodoistCreatedTask {
  hash: string;
  taskId: string;
  url: string | null;
  content: string;
}

export interface TodoistFailedTask {
  hash: string;
  content: string;
  error: string;
}

export interface TodoistImportResult {
  created: TodoistCreatedTask[];
  failed: TodoistFailedTask[];
  error?: string;
}

async function todoistFetch<T>(
  path: string,
  token: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const allowLocal = config.isTest && !!testBaseUrl;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const signal = init.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000);
  let res: Response;
  try {
    res = await safeFetch(
      `${apiBase()}${path}`,
      {
        method: init.method ?? "GET",
        headers,
        body,
        signal,
      },
      { allowLoopback: allowLocal, allowPrivate: allowLocal },
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new TodoistError(503, "todoist_unreachable", `Could not reach Todoist: ${msg}`);
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (res.status === 401) {
    throw new TodoistError(
      401,
      "todoist_unauthorized",
      "Todoist rejected this API token. Check or reconnect it in Settings.",
    );
  }
  if (res.status === 403) {
    const detail =
      data && typeof data === "object"
        ? String((data as Record<string, unknown>).error ?? (data as Record<string, unknown>).message ?? "")
        : typeof data === "string"
          ? data.slice(0, 200)
          : "";
    throw new TodoistError(
      403,
      "todoist_forbidden",
      detail || "Todoist denied this operation for the current account.",
    );
  }
  if (res.status === 429) {
    throw new TodoistError(429, "todoist_rate_limited", "Todoist rate limit reached. Try again shortly.");
  }
  if (res.status === 400 || res.status === 422) {
    const detail =
      data && typeof data === "object"
        ? String((data as Record<string, unknown>).error ?? (data as Record<string, unknown>).message ?? "")
        : typeof data === "string"
          ? data.slice(0, 200)
          : "";
    throw new TodoistError(400, "todoist_bad_request", detail || "Todoist rejected the request.");
  }
  if (!res.ok) {
    throw new TodoistError(502, "todoist_unreachable", `Todoist returned HTTP ${res.status}.`);
  }
  return data as T;
}

interface TodoistProjectApiRow {
  id: string | number;
  name: string;
  inbox_project?: boolean;
  is_archived?: boolean;
  is_deleted?: boolean;
}

/** Verify a Todoist personal API token against Unified API v1 and return its projects. */
export async function verifyAndFetchProjects(token: string): Promise<TodoistProject[]> {
  const clean = token.trim();
  if (!clean) throw new TodoistError(400, "todoist_bad_request", "Todoist API token is required.");
  const projects: TodoistProject[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < 5 && projects.length < 250; page++) {
    const qs: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const data: { results?: TodoistProjectApiRow[]; next_cursor?: string | null } | TodoistProjectApiRow[] =
      await todoistFetch<{ results?: TodoistProjectApiRow[]; next_cursor?: string | null } | TodoistProjectApiRow[]>(
        `/projects${qs}`,
        clean,
      );
    const list = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : [];
    for (const p of list) {
      if (p.is_deleted || p.is_archived) continue;
      projects.push({
        id: String(p.id),
        name: String(p.name ?? ""),
        inboxProject: !!p.inbox_project,
      });
      if (projects.length >= 250) break;
    }
    cursor = !Array.isArray(data) && typeof data?.next_cursor === "string" && data.next_cursor ? data.next_cursor : null;
    if (!cursor) break;
  }
  return projects;
}

const PROFILE_CACHE_TTL_MS = 10 * 60_000;
const profileCache = new Map<string, { tokenHash: string; profile: TodoistUserProfile; expiresAt: number }>();

/** Clear cached Todoist user profile metadata (for tests). */
export function clearTodoistProfileCacheForTest(): void {
  profileCache.clear();
}

function parseGmtOffsetMinutes(tzInfo: unknown): number | null {
  if (!tzInfo || typeof tzInfo !== "object") return null;
  const tz = tzInfo as Record<string, unknown>;
  if (typeof tz.gmt_string === "string") {
    const m = tz.gmt_string.trim().match(/^([+-])(\d{1,2}):(\d{2})$/);
    if (m) {
      const sign = m[1] === "-" ? -1 : 1;
      return sign * (Number(m[2]) * 60 + Number(m[3]));
    }
  }
  if (typeof tz.hours === "number" && Number.isFinite(tz.hours)) {
    const mins = typeof tz.minutes === "number" && Number.isFinite(tz.minutes) ? Math.abs(tz.minutes) : 0;
    return tz.hours < 0 ? tz.hours * 60 - mins : tz.hours * 60 + mins;
  }
  return null;
}

/**
 * Fetch Todoist user plan & timezone metadata (`GET /user` on Unified API v1),
 * cached briefly per user/token to detect Paid (`is_premium`) deadline support.
 */
export async function fetchTodoistUserProfile(
  token: string,
  cacheKey?: string,
  signal?: AbortSignal,
): Promise<TodoistUserProfile> {
  const clean = token.trim();
  const tokenHash = sha256(clean);
  const key = cacheKey ?? tokenHash;
  const cached = profileCache.get(key);
  const t = now();
  if (cached && cached.tokenHash === tokenHash && cached.expiresAt > t) {
    return cached.profile;
  }

  try {
    const data = await todoistFetch<Record<string, unknown>>("/user", clean, { signal });
    const isPremium =
      Boolean(data?.is_premium) ||
      (typeof data?.premium_status === "string" && data.premium_status !== "" && data.premium_status !== "not_premium");
    const tzInfo = data?.tz_info && typeof data.tz_info === "object" ? (data.tz_info as Record<string, unknown>) : null;
    const timezone = tzInfo && typeof tzInfo.timezone === "string" ? tzInfo.timezone : null;
    const gmtOffsetMin = parseGmtOffsetMinutes(tzInfo);
    const profile: TodoistUserProfile = { isPremium, timezone, gmtOffsetMin };
    profileCache.set(key, { tokenHash, profile, expiresAt: t + PROFILE_CACHE_TTL_MS });
    return profile;
  } catch (e) {
    if (e instanceof TodoistError && e.code === "todoist_unauthorized") throw e;
    return { isPremium: false, timezone: null, gmtOffsetMin: null };
  }
}

function todoistTokenAad(userId: string): string {
  return `mm:todoist_token:${userId}`;
}

/** Validate that a Todoist task link uses https:// on a *.todoist.com host (rejecting javascript:/phishing links). */
export function sanitizeTodoistUrl(rawUrl: unknown, rawTaskId?: string): string | null {
  if (typeof rawUrl === "string" && rawUrl.trim()) {
    try {
      const u = new URL(rawUrl.trim());
      const host = u.hostname.toLowerCase();
      if (u.protocol === "https:" && (host === "todoist.com" || host.endsWith(".todoist.com"))) {
        return u.toString();
      }
    } catch {
      return null;
    }
    return null;
  }
  if (typeof rawTaskId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(rawTaskId)) {
    return `https://app.todoist.com/app/task/${encodeURIComponent(rawTaskId)}`;
  }
  return null;
}

/** Verify, encrypt with user-bound AAD, and save a user's Todoist personal API token. */
export async function saveTodoistToken(
  userId: string,
  token: string,
  projectId?: string | null,
): Promise<{ projects: TodoistProject[]; projectId: string | null; isPremium: boolean }> {
  const clean = token.trim();
  profileCache.delete(userId);
  const [projects, profile] = await Promise.all([
    verifyAndFetchProjects(clean),
    fetchTodoistUserProfile(clean, userId),
  ]);
  const enc = encryptSecret(clean, todoistTokenAad(userId));
  if (projectId !== undefined) {
    const pid = projectId?.trim() || null;
    db.query("UPDATE users SET todoist_token_enc = $enc, todoist_project_id = $pid, updated_at = $t WHERE id = $id").run({
      id: userId,
      enc,
      pid,
      t: now(),
    });
    return { projects, projectId: pid, isPremium: profile.isPremium };
  }
  db.query("UPDATE users SET todoist_token_enc = $enc, updated_at = $t WHERE id = $id").run({
    id: userId,
    enc,
    t: now(),
  });
  const row = db
    .query<{ todoist_project_id: string | null }, { id: string }>("SELECT todoist_project_id FROM users WHERE id = $id")
    .get({ id: userId });
  return { projects, projectId: row?.todoist_project_id ?? null, isPremium: profile.isPremium };
}

export function disconnectTodoist(userId: string): void {
  profileCache.delete(userId);
  db.query("UPDATE users SET todoist_token_enc = NULL, todoist_project_id = NULL, updated_at = $t WHERE id = $id").run({
    id: userId,
    t: now(),
  });
}

export function saveTodoistProject(userId: string, projectId: string | null): void {
  db.query("UPDATE users SET todoist_project_id = $pid, updated_at = $t WHERE id = $id").run({
    id: userId,
    pid: projectId?.trim() || null,
    t: now(),
  });
}

function decryptUserToken(user: UserRow): string {
  if (!user.todoist_token_enc) {
    throw new TodoistError(400, "todoist_not_connected", "Connect your Todoist API token in Settings first.");
  }
  const encoded = user.todoist_token_enc;
  const aad = todoistTokenAad(user.id);
  try {
    const token = decryptSecret(encoded, aad);
    if (isLegacySecretFormat(encoded)) {
      const upgraded = encryptSecret(token, aad);
      db.query(
        "UPDATE users SET todoist_token_enc = $enc, updated_at = $t WHERE id = $id AND todoist_token_enc = $prev",
      ).run({ id: user.id, enc: upgraded, prev: encoded, t: now() });
    }
    return token;
  } catch {
    throw new TodoistError(
      400,
      "todoist_not_connected",
      "Your stored Todoist token could not be decrypted. Please reconnect it in Settings.",
    );
  }
}

export async function listTodoistProjects(user: UserRow): Promise<TodoistProject[]> {
  return verifyAndFetchProjects(decryptUserToken(user));
}

export async function getTodoistProjectsAndPlan(user: UserRow): Promise<{ projects: TodoistProject[]; isPremium: boolean }> {
  const token = decryptUserToken(user);
  const [projects, profile] = await Promise.all([
    verifyAndFetchProjects(token),
    fetchTodoistUserProfile(token, user.id),
  ]);
  return { projects, isPremium: profile.isPremium };
}

function formatYmd(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatOffset(offsetMin: number): string {
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function formatHm(hour: number, minute: number): string | null {
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseSmallNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed === "十") return 10;
  if (trimmed.length === 2 && trimmed.startsWith("十")) {
    const ones = CN_DIGITS[trimmed[1]!];
    return ones !== undefined ? 10 + ones : null;
  }
  if (trimmed.length === 2 && trimmed.endsWith("十")) {
    const tens = CN_DIGITS[trimmed[0]!];
    return tens !== undefined ? tens * 10 : null;
  }
  if (trimmed.length === 3 && trimmed[1] === "十") {
    const tens = CN_DIGITS[trimmed[0]!];
    const ones = CN_DIGITS[trimmed[2]!];
    return tens !== undefined && ones !== undefined ? tens * 10 + ones : null;
  }
  if (trimmed.length === 1 && CN_DIGITS[trimmed] !== undefined) {
    return CN_DIGITS[trimmed]!;
  }
  return null;
}

const CN_DOW: Record<string, number> = {
  一: 1,
  "1": 1,
  二: 2,
  "2": 2,
  三: 3,
  "3": 3,
  四: 4,
  "4": 4,
  五: 5,
  "5": 5,
  六: 6,
  "6": 6,
  日: 7,
  天: 7,
  "7": 7,
};

const EN_DOW: Record<string, number> = {
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
  sun: 7,
  sunday: 7,
};

/**
 * Deterministically resolve a concrete calendar date (YYYY-MM-DD) and optional time-of-day (HH:mm)
 * from natural-language English or Traditional Chinese due phrases relative to `refMs` in `offsetMin`.
 */
export function resolveDueDate(due: string, refMs: number = now(), offsetMin: number = 480): ResolvedDue | null {
  if (!due || due.length > 120) return null;
  let text = due.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!text) return null;

  let time: string | null = null;
  let impliedToday = false;

  // 1) Extract explicit HH:mm (with optional am/pm)
  const colonTime = text.match(/(?:^|\s|T)(?:at\s+|@\s*)?(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?(?=$|\s|[前之以內為])/i);
  if (colonTime) {
    let h = Number(colonTime[1]);
    const m = Number(colonTime[2]);
    const ampm = colonTime[3]?.toLowerCase();
    if (ampm === "pm" && h >= 1 && h < 12) h += 12;
    else if (ampm === "am" && h === 12) h = 0;
    const hm = formatHm(h, m);
    if (hm) {
      time = hm;
      text = `${text.slice(0, colonTime.index!)} ${text.slice(colonTime.index! + colonTime[0].length)}`.trim();
    }
  }

  // 2) Extract 12h English clock (e.g. "5pm", "at 9 am")
  if (!time) {
    const enClock = text.match(/(?:^|\s)(?:at\s+)?(\d{1,2})\s*(am|pm)\b/i);
    if (enClock) {
      let h = Number(enClock[1]);
      const ampm = enClock[2]!.toLowerCase();
      if (ampm === "pm" && h >= 1 && h < 12) h += 12;
      else if (ampm === "am" && h === 12) h = 0;
      const hm = formatHm(h, 0);
      if (hm) {
        time = hm;
        text = `${text.slice(0, enClock.index!)} ${text.slice(enClock.index! + enClock[0].length)}`.trim();
      }
    }
  }

  // 3) Extract Chinese clock (e.g. "下午三點半", "晚上 8 點", "14點30分")
  if (!time) {
    const cnClock = text.match(
      /(上午|早上|清晨|凌晨|中午|下午|傍晚|晚上|今晚)?([0-9零〇一二兩三四五六七八九十]{1,4})\s*[點時](?:\s*(半)|(?:\s*([0-9零〇一二三四五六七八九十]{1,4})\s*分?))?/,
    );
    if (cnClock) {
      let h = parseSmallNumber(cnClock[2]!);
      const m = cnClock[3] ? 30 : cnClock[4] ? parseSmallNumber(cnClock[4]) : 0;
      if (h !== null && m !== null) {
        const period = cnClock[1] ?? "";
        if ((period === "下午" || period === "傍晚" || period === "晚上" || period === "今晚") && h < 12) h += 12;
        else if (period === "中午" && h >= 1 && h <= 6) h += 12;
        else if ((period === "凌晨" || period === "早上" || period === "上午" || period === "清晨") && h === 12) h = 0;
        const hm = formatHm(h, m);
        if (hm) {
          time = hm;
          const keepToday = period === "今晚";
          text = `${text.slice(0, cnClock.index!)}${keepToday ? "今天" : " "}${text.slice(cnClock.index! + cnClock[0].length)}`.trim();
        }
      }
    }
  }

  // 4) Extract symbolic times of day (中午前, 下班前, eod, noon, etc.)
  if (!time) {
    const symPatterns: { re: RegExp; time: string; todayIfEmpty: boolean }[] = [
      { re: /(?:中午前|中午|\bnoon\b)/i, time: "12:00", todayIfEmpty: false },
      { re: /(?:下班前|下班|\beod\b|\bend of (?:the )?day\b)/i, time: "18:00", todayIfEmpty: true },
      { re: /(?:\btonight\b|今晚)/i, time: "20:00", todayIfEmpty: true },
      { re: /(?:早上|上午|清晨|\bmorning\b)/i, time: "09:00", todayIfEmpty: false },
      { re: /(?:下午|\bafternoon\b)/i, time: "14:00", todayIfEmpty: false },
      { re: /(?:晚上|傍晚|\bevening\b)/i, time: "20:00", todayIfEmpty: false },
    ];
    for (const p of symPatterns) {
      const m = text.match(p.re);
      if (m) {
        time = p.time;
        impliedToday = impliedToday || p.todayIfEmpty;
        text = `${text.slice(0, m.index!)} ${text.slice(m.index! + m[0].length)}`.trim();
        break;
      }
    }
  }

  // Strip common deadline prefixes/suffixes (keep 內 intact for 週內 handling)
  for (let pass = 0; pass < 3; pass++) {
    const next = text
      .replace(/^(?:by|before|until|on|due(?:\s+on)?|at|於|在|最遲於|最晚於)\s+/i, "")
      .replace(/(?:前完成|以前|之前|為止|前|左右|到期的?)$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (next === text) break;
    text = next;
  }

  const offsetMs = offsetMin * 60_000;
  const refLocal = new Date(refMs + offsetMs);
  const refYear = refLocal.getUTCFullYear();
  const refMonth = refLocal.getUTCMonth() + 1;
  const refDay = refLocal.getUTCDate();
  const refIsoDow = ((refLocal.getUTCDay() + 6) % 7) + 1; // 1=Mon..7=Sun

  const addDaysYmd = (days: number): string => {
    const target = new Date(Date.UTC(refYear, refMonth - 1, refDay + days));
    return formatYmd(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate())!;
  };

  if (!text) {
    return impliedToday ? { date: addDaysYmd(0), time } : null;
  }

  // A) ISO YYYY-MM-DD / YYYY/MM/DD
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    const formatted = formatYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (formatted) return { date: formatted, time };
  }

  // B) M/D, M-D, M月D日, M月D號
  const md = text.match(/^(\d{1,2})\s*[/\-]\s*(\d{1,2})$/) ?? text.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*[日號]?$/);
  if (md) {
    const month = Number(md[1]);
    const day = Number(md[2]);
    let year = refYear;
    const candidate = formatYmd(year, month, day);
    if (candidate) {
      const candidateMs = Date.UTC(year, month - 1, day) - offsetMs;
      if (candidateMs < refMs - 60 * 86_400_000) {
        year += 1;
      }
      const adjusted = formatYmd(year, month, day);
      if (adjusted) return { date: adjusted, time };
    }
  }

  // C) Chinese relative days
  if (/^(?:今天|今日|本日|今早)$/.test(text)) return { date: addDaysYmd(0), time };
  if (/^(?:明天|明日|明早|明晚)$/.test(text)) return { date: addDaysYmd(1), time };
  if (/^(?:後天|後日)$/.test(text)) return { date: addDaysYmd(2), time };
  if (/^大後天$/.test(text)) return { date: addDaysYmd(3), time };

  // D) Chinese weekdays ("下週三", "週日中午前" -> "週日", "星期五", "這禮拜一")
  const cnWeek = text.match(
    /^(下下|下個?|這個?|本個?)?\s*(?:週|周|禮拜|星期)\s*([一二三四五六日天1-7])$/,
  );
  if (cnWeek) {
    const prefix = cnWeek[1] ?? "";
    const targetDow = CN_DOW[cnWeek[2]!]!;
    let delta: number;
    if (prefix.startsWith("下下")) {
      delta = 8 - refIsoDow + (targetDow - 1) + 7;
    } else if (prefix.startsWith("下")) {
      delta = 8 - refIsoDow + (targetDow - 1);
    } else {
      delta = (targetDow - refIsoDow + 7) % 7;
    }
    return { date: addDaysYmd(delta), time };
  }

  // E) Chinese week/month boundaries
  if (/^(?:(?:這個?|本個?)?\s*(?:週|周|禮拜|星期)\s*內|(?:這個?|本)?\s*(?:週|周|禮拜|星期)\s*末)$/.test(text)) {
    return { date: addDaysYmd(7 - refIsoDow), time };
  }
  if (/^下個?\s*(?:週|周|禮拜|星期)\s*末$/.test(text)) {
    return { date: addDaysYmd(7 - refIsoDow + 7), time };
  }
  if (/^(?:(?:這個?|本個?)?\s*月底|本月結束)$/.test(text)) {
    return { date: formatYmd(refYear, refMonth, lastDayOfMonth(refYear, refMonth))!, time };
  }
  if (/^下個?\s*月底$/.test(text)) {
    const ny = refMonth === 12 ? refYear + 1 : refYear;
    const nm = refMonth === 12 ? 1 : refMonth + 1;
    return { date: formatYmd(ny, nm, lastDayOfMonth(ny, nm))!, time };
  }

  // F) English relative days, weekdays, and endpoints
  const low = text.toLowerCase();
  if (low === "today") return { date: addDaysYmd(0), time };
  if (low === "tomorrow" || low === "tmr") return { date: addDaysYmd(1), time };

  const enWeek = low.match(/^(next|this)?\s*(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)$/);
  if (enWeek) {
    const prefix = enWeek[1] ?? "";
    const targetDow = EN_DOW[enWeek[2]!]!;
    const delta = prefix === "next" ? 8 - refIsoDow + (targetDow - 1) : (targetDow - refIsoDow + 7) % 7;
    return { date: addDaysYmd(delta), time };
  }
  if (/^(?:this\s+)?(?:eow|end\s+of\s+(?:the\s+)?week|weekend)$/.test(low)) {
    return { date: addDaysYmd(7 - refIsoDow), time };
  }
  if (low === "next weekend") {
    return { date: addDaysYmd(7 - refIsoDow + 7), time };
  }
  if (/^(?:this\s+)?(?:eom|end\s+of\s+(?:the\s+)?month)$/.test(low)) {
    return { date: formatYmd(refYear, refMonth, lastDayOfMonth(refYear, refMonth))!, time };
  }
  if (/^next\s+(?:month\s+end|end\s+of\s+(?:next\s+)?month)$/.test(low)) {
    const ny = refMonth === 12 ? refYear + 1 : refYear;
    const nm = refMonth === 12 ? 1 : refMonth + 1;
    return { date: formatYmd(ny, nm, lastDayOfMonth(ny, nm))!, time };
  }

  return null;
}

export interface TodoistDuePayload {
  due_date?: string;
  due_datetime?: string;
  due_string?: string;
  due_lang?: string;
  deadline_date?: string;
}

/**
 * Convert an extracted due expression into Todoist v1 task fields.
 * Uses deterministic resolution to set `due_date`/`due_datetime` and/or `deadline_date` (Pro/Paid),
 * falling back to natural-language `due_string` + `due_lang` (`zh_TW` / `en`).
 */
export function resolveDuePayload(
  due: string,
  refMs: number = now(),
  opts: { mode?: "date" | "deadline" | "both"; offsetMin?: number } = {},
): TodoistDuePayload {
  const trimmed = due.trim();
  if (!trimmed || trimmed.length > 120) return {};
  const mode = opts.mode ?? "date";
  const offsetMin = opts.offsetMin ?? 480;

  const resolved = resolveDueDate(trimmed, refMs, offsetMin);
  if (resolved) {
    const payload: TodoistDuePayload = {};
    if (mode === "date" || mode === "both") {
      if (resolved.time) {
        payload.due_datetime = `${resolved.date}T${resolved.time}:00${formatOffset(offsetMin)}`;
      } else {
        payload.due_date = resolved.date;
      }
    }
    if (mode === "deadline" || mode === "both") {
      payload.deadline_date = resolved.date;
    }
    return payload;
  }

  return {
    due_string: trimmed,
    due_lang: /[\u3400-\u9fff]/.test(trimmed) ? "zh_TW" : "en",
  };
}

export function listImportedItems(userId: string, summaryId: string): Map<string, ImportedTodoistInfo> {
  const rows = db
    .query<{ item_hash: string; todoist_task_id: string; todoist_url: string | null; imported_at: number }, { u: string; s: string }>(
      "SELECT item_hash, todoist_task_id, todoist_url, imported_at FROM todoist_imports WHERE user_id = $u AND summary_id = $s",
    )
    .all({ u: userId, s: summaryId });
  const map = new Map<string, ImportedTodoistInfo>();
  for (const r of rows) {
    map.set(r.item_hash, {
      taskId: r.todoist_task_id,
      url: sanitizeTodoistUrl(r.todoist_url),
      importedAt: r.imported_at,
    });
  }
  return map;
}

const inFlightTodoistExports = new Set<string>();

function fallbackItemHash(owner: string | null | undefined, task: string): string {
  const o = owner ? normalizeMatchName(owner) : "";
  const t = normalizeMatchName(task);
  return sha256(`${o}|${t}`).slice(0, 16);
}

/**
 * Create Todoist tasks for selected action items from a summary, recording successful
 * imports in `todoist_imports` and gracefully falling back if `deadline_date` or `due_string` fails.
 */
export async function importActionItemsToTodoist(
  user: UserRow,
  meeting: MeetingRow,
  summaryId: string,
  items: TodoistImportInput[],
  opts: {
    projectId?: string | null;
    labels?: string[];
    origin?: string | null;
    dueField?: TodoistDueField;
    signal?: AbortSignal;
    batchTimeoutMs?: number;
  } = {},
): Promise<TodoistImportResult> {
  if (items.length > 50) {
    throw new TodoistError(400, "todoist_bad_request", "At most 50 tasks can be imported at once.");
  }
  if (inFlightTodoistExports.has(user.id)) {
    throw new TodoistError(
      429,
      "todoist_rate_limited",
      "Another Todoist export is already in progress. Please wait a moment.",
    );
  }
  inFlightTodoistExports.add(user.id);
  const batchController = new AbortController();
  const batchTimer = setTimeout(
    () => batchController.abort(new Error("Todoist export timed out.")),
    Math.max(5_000, opts.batchTimeoutMs ?? 45_000),
  );
  const reqSignal = opts.signal ? AbortSignal.any([opts.signal, batchController.signal]) : batchController.signal;

  try {
    const token = decryptUserToken(user);
    const profile = await fetchTodoistUserProfile(token, user.id, reqSignal);
    const offsetMin = profile.gmtOffsetMin ?? 480;
    const requestedMode = opts.dueField ?? "auto";
    let effectiveMode: "date" | "deadline" | "both" =
      requestedMode === "date"
        ? "date"
        : requestedMode === "deadline"
          ? profile.isPremium
            ? "deadline"
            : "date"
          : requestedMode === "both"
            ? profile.isPremium
              ? "both"
              : "date"
            : profile.isPremium
              ? "deadline"
              : "date";

    const rawBase = config.publicUrl || (config.allowedHosts.length > 0 ? opts.origin ?? "" : "");
    const baseUrl = rawBase.replace(/\/+$/, "");
    const projectId = opts.projectId !== undefined ? opts.projectId?.trim() || null : user.todoist_project_id;
    const labels = (opts.labels ?? []).map((l) => l.trim()).filter(Boolean).slice(0, 10);
    const refMs = meeting.occurred_at ?? meeting.created_at;

    const created: TodoistCreatedTask[] = [];
    const failed: TodoistFailedTask[] = [];
    let fatalError: string | undefined;

    const insertImport = db.query(
      `INSERT OR REPLACE INTO todoist_imports
         (user_id, meeting_id, summary_id, item_hash, todoist_task_id, todoist_url, task_content, imported_at)
       VALUES ($u, $m, $s, $h, $tid, $url, $content, $t)`,
    );

    for (const item of items) {
      if (reqSignal.aborted) {
        fatalError = opts.signal?.aborted ? "Todoist export was canceled." : "Todoist export timed out.";
        break;
      }
      const content = item.task.trim().slice(0, 500);
      if (!content) continue;
      const hash = item.hash?.trim() || fallbackItemHash(item.owner, content);

      const descLines: string[] = [`Meeting: ${meeting.title}`];
      if (item.owner?.trim()) descLines.push(`Owner: ${item.owner.trim()}`);
      if (item.timestampSec != null && Number.isFinite(item.timestampSec) && item.timestampSec >= 0) {
        const ts = formatClock(item.timestampSec);
        const link = baseUrl ? `${baseUrl}/m/${encodeURIComponent(meeting.id)}?t=${Math.floor(item.timestampSec)}` : null;
        descLines.push(link ? `Timestamp: [${ts}](${link})` : `Timestamp: [${ts}]`);
      } else if (baseUrl) {
        descLines.push(`Link: ${baseUrl}/m/${encodeURIComponent(meeting.id)}`);
      }
      if (item.notes?.trim()) descLines.push(`Notes: ${item.notes.trim()}`);

      const dueRaw = item.due?.trim() || null;
      const resolvedDue = dueRaw ? resolveDueDate(dueRaw, refMs, offsetMin) : null;
      const duePayload = dueRaw ? resolveDuePayload(dueRaw, refMs, { mode: effectiveMode, offsetMin }) : {};
      const deadlineTimeNote =
        effectiveMode === "deadline" && resolvedDue?.time && dueRaw ? `Due: ${dueRaw}` : undefined;

      const buildBody = (dueObj: TodoistDuePayload, extraNote?: string) => {
        const lines = extraNote ? [...descLines, extraNote] : descLines;
        const body: Record<string, unknown> = {
          content,
          description: lines.join("\n").slice(0, 4000),
        };
        if (projectId) body.project_id = projectId;
        if (labels.length > 0) body.labels = labels;
        Object.assign(body, dueObj);
        return body;
      };

      const createTask = (body: Record<string, unknown>) =>
        todoistFetch<{ id?: string | number; url?: string | null }>("/tasks", token, {
          method: "POST",
          body,
          signal: reqSignal,
        });

      try {
        let resp: { id?: string | number; url?: string | null };
        try {
          resp = await createTask(buildBody(duePayload, deadlineTimeNote));
        } catch (e) {
          if (
            e instanceof TodoistError &&
            (e.code === "todoist_forbidden" || e.code === "todoist_bad_request") &&
            duePayload.deadline_date &&
            dueRaw
          ) {
            if (e.code === "todoist_forbidden") {
              effectiveMode = "date";
            }
            profileCache.delete(user.id);
            const datePayload = resolveDuePayload(dueRaw, refMs, { mode: "date", offsetMin });
            try {
              resp = await createTask(buildBody(datePayload));
            } catch (e2) {
              if (e2 instanceof TodoistError && e2.code === "todoist_bad_request" && datePayload.due_string) {
                resp = await createTask(buildBody({}, `Due: ${dueRaw}`));
              } else {
                throw e2;
              }
            }
          } else if (e instanceof TodoistError && e.code === "todoist_bad_request" && duePayload.due_string && dueRaw) {
            // Todoist could not parse natural-language due_string: retry without due_string and preserve in description.
            resp = await createTask(buildBody({}, `Due: ${dueRaw}`));
          } else {
            throw e;
          }
        }
        const taskId = String(resp?.id ?? "");
        const url = sanitizeTodoistUrl(resp?.url, taskId);
        insertImport.run({
          u: user.id,
          m: meeting.id,
          s: summaryId,
          h: hash,
          tid: taskId,
          url,
          content,
          t: now(),
        });
        created.push({ hash, taskId, url, content });
      } catch (e) {
        if (
          e instanceof TodoistError &&
          (e.code === "todoist_unauthorized" || e.code === "todoist_rate_limited" || e.code === "todoist_unreachable")
        ) {
          if (created.length === 0 && failed.length === 0) throw e;
          fatalError = e.message;
          failed.push({ hash, content, error: e.message });
          break;
        }
        failed.push({
          hash,
          content,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    return { created, failed, ...(fatalError ? { error: fatalError } : {}) };
  } finally {
    clearTimeout(batchTimer);
    inFlightTodoistExports.delete(user.id);
  }
}

/** Mark an imported Todoist task as completed (used when a series commitment is resolved). */
export async function completeTodoistTask(user: UserRow, taskId: string, signal?: AbortSignal): Promise<void> {
  const cleanId = taskId.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanId)) {
    throw new TodoistError(400, "todoist_bad_request", "Invalid Todoist task ID.");
  }
  const token = decryptUserToken(user);
  await todoistFetch<unknown>(`/tasks/${encodeURIComponent(cleanId)}/close`, token, {
    method: "POST",
    signal,
  });
}
