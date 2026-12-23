import { z } from "zod";
import { db, now } from "../db";
import { formatClock, newId } from "../lib/util";
import type { GlossaryRow, McpTokenRow, MeetingRow, SegmentRow, SpeakerRow, SummaryRow, UserRow } from "../types";
import { normalizeTerms } from "../routes/glossaries";
import { effectiveMeetingNames, extractActionItems, ownerMatchesNames } from "./actionItems";
import { mcpTodoistWriteLimiter } from "./mcpRateLimit";
import { meetingOptions, summaryExcerpt } from "./meetings";
import { getOwnedSeries, listSeries, seriesDetail } from "./series";
import { importActionItemsToTodoist, listImportedItems, TodoistError } from "./todoist";

export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export const MAX_MCP_REQUEST_BYTES = 32 * 1024;
export const MAX_MCP_RESPONSE_BYTES = 64 * 1024;
const MCP_ENVELOPE_BUDGET = MAX_MCP_RESPONSE_BYTES - 512;
const MAX_SUMMARY_CONTENT_BYTES = 44_000;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpContext {
  user: UserRow;
  token: McpTokenRow;
  origin: string | null;
  signal?: AbortSignal;
}

export function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string" && (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

const TOOL_COSTS: Record<string, number> = {
  list_meetings: 2,
  get_meeting: 2,
  get_summary: 2,
  search_meetings: 4,
  get_transcript: 4,
  list_action_items: 4,
  export_action_items_to_todoist: 10,
  list_glossaries: 2,
  upsert_glossary: 6,
  list_series: 2,
  get_series_state: 4,
};

/** Weighted cost units per MCP operation for burst/hour rate limiting. */
export function operationCost(method: string, toolName?: unknown): number {
  if (method === "tools/call" && typeof toolName === "string" && Object.hasOwn(TOOL_COSTS, toolName)) {
    return TOOL_COSTS[toolName] ?? 1;
  }
  return 1;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
    openWorldHint: boolean;
  };
  writeScope?: boolean;
}

const TOOL_DEFINITIONS: McpToolDef[] = [
  {
    name: "list_meetings",
    description:
      "List the authenticated user's meetings in reverse chronological order with compact metadata and summary excerpts (transcripts are omitted to save bandwidth).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max meetings to return (1-50, default 20)." },
        offset: { type: "integer", minimum: 0, description: "Pagination offset (default 0)." },
        status: {
          type: "string",
          enum: ["ready", "processing", "queued", "failed"],
          description: "Optional status filter.",
        },
        since: {
          type: ["string", "number"],
          description: "Optional start date/timestamp (ISO string or Unix ms) inclusive.",
        },
        until: {
          type: ["string", "number"],
          description: "Optional end date/timestamp (ISO string or Unix ms) inclusive.",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "search_meetings",
    description:
      "Search across the user's meeting titles, transcript segments, and finished summaries. Returns compact matching snippets with timestamps.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200, description: "Search keyword or phrase." },
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Max matching meetings (1-30, default 10)." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_meeting",
    description:
      "Get detailed metadata for a single meeting owned by the user, including speakers (with isMe matching the user's meeting name), summary metadata, and counts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["meetingId"],
      properties: {
        meetingId: { type: "string", minLength: 1, maxLength: 64, description: "The meeting ID." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_transcript",
    description:
      "Read a paginated slice of a meeting's transcript formatted with timestamps and speaker names. Use offset/limit or startSec/endSec to page through long meetings.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["meetingId"],
      properties: {
        meetingId: { type: "string", minLength: 1, maxLength: 64 },
        startSec: { type: "number", minimum: 0, description: "Optional start time in seconds." },
        endSec: { type: "number", minimum: 0, description: "Optional end time in seconds." },
        speaker: { type: "string", maxLength: 80, description: "Optional speaker name or speaker key filter." },
        offset: { type: "integer", minimum: 0, description: "Segment offset (default 0)." },
        limit: { type: "integer", minimum: 1, maximum: 300, description: "Max segments to return (1-300, default 100)." },
        maxChars: {
          type: "integer",
          minimum: 500,
          maximum: 48000,
          description: "Maximum transcript characters per response (500-48000, default 24000).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_summary",
    description:
      "Get a finished meeting summary (Markdown) along with parsed structured action items and their Todoist import status.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["meetingId"],
      properties: {
        meetingId: { type: "string", minLength: 1, maxLength: 64 },
        summaryId: { type: "string", maxLength: 64, description: "Optional summary ID; defaults to the latest finished summary." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "list_action_items",
    description:
      "Extract action items from one meeting or across recent meetings, indicating which items belong to the user and whether they were already imported to Todoist.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        meetingId: { type: "string", maxLength: 64, description: "Optional meeting ID. Omit to scan recent meetings." },
        onlyMine: { type: "boolean", description: "Return only items matching the user's meeting name (default false)." },
        userName: { type: "string", maxLength: 200, description: "Optional name override for matching action items." },
        limitMeetings: { type: "integer", minimum: 1, maximum: 20, description: "Recent meetings to scan when meetingId is omitted (1-20, default 10)." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "export_action_items_to_todoist",
    description:
      "Export action items from a finished meeting summary to the user's connected Todoist account (requires read_write token scope). Skips items already imported.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["meetingId"],
      properties: {
        meetingId: { type: "string", minLength: 1, maxLength: 64 },
        summaryId: { type: "string", maxLength: 64, description: "Optional summary ID; defaults to the latest finished summary." },
        onlyMine: { type: "boolean", description: "Export only items matching the user's meeting name (default true)." },
        userName: { type: "string", maxLength: 200, description: "Optional name override for owner filtering." },
        projectId: { type: "string", maxLength: 64, description: "Optional Todoist project ID; defaults to the user's configured project or Inbox." },
        labels: { type: "array", items: { type: "string", maxLength: 64 }, maxItems: 10 },
        dueField: {
          type: "string",
          enum: ["auto", "date", "deadline", "both"],
          description: "Where to store resolved due dates: 'deadline' (Todoist Pro), 'date' (schedule date), 'both', or 'auto' (deadline for Pro, date for Free).",
        },
        dryRun: { type: "boolean", description: "Preview which items would be imported without calling Todoist (default false)." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    writeScope: true,
  },
  {
    name: "list_glossaries",
    description:
      "List the authenticated user's custom ASR term lists (glossaries) of names, products, acronyms and codebase symbols.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "upsert_glossary",
    description:
      "Create or update a named ASR glossary (term list) for the user (requires read_write scope). Great for coding agents syncing codebase symbols, APIs, and jargon before an engineering meeting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "terms"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 80, description: "Glossary name (matched case-insensitively to update existing)." },
        terms: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 60 },
          minItems: 1,
          maxItems: 200,
          description: "List of terms, names, acronyms or code symbols.",
        },
        mode: {
          type: "string",
          enum: ["merge", "replace"],
          description: "Whether to merge into existing terms (default 'merge') or replace them entirely.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    writeScope: true,
  },
  {
    name: "list_series",
    description:
      "List the authenticated user's recurring meeting series with open/slipped commitment and active decision counts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_series_state",
    description:
      "Get the living ledger for a meeting series: recent meetings, open & slipped commitments, active & superseded decisions, and latest pre-meeting briefing.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["seriesId"],
      properties: {
        seriesId: { type: "string", minLength: 1, maxLength: 64, description: "The series ID." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function toolError(message: string) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes on a valid code-point boundary. */
function truncateUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const buf = Buffer.from(s, "utf8");
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function mcpToolPayload(text: string) {
  return { content: [{ type: "text", text }] };
}

function serializedEnvelopeBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(mcpToolPayload(text)), "utf8");
}

function toolJson(data: unknown) {
  let json = JSON.stringify(data);
  if (serializedEnvelopeBytes(json) <= MCP_ENVELOPE_BUDGET) {
    return mcpToolPayload(json);
  }
  // Safe structural trimming checking actual serialized MCP envelope byte length
  // (accounting for JSON double-escaping inside content[0].text and multibyte UTF-8).
  if (data && typeof data === "object") {
    const base: Record<string, unknown> = { ...(data as Record<string, unknown>), truncated: true };
    const stringField =
      typeof base.content === "string" ? "content" : typeof base.transcript === "string" ? "transcript" : null;
    if (stringField) {
      const original = base[stringField] as string;
      let budget = 32_000;
      while (budget >= 256) {
        const candidate = {
          ...base,
          [stringField]: truncateUtf8(original, budget) + "\n\n…(truncated)",
        };
        json = JSON.stringify(candidate);
        if (serializedEnvelopeBytes(json) <= MCP_ENVELOPE_BUDGET) {
          return mcpToolPayload(json);
        }
        budget = Math.floor(budget / 2);
      }
    } else if (Array.isArray(base.meetings) || Array.isArray(base.items)) {
      const arrKey = Array.isArray(base.meetings) ? "meetings" : "items";
      let arr = base[arrKey] as unknown[];
      while (arr.length > 1) {
        arr = arr.slice(0, Math.max(1, Math.floor(arr.length / 2)));
        json = JSON.stringify({ ...base, [arrKey]: arr });
        if (serializedEnvelopeBytes(json) <= MCP_ENVELOPE_BUDGET) {
          return mcpToolPayload(json);
        }
      }
    } else {
      json = JSON.stringify(base);
    }
  }
  if (serializedEnvelopeBytes(json) > MCP_ENVELOPE_BUDGET) {
    return mcpToolPayload(
      JSON.stringify({
        truncated: true,
        note: "Result exceeded maximum MCP payload size (64 KB). Narrow your query or use smaller pagination limits.",
      }),
    );
  }
  return mcpToolPayload(json);
}

function parseTimestampFilter(v: string | number | undefined): number | null {
  if (v === undefined) return null;
  if (typeof v === "number") return Number.isSafeInteger(v) ? v : null;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (/^\d{1,16}$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function ownedMeeting(userId: string, meetingId: string): MeetingRow | null {
  return db
    .query<MeetingRow, { id: string; u: string }>("SELECT * FROM meetings WHERE id = $id AND owner_id = $u")
    .get({ id: meetingId, u: userId });
}

function getFinishedSummary(meetingId: string, summaryId?: string): SummaryRow | null {
  if (summaryId) {
    return db
      .query<SummaryRow, { id: string; m: string }>(
        "SELECT * FROM summaries WHERE id = $id AND meeting_id = $m AND status = 'done' AND content IS NOT NULL",
      )
      .get({ id: summaryId, m: meetingId });
  }
  return db
    .query<SummaryRow, { m: string }>(
      "SELECT * FROM summaries WHERE meeting_id = $m AND status = 'done' AND content IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    )
    .get({ m: meetingId });
}

function makeSnippet(text: string, queryLower: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const idx = clean.toLowerCase().indexOf(queryLower);
  if (idx < 0) return clean.slice(0, 200) + (clean.length > 200 ? "…" : "");
  const start = Math.max(0, idx - 60);
  const end = Math.min(clean.length, idx + queryLower.length + 120);
  return (start > 0 ? "…" : "") + clean.slice(start, end) + (end < clean.length ? "…" : "");
}

const timestampInputSchema = z.union([
  z.number().refine(Number.isSafeInteger, "Timestamp must be a safe integer."),
  z.string().trim().min(1).max(64),
]);

const listMeetingsSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).default(0),
  status: z.enum(["ready", "processing", "queued", "failed"]).optional(),
  since: timestampInputSchema.optional(),
  until: timestampInputSchema.optional(),
});

const searchMeetingsSchema = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(30).default(10),
});

const getMeetingSchema = z.object({
  meetingId: z.string().trim().min(1).max(64),
});

const getTranscriptSchema = z.object({
  meetingId: z.string().trim().min(1).max(64),
  startSec: z.number().min(0).optional(),
  endSec: z.number().min(0).optional(),
  speaker: z.string().trim().max(80).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(300).default(100),
  maxChars: z.number().int().min(500).max(48_000).default(24_000),
});

const getSummarySchema = z.object({
  meetingId: z.string().trim().min(1).max(64),
  summaryId: z.string().trim().min(1).max(64).optional(),
});

const listActionItemsSchema = z.object({
  meetingId: z.string().trim().min(1).max(64).optional(),
  onlyMine: z.boolean().default(false),
  userName: z.string().trim().max(200).optional(),
  limitMeetings: z.number().int().min(1).max(20).default(10),
});

const exportTodoistSchema = z.object({
  meetingId: z.string().trim().min(1).max(64),
  summaryId: z.string().trim().min(1).max(64).optional(),
  onlyMine: z.boolean().default(true),
  userName: z.string().trim().max(200).optional(),
  projectId: z.string().trim().max(64).optional(),
  labels: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
  dueField: z.enum(["auto", "date", "deadline", "both"]).optional(),
  dryRun: z.boolean().default(false),
});

const upsertGlossarySchema = z.object({
  name: z.string().trim().min(1).max(80),
  terms: z.array(z.string().trim().min(1).max(60)).min(1).max(200),
  mode: z.enum(["merge", "replace"]).default("merge"),
});

const getSeriesStateSchema = z.object({
  seriesId: z.string().trim().min(1).max(64),
});

function formatZodError(err: z.ZodError): string {
  const issue = err.issues[0];
  const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return `Invalid arguments: ${path}${issue?.message ?? "validation failed"}`;
}

async function runTool(name: string, rawArgs: unknown, ctx: McpContext) {
  const argsObj = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const { user, token, origin, signal } = ctx;

  switch (name) {
    case "list_meetings": {
      const parsed = listMeetingsSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const { limit, offset, status, since, until } = parsed.data;
      const sinceMs = parseTimestampFilter(since);
      const untilMs = parseTimestampFilter(until);
      if (since !== undefined && sinceMs === null) return toolError("Invalid 'since' timestamp.");
      if (until !== undefined && untilMs === null) return toolError("Invalid 'until' timestamp.");

      const clauses = ["owner_id = $u"];
      const params: Record<string, string | number> = { u: user.id };
      if (status) {
        clauses.push("status = $status");
        params.status = status;
      }
      if (sinceMs !== null) {
        clauses.push("COALESCE(occurred_at, created_at) >= $since");
        params.since = sinceMs;
      }
      if (untilMs !== null) {
        clauses.push("COALESCE(occurred_at, created_at) <= $until");
        params.until = untilMs;
      }
      const where = clauses.join(" AND ");
      const total = db.query<{ n: number }, typeof params>(`SELECT COUNT(*) AS n FROM meetings WHERE ${where}`).get(params)?.n ?? 0;
      const rows = db
        .query<MeetingRow, typeof params & { limit: number; offset: number }>(
          `SELECT * FROM meetings WHERE ${where} ORDER BY COALESCE(occurred_at, created_at) DESC LIMIT $limit OFFSET $offset`,
        )
        .all({ ...params, limit, offset });

      const getLatestDone = db.query<{ content: string | null }, { m: string }>(
        "SELECT content FROM summaries WHERE meeting_id = $m AND status = 'done' ORDER BY created_at DESC LIMIT 1",
      );
      const getSpeakerCount = db.query<{ n: number }, { m: string }>(
        "SELECT COUNT(*) AS n FROM speakers WHERE meeting_id = $m",
      );

      return toolJson({
        total,
        offset,
        limit,
        hasMore: offset + rows.length < total,
        meetings: rows.map((m) => {
          const latest = getLatestDone.get({ m: m.id });
          return {
            id: m.id,
            title: m.title,
            status: m.status,
            occurredAt: m.occurred_at,
            createdAt: m.created_at,
            durationSec: m.duration_sec,
            language: m.language,
            speakerCount: getSpeakerCount.get({ m: m.id })?.n ?? 0,
            summaryExcerpt: latest?.content ? summaryExcerpt(latest.content) : null,
          };
        }),
      });
    }

    case "search_meetings": {
      const parsed = searchMeetingsSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const { query, limit } = parsed.data;
      const like = `%${query.replace(/[\\%_]/g, (ch) => "\\" + ch)}%`;
      const queryLower = query.toLowerCase();

      const rows = db
        .query<MeetingRow, { u: string; q: string; limit: number }>(
          `SELECT m.* FROM meetings m
           WHERE m.owner_id = $u
             AND (
               m.title LIKE $q ESCAPE '\\'
               OR EXISTS (
                 SELECT 1 FROM segments s WHERE s.meeting_id = m.id AND s.text LIKE $q ESCAPE '\\'
               )
               OR EXISTS (
                 SELECT 1 FROM summaries sm WHERE sm.meeting_id = m.id AND sm.status = 'done' AND sm.content LIKE $q ESCAPE '\\'
               )
             )
           ORDER BY COALESCE(m.occurred_at, m.created_at) DESC
           LIMIT $limit`,
        )
        .all({ u: user.id, q: like, limit });

      const findSegs = db.query<{ text: string; start_sec: number; speaker: string | null }, { m: string; q: string }>(
        "SELECT text, start_sec, speaker FROM segments WHERE meeting_id = $m AND text LIKE $q ESCAPE '\\' ORDER BY idx LIMIT 3",
      );
      const findSum = db.query<{ content: string; id: string }, { m: string; q: string }>(
        "SELECT id, content FROM summaries WHERE meeting_id = $m AND status = 'done' AND content LIKE $q ESCAPE '\\' ORDER BY created_at DESC LIMIT 1",
      );

      return toolJson({
        query,
        meetings: rows.map((m) => {
          const matches: { source: "title" | "transcript" | "summary"; snippet: string; timestampSec?: number }[] = [];
          if (m.title.toLowerCase().includes(queryLower)) {
            matches.push({ source: "title", snippet: m.title });
          }
          for (const seg of findSegs.all({ m: m.id, q: like })) {
            if (matches.length >= 3) break;
            matches.push({
              source: "transcript",
              snippet: makeSnippet(seg.text, queryLower),
              timestampSec: seg.start_sec,
            });
          }
          if (matches.length < 3) {
            const sum = findSum.get({ m: m.id, q: like });
            if (sum?.content) {
              matches.push({ source: "summary", snippet: makeSnippet(sum.content, queryLower) });
            }
          }
          return {
            id: m.id,
            title: m.title,
            status: m.status,
            occurredAt: m.occurred_at,
            createdAt: m.created_at,
            durationSec: m.duration_sec,
            matches,
          };
        }),
      });
    }

    case "get_meeting": {
      const parsed = getMeetingSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const m = ownedMeeting(user.id, parsed.data.meetingId);
      if (!m) return toolError("Meeting not found.");
      const opts = meetingOptions(m);
      const myNames = effectiveMeetingNames(user.meeting_name, opts.mySpeakerName);
      const speakers = db
        .query<SpeakerRow, { m: string }>("SELECT * FROM speakers WHERE meeting_id = $m ORDER BY key")
        .all({ m: m.id });
      const summaries = db
        .query<SummaryRow, { m: string }>("SELECT * FROM summaries WHERE meeting_id = $m ORDER BY created_at DESC")
        .all({ m: m.id });
      const segmentCount =
        db.query<{ n: number }, { m: string }>("SELECT COUNT(*) AS n FROM segments WHERE meeting_id = $m").get({ m: m.id })?.n ?? 0;
      const slideCount =
        db.query<{ n: number }, { m: string }>("SELECT COUNT(*) AS n FROM slides WHERE meeting_id = $m").get({ m: m.id })?.n ?? 0;

      return toolJson({
        id: m.id,
        title: m.title,
        status: m.status,
        occurredAt: m.occurred_at,
        createdAt: m.created_at,
        transcribedAt: m.transcribed_at,
        durationSec: m.duration_sec,
        language: m.language,
        mySpeakerName: opts.mySpeakerName ?? null,
        effectiveUserNames: myNames,
        segmentCount,
        slideCount,
        speakers: speakers.map((s) => ({
          key: s.key,
          name: s.name,
          isMe: ownerMatchesNames(s.name, myNames),
        })),
        summaries: summaries.map((s) => ({
          id: s.id,
          status: s.status,
          templateName: s.template_name,
          outputLanguage: s.output_language,
          createdAt: s.created_at,
          finishedAt: s.finished_at,
        })),
      });
    }

    case "get_transcript": {
      const parsed = getTranscriptSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const { meetingId, startSec, endSec, speaker, offset, limit, maxChars } = parsed.data;
      const m = ownedMeeting(user.id, meetingId);
      if (!m) return toolError("Meeting not found.");
      if (m.status !== "ready") return toolError(`Transcript is not ready (meeting status: ${m.status}).`);

      const speakers = db
        .query<SpeakerRow, { m: string }>("SELECT * FROM speakers WHERE meeting_id = $m ORDER BY key")
        .all({ m: m.id });
      const nameMap = new Map(speakers.map((s) => [s.key, s.name]));

      let speakerKeys: Set<string> | null = null;
      if (speaker) {
        const needle = speaker.toLowerCase();
        speakerKeys = new Set(
          speakers.filter((s) => s.key.toLowerCase() === needle || s.name.toLowerCase().includes(needle)).map((s) => s.key),
        );
      }

      const allSegments = db
        .query<SegmentRow, { m: string }>("SELECT * FROM segments WHERE meeting_id = $m ORDER BY idx")
        .all({ m: m.id });

      const filtered = allSegments.filter((seg) => {
        if (startSec !== undefined && seg.end_sec < startSec) return false;
        if (endSec !== undefined && seg.start_sec > endSec) return false;
        if (speakerKeys !== null && (!seg.speaker || !speakerKeys.has(seg.speaker))) return false;
        return true;
      });

      const slice = filtered.slice(offset, offset + limit);
      const lines: string[] = [];
      let totalChars = 0;
      let returnedSegments = 0;
      let charTruncated = false;

      for (const seg of slice) {
        const spName = seg.speaker ? (nameMap.get(seg.speaker) ?? seg.speaker) : null;
        const line = `[${formatClock(seg.start_sec)}] ${spName ? `${spName}: ` : ""}${seg.text.trim()}`;
        const added = (lines.length > 0 ? 1 : 0) + line.length;
        if (totalChars + added > maxChars) {
          if (lines.length === 0) {
            lines.push(line.slice(0, maxChars));
            returnedSegments = 1;
          }
          charTruncated = true;
          break;
        }
        lines.push(line);
        totalChars += added;
        returnedSegments++;
      }

      const nextOffset = offset + returnedSegments < filtered.length ? offset + returnedSegments : null;
      return toolJson({
        meetingId: m.id,
        title: m.title,
        totalSegments: filtered.length,
        offset,
        returnedSegments,
        nextOffset,
        truncated: charTruncated || nextOffset !== null,
        speakers: speakers.map((s) => ({ key: s.key, name: s.name })),
        transcript: lines.join("\n"),
      });
    }

    case "get_summary": {
      const parsed = getSummarySchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const m = ownedMeeting(user.id, parsed.data.meetingId);
      if (!m) return toolError("Meeting not found.");
      const summary = getFinishedSummary(m.id, parsed.data.summaryId);
      if (!summary || !summary.content) return toolError("No finished summary found for this meeting.");

      const opts = meetingOptions(m);
      const userNames = effectiveMeetingNames(user.meeting_name, opts.mySpeakerName);
      const actionItems = extractActionItems(summary.content, userNames);
      const imported = listImportedItems(user.id, summary.id);
      const truncated = Buffer.byteLength(summary.content, "utf8") > MAX_SUMMARY_CONTENT_BYTES;
      const content = truncated
        ? truncateUtf8(summary.content, MAX_SUMMARY_CONTENT_BYTES) + "\n\n…(truncated)"
        : summary.content;

      return toolJson({
        meetingId: m.id,
        meetingTitle: m.title,
        summaryId: summary.id,
        templateName: summary.template_name,
        outputLanguage: summary.output_language,
        finishedAt: summary.finished_at,
        truncated,
        content,
        effectiveUserNames: userNames,
        actionItems: actionItems.map((it) => ({
          ...it,
          importedToTodoist: imported.get(it.hash) ?? null,
        })),
      });
    }

    case "list_action_items": {
      const parsed = listActionItemsSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const { meetingId, onlyMine, userName, limitMeetings } = parsed.data;

      const targets: MeetingRow[] = meetingId
        ? (() => {
            const m = ownedMeeting(user.id, meetingId);
            return m ? [m] : [];
          })()
        : db
            .query<MeetingRow, { u: string; lim: number }>(
              `SELECT * FROM meetings m
               WHERE m.owner_id = $u AND m.status = 'ready'
                 AND EXISTS (SELECT 1 FROM summaries s WHERE s.meeting_id = m.id AND s.status = 'done' AND s.content IS NOT NULL)
               ORDER BY COALESCE(m.occurred_at, m.created_at) DESC
               LIMIT $lim`,
            )
            .all({ u: user.id, lim: limitMeetings });

      if (meetingId && targets.length === 0) return toolError("Meeting not found.");

      const results = [];
      for (const m of targets) {
        const sum = getFinishedSummary(m.id);
        if (!sum?.content) continue;
        const opts = meetingOptions(m);
        const names = userName
          ? effectiveMeetingNames(user.meeting_name, userName)
          : effectiveMeetingNames(user.meeting_name, opts.mySpeakerName);
        const imported = listImportedItems(user.id, sum.id);
        const extracted = extractActionItems(sum.content, names);
        const filtered = onlyMine ? extracted.filter((it) => it.matchesUser) : extracted;
        results.push({
          meetingId: m.id,
          meetingTitle: m.title,
          occurredAt: m.occurred_at ?? m.created_at,
          summaryId: sum.id,
          effectiveUserNames: names,
          items: filtered.map((it) => ({
            ...it,
            importedToTodoist: imported.get(it.hash) ?? null,
          })),
        });
      }

      return toolJson({
        onlyMine,
        meetings: results,
      });
    }

    case "export_action_items_to_todoist": {
      if (token.scope !== "read_write") {
        return toolError("This token has read-only scope. Create a read_write MCP token in Settings to export tasks to Todoist.");
      }
      const parsed = exportTodoistSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const { meetingId, summaryId, onlyMine, userName, projectId, labels, dueField, dryRun } = parsed.data;

      const m = ownedMeeting(user.id, meetingId);
      if (!m) return toolError("Meeting not found.");
      const sum = getFinishedSummary(m.id, summaryId);
      if (!sum?.content) return toolError("No finished summary found for this meeting.");

      const opts = meetingOptions(m);
      const names = userName
        ? effectiveMeetingNames(user.meeting_name, userName)
        : effectiveMeetingNames(user.meeting_name, opts.mySpeakerName);
      if (onlyMine && names.length === 0) {
        return toolError("No meeting name configured. Set your meeting name in Settings, pass userName, or set onlyMine=false.");
      }

      const extracted = extractActionItems(sum.content, names);
      const candidateItems = onlyMine ? extracted.filter((it) => it.matchesUser) : extracted;
      const importedMap = listImportedItems(user.id, sum.id);
      const pending = candidateItems.filter((it) => !importedMap.has(it.hash));
      const skippedAlreadyImported = candidateItems.length - pending.length;
      const cappedFrom = pending.length > 25 ? pending.length : null;
      const batch = pending.slice(0, 25);

      if (dryRun) {
        return toolJson({
          dryRun: true,
          meetingId: m.id,
          summaryId: sum.id,
          effectiveUserNames: names,
          skippedAlreadyImported,
          ...(cappedFrom ? { cappedFrom, note: "Capped at 25 tasks per MCP call." } : {}),
          itemsToImport: batch,
        });
      }

      if (batch.length === 0) {
        return toolJson({
          dryRun: false,
          meetingId: m.id,
          summaryId: sum.id,
          effectiveUserNames: names,
          skippedAlreadyImported,
          created: [],
          failed: [],
        });
      }

      const retry = mcpTodoistWriteLimiter.check(user.id);
      if (retry > 0) {
        return toolError(`Todoist export rate limit reached for MCP. Try again in ${retry}s.`);
      }
      mcpTodoistWriteLimiter.hit(user.id);

      try {
        const result = await importActionItemsToTodoist(user, m, sum.id, batch, {
          projectId,
          labels,
          origin,
          dueField,
          signal,
          batchTimeoutMs: 30_000,
        });
        return toolJson({
          dryRun: false,
          meetingId: m.id,
          summaryId: sum.id,
          effectiveUserNames: names,
          skippedAlreadyImported,
          ...(cappedFrom ? { cappedFrom, note: "Capped at 25 tasks per MCP call." } : {}),
          ...result,
        });
      } catch (e) {
        if (e instanceof TodoistError) return toolError(e.message);
        throw e;
      }
    }

    case "list_glossaries": {
      const rows = db
        .query<GlossaryRow, { u: string }>("SELECT * FROM glossaries WHERE owner_id = $u ORDER BY name COLLATE NOCASE, created_at")
        .all({ u: user.id });
      return toolJson({
        glossaries: rows.map((g) => ({
          id: g.id,
          name: g.name,
          terms: g.terms.split("\n").filter(Boolean),
          updatedAt: g.updated_at,
        })),
      });
    }

    case "upsert_glossary": {
      if (token.scope !== "read_write") {
        return toolError("This token has read-only scope. Create a read_write MCP token in Settings to update glossaries.");
      }
      const parsed = upsertGlossarySchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const { name, terms, mode } = parsed.data;
      const existing = db
        .query<GlossaryRow, { u: string; n: string }>("SELECT * FROM glossaries WHERE owner_id = $u AND name = $n COLLATE NOCASE")
        .get({ u: user.id, n: name });
      const rawJoined = mode === "merge" && existing ? `${existing.terms}\n${terms.join("\n")}` : terms.join("\n");
      const normalized = normalizeTerms(rawJoined);
      if (!normalized) return toolError("Add at least one valid term.");
      if (normalized.split("\n").join(", ").length > 2000) {
        return toolError("Glossary exceeds the 2,000-character limit.");
      }
      const t = now();
      if (existing) {
        db.query("UPDATE glossaries SET name = $name, terms = $terms, updated_at = $t WHERE id = $id").run({
          id: existing.id,
          name,
          terms: normalized,
          t,
        });
        return toolJson({
          action: "updated",
          glossary: { id: existing.id, name, terms: normalized.split("\n").filter(Boolean), updatedAt: t },
        });
      }
      const count = db.query<{ n: number }, { u: string }>("SELECT COUNT(*) AS n FROM glossaries WHERE owner_id = $u").get({ u: user.id })?.n ?? 0;
      if (count >= 100) return toolError("You can keep at most 100 glossaries.");
      const id = newId(10);
      db.query("INSERT INTO glossaries (id, owner_id, name, terms, created_at, updated_at) VALUES ($id, $u, $name, $terms, $t, $t)").run({
        id,
        u: user.id,
        name,
        terms: normalized,
        t,
      });
      return toolJson({
        action: "created",
        glossary: { id, name, terms: normalized.split("\n").filter(Boolean), updatedAt: t },
      });
    }

    case "list_series": {
      return toolJson({ series: listSeries(user.id) });
    }

    case "get_series_state": {
      const parsed = getSeriesStateSchema.safeParse(argsObj);
      if (!parsed.success) return toolError(formatZodError(parsed.error));
      const s = getOwnedSeries(parsed.data.seriesId, user.id);
      if (!s) return toolError("Series not found.");
      const detail = seriesDetail(s);
      return toolJson({
        id: detail.id,
        name: detail.name,
        description: detail.description,
        meetingCount: detail.meetingCount,
        openCommitments: detail.openCommitments,
        slippedCommitments: detail.slippedCommitments,
        activeDecisions: detail.activeDecisions,
        recentMeetings: detail.meetings.slice(0, 10).map((m) => ({
          id: m.id,
          title: m.title,
          occurredAt: m.occurredAt,
          durationSec: m.durationSec,
          summaryExcerpt: m.summaryExcerpt,
        })),
        commitments: detail.commitments.slice(0, 40),
        decisions: detail.decisions.slice(0, 30),
        latestBriefing: detail.latestBriefing,
      });
    }

    default:
      return toolError(`Unknown tool "${name}".`);
  }
}

/**
 * Handle a single JSON-RPC 2.0 MCP request (non-notification).
 * Notifications (`id === undefined`) are acknowledged with 202 Accepted by the HTTP layer.
 */
export async function handleMcpRequest(rpc: JsonRpcRequest, ctx: McpContext): Promise<JsonRpcResponse> {
  const id = rpc.id ?? null;
  const params = rpc.params ?? {};

  switch (rpc.method) {
    case "initialize": {
      const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "MeetingMinutes",
            version: "1.0.0",
          },
          instructions:
            "Query the authenticated user's meeting transcripts, summaries, and action items. Respect pagination parameters and avoid unnecessary repeated calls.",
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list": {
      const visible = TOOL_DEFINITIONS.filter((t) => !t.writeScope || ctx.token.scope === "read_write").map(
        ({ writeScope: _ws, ...tool }) => tool,
      );
      return { jsonrpc: "2.0", id, result: { tools: visible } };
    }

    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing tool name in params.name." },
        };
      }
      if (!TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      const result = await runTool(toolName, params.arguments, ctx);
      return { jsonrpc: "2.0", id, result };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      };
  }
}
