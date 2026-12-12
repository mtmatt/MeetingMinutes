import { config } from "../config";
import { db, now } from "../db";
import { decryptSecret, encryptSecret } from "../lib/crypto";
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

export type TodoistErrorCode =
  | "todoist_not_connected"
  | "todoist_unauthorized"
  | "todoist_rate_limited"
  | "todoist_bad_request"
  | "todoist_unreachable";

export class TodoistError extends Error {
  constructor(
    readonly status: 400 | 401 | 429 | 502 | 503,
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
  init: { method?: string; body?: unknown } = {},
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
  let res: Response;
  try {
    res = await safeFetch(
      `${apiBase()}${path}`,
      {
        method: init.method ?? "GET",
        headers,
        body,
        signal: AbortSignal.timeout(15_000),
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

  if (res.status === 401 || res.status === 403) {
    throw new TodoistError(
      401,
      "todoist_unauthorized",
      "Todoist rejected this API token. Check or reconnect it in Settings.",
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

/** Verify, encrypt, and save a user's Todoist personal API token. */
export async function saveTodoistToken(
  userId: string,
  token: string,
  projectId?: string | null,
): Promise<{ projects: TodoistProject[]; projectId: string | null }> {
  const clean = token.trim();
  const projects = await verifyAndFetchProjects(clean);
  const enc = encryptSecret(clean);
  if (projectId !== undefined) {
    const pid = projectId?.trim() || null;
    db.query("UPDATE users SET todoist_token_enc = $enc, todoist_project_id = $pid, updated_at = $t WHERE id = $id").run({
      id: userId,
      enc,
      pid,
      t: now(),
    });
    return { projects, projectId: pid };
  }
  db.query("UPDATE users SET todoist_token_enc = $enc, updated_at = $t WHERE id = $id").run({
    id: userId,
    enc,
    t: now(),
  });
  const row = db
    .query<{ todoist_project_id: string | null }, { id: string }>("SELECT todoist_project_id FROM users WHERE id = $id")
    .get({ id: userId });
  return { projects, projectId: row?.todoist_project_id ?? null };
}

export function disconnectTodoist(userId: string): void {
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
  try {
    return decryptSecret(user.todoist_token_enc);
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

function formatYmd(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Convert an extracted due expression into Todoist v1 task fields.
 * Recognizes ISO YYYY-MM-DD dates and M/D, M-D, or M月D日 relative to `refMs`,
 * falling back to natural-language `due_string` + `due_lang`.
 */
export function resolveDuePayload(
  due: string,
  refMs: number = now(),
): { due_date?: string; due_string?: string; due_lang?: string } {
  const trimmed = due.trim();
  if (!trimmed) return {};

  const iso = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    const formatted = formatYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (formatted) return { due_date: formatted };
  }

  const md =
    trimmed.match(/^(\d{1,2})\s*[/\-]\s*(\d{1,2})$/) ??
    trimmed.match(/^(\d{1,2})\s*月\s*(\d{1,2})\s*[日號]?$/);
  if (md) {
    const month = Number(md[1]);
    const day = Number(md[2]);
    // Reference calendar date in Taiwan time (UTC+8).
    const refTw = new Date(refMs + 8 * 3600_000);
    let year = refTw.getUTCFullYear();
    const candidate = formatYmd(year, month, day);
    if (candidate) {
      const candidateMs = Date.UTC(year, month - 1, day) - 8 * 3600_000;
      if (candidateMs < refMs - 60 * 86_400_000) {
        year += 1;
      }
      const adjusted = formatYmd(year, month, day);
      if (adjusted) return { due_date: adjusted };
    }
  }

  return {
    due_string: trimmed,
    due_lang: /[\u3400-\u9fff]/.test(trimmed) ? "tw" : "en",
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
      url: r.todoist_url,
      importedAt: r.imported_at,
    });
  }
  return map;
}

function fallbackItemHash(owner: string | null | undefined, task: string): string {
  const o = owner ? normalizeMatchName(owner) : "";
  const t = normalizeMatchName(task);
  return sha256(`${o}|${t}`).slice(0, 16);
}

/**
 * Create Todoist tasks for selected action items from a summary, recording successful
 * imports in `todoist_imports` and gracefully falling back if `due_string` cannot be parsed.
 */
export async function importActionItemsToTodoist(
  user: UserRow,
  meeting: MeetingRow,
  summaryId: string,
  items: TodoistImportInput[],
  opts: { projectId?: string | null; labels?: string[]; origin?: string | null } = {},
): Promise<TodoistImportResult> {
  if (items.length > 50) {
    throw new TodoistError(400, "todoist_bad_request", "At most 50 tasks can be imported at once.");
  }
  const token = decryptUserToken(user);
  const baseUrl = (config.publicUrl || opts.origin || "").replace(/\/+$/, "");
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
    const duePayload = dueRaw ? resolveDuePayload(dueRaw, refMs) : {};

    const buildBody = (withDue: boolean, extraNote?: string) => {
      const lines = extraNote ? [...descLines, extraNote] : descLines;
      const body: Record<string, unknown> = {
        content,
        description: lines.join("\n").slice(0, 4000),
      };
      if (projectId) body.project_id = projectId;
      if (labels.length > 0) body.labels = labels;
      if (withDue) Object.assign(body, duePayload);
      return body;
    };

    try {
      let resp: { id?: string | number; url?: string | null };
      try {
        resp = await todoistFetch<{ id?: string | number; url?: string | null }>("/tasks", token, {
          method: "POST",
          body: buildBody(true),
        });
      } catch (e) {
        if (e instanceof TodoistError && e.code === "todoist_bad_request" && duePayload.due_string && dueRaw) {
          // Todoist could not parse natural-language due_string: retry without due_string and preserve in description.
          resp = await todoistFetch<{ id?: string | number; url?: string | null }>("/tasks", token, {
            method: "POST",
            body: buildBody(false, `Due: ${dueRaw}`),
          });
        } else {
          throw e;
        }
      }
      const taskId = String(resp?.id ?? "");
      const url = typeof resp?.url === "string" ? resp.url : taskId ? `https://app.todoist.com/app/task/${taskId}` : null;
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
      if (e instanceof TodoistError && (e.code === "todoist_unauthorized" || e.code === "todoist_rate_limited")) {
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
}
