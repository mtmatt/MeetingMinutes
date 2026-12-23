import { createHmac } from "node:crypto";
import { z } from "zod";
import { RateLimiter } from "../auth/ratelimit";
import { config } from "../config";
import { db, now } from "../db";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import { safeFetch } from "../lib/safeFetch";
import { newId, parseJson } from "../lib/util";
import type { MeetingRow, PipelineConfig, PipelineRunRow, PipelineStepResult, SummaryRow, UserRow } from "../types";
import { effectiveMeetingNames, extractActionItems } from "./actionItems";
import { CreditsError, tokensHold } from "./credits";
import { publish } from "./events";
import { enqueueHighlightReel, highlightEstimatedTokens } from "./highlights";
import { mailConfigured, sendMail } from "./mail";
import { meetingOptions, summaryExcerpt } from "./meetings";
import { syncMeetingToSeries } from "./series";
import { importActionItemsToTodoist, listImportedItems } from "./todoist";

const WEBHOOK_TIMEOUT_MS = 12_000;
const dailyEmailLimiter = new RateLimiter(20, 24 * 60 * 60_000);

export function recoverPipelineRuns() {
  db.query("UPDATE pipeline_runs SET status = 'failed', finished_at = $t WHERE status = 'running'").run({ t: now() });
}

let allowLocalWebhookForTest = false;
export function setAllowLocalWebhookForTest(v: boolean) {
  if (!config.isTest) throw new Error("Only allowed in tests.");
  allowLocalWebhookForTest = v;
}

export const pipelineInputSchema = z
  .object({
    autoTodoist: z
      .object({
        enabled: z.boolean(),
        onlyMine: z.boolean().default(true),
        projectId: z.string().max(64).nullable().optional(),
        labels: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
        dueField: z.enum(["auto", "date", "deadline", "both"]).optional(),
      })
      .optional(),
    autoHighlights: z
      .object({
        enabled: z.boolean(),
        targetSec: z.number().int().min(30).max(300).default(120),
      })
      .optional(),
    autoSeriesSync: z
      .object({
        enabled: z.boolean(),
      })
      .optional(),
    notifyEmail: z
      .object({
        enabled: z.boolean(),
        recipients: z.array(z.string().trim().email().max(200)).max(5).default([]),
      })
      .optional(),
    webhook: z
      .object({
        enabled: z.boolean(),
        kind: z.enum(["generic", "slack", "discord", "line"]).default("generic"),
        url: z
          .string()
          .trim()
          .max(500)
          .refine((u) => {
            if (!u) return true;
            try {
              const parsed = new URL(u);
              if (parsed.username || parsed.password) return false;
              return parsed.protocol === "https:" || (parsed.protocol === "http:" && (config.isTest || allowLocalWebhookForTest));
            } catch {
              return false;
            }
          }, "Webhook URL must be a valid https:// URL."),
        secret: z.string().max(500).optional(),
        lineTargetId: z.string().trim().max(120).nullable().optional(),
      })
      .optional(),
  })
  .nullable();

export type PipelineInput = z.infer<typeof pipelineInputSchema>;

function secretAad(userId: string): string {
  return `mm:pipeline_webhook:${userId}`;
}

/** Persist a validated pipeline config, encrypting any webhook secret/token with user-bound AAD. */
export function preparePipelineForStore(
  userId: string,
  input: PipelineInput | undefined,
  previous: PipelineConfig | null = null,
): PipelineConfig | null {
  if (!input) return null;
  const out: PipelineConfig = {};
  if (input.autoTodoist) out.autoTodoist = input.autoTodoist;
  if (input.autoHighlights) out.autoHighlights = input.autoHighlights;
  if (input.autoSeriesSync) out.autoSeriesSync = input.autoSeriesSync;
  if (input.notifyEmail) out.notifyEmail = input.notifyEmail;
  if (input.webhook) {
    const kind = input.webhook.kind;
    const cleanUrl = kind === "line" ? "" : input.webhook.url.trim();
    const cleanTarget = kind === "line" ? (input.webhook.lineTargetId ?? null) : null;
    // H4: never keep secrets on slack/discord, and only inherit an existing encrypted secret
    // when both webhook kind and destination (url or LINE targetId) are unchanged.
    let secretEnc: string | null = null;
    if (kind === "generic" || kind === "line") {
      if (input.webhook.secret !== undefined) {
        const trimmed = input.webhook.secret.trim();
        secretEnc = trimmed ? encryptSecret(trimmed, secretAad(userId)) : null;
      } else if (
        previous?.webhook?.secretEnc &&
        previous.webhook.kind === kind &&
        (kind === "line" ? (previous.webhook.lineTargetId ?? null) === cleanTarget : previous.webhook.url === cleanUrl)
      ) {
        secretEnc = previous.webhook.secretEnc;
      }
    }
    out.webhook = {
      enabled: input.webhook.enabled,
      kind,
      // H3: never keep an arbitrary URL on LINE webhooks (always targets LINE's official push endpoint).
      url: cleanUrl,
      secretEnc,
      lineTargetId: cleanTarget,
    };
  }
  return Object.keys(out).length ? out : null;
}

/** Public view of a pipeline config (masks stored webhook secrets to `hasSecret: boolean`). */
export function publicPipeline(raw: PipelineConfig | null | undefined) {
  if (!raw) return null;
  return {
    ...(raw.autoTodoist ? { autoTodoist: raw.autoTodoist } : {}),
    ...(raw.autoHighlights ? { autoHighlights: raw.autoHighlights } : {}),
    ...(raw.autoSeriesSync ? { autoSeriesSync: raw.autoSeriesSync } : {}),
    ...(raw.notifyEmail ? { notifyEmail: raw.notifyEmail } : {}),
    ...(raw.webhook
      ? {
          webhook: {
            enabled: raw.webhook.enabled,
            kind: raw.webhook.kind,
            url: raw.webhook.url,
            hasSecret: !!raw.webhook.secretEnc,
            lineTargetId: raw.webhook.lineTargetId ?? null,
          },
        }
      : {}),
  };
}

export function listPipelineRuns(meetingId: string) {
  return db
    .query<PipelineRunRow, { m: string }>("SELECT * FROM pipeline_runs WHERE meeting_id = $m ORDER BY created_at DESC LIMIT 10")
    .all({ m: meetingId })
    .map((r) => ({
      id: r.id,
      meetingId: r.meeting_id,
      trigger: r.trigger,
      status: r.status,
      steps: parseJson<PipelineStepResult[]>(r.steps_json, []),
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    }));
}

async function sendWebhook(
  userId: string,
  cfg: NonNullable<PipelineConfig["webhook"]>,
  meeting: MeetingRow,
  summary: SummaryRow | null,
): Promise<string> {
  // H3: LINE channel access token must ONLY ever be sent to LINE's official Messaging API endpoint.
  const url = cfg.kind === "line" ? "https://api.line.me/v2/bot/message/push" : cfg.url;
  if (!url) throw new Error("Webhook URL is empty.");

  const secret = cfg.secretEnc ? decryptSecret(cfg.secretEnc, secretAad(userId)) : null;
  const excerpt = summary?.content ? (summaryExcerpt(summary.content, 400) ?? summary.content.slice(0, 400)) : "";
  const link = config.publicUrl ? `${config.publicUrl.replace(/\/+$/, "")}/m/${meeting.id}` : null;

  let bodyObj: unknown;
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "MeetingMinutes/1.0" };

  if (cfg.kind === "slack") {
    bodyObj = {
      text: `*${meeting.title}*${excerpt ? `\n${excerpt}` : ""}${link ? `\n<${link}|Open in Minutes>` : ""}`,
    };
  } else if (cfg.kind === "discord") {
    bodyObj = {
      embeds: [
        {
          title: meeting.title.slice(0, 250),
          description: (excerpt || "Meeting transcript ready.").slice(0, 2000),
          ...(link ? { url: link } : {}),
          timestamp: new Date(meeting.occurred_at ?? meeting.created_at).toISOString(),
        },
      ],
    };
  } else if (cfg.kind === "line") {
    if (!secret) throw new Error("LINE channel access token is required.");
    if (!cfg.lineTargetId) throw new Error("LINE target user/group ID is required.");
    headers.Authorization = `Bearer ${secret}`;
    const text = `📝 ${meeting.title}\n\n${excerpt || "會議紀錄已完成"}${link ? `\n\n${link}` : ""}`.slice(0, 4900);
    bodyObj = {
      to: cfg.lineTargetId,
      messages: [{ type: "text", text }],
    };
  } else {
    bodyObj = {
      event: "meeting.completed",
      meeting: {
        id: meeting.id,
        title: meeting.title,
        occurredAt: meeting.occurred_at ?? meeting.created_at,
        durationSec: meeting.duration_sec,
        seriesId: meeting.series_id ?? null,
        link,
      },
      summary: summary?.content
        ? {
            id: summary.id,
            templateName: summary.template_name,
            excerpt,
            markdown: summary.content.slice(0, 64_000),
          }
        : null,
    };
  }

  const payload = JSON.stringify(bodyObj);
  if (cfg.kind === "generic" && secret) {
    const sig = createHmac("sha256", secret).update(payload).digest("hex");
    headers["X-Minutes-Signature"] = `sha256=${sig}`;
  }

  const res = await safeFetch(
    url,
    {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    },
    { allowLoopback: allowLocalWebhookForTest, allowPrivate: allowLocalWebhookForTest },
  );
  try {
    if (!res.ok) {
      throw new Error(`Webhook returned HTTP ${res.status}.`);
    }
    return `HTTP ${res.status} (${cfg.kind})`;
  } finally {
    await res.body?.cancel().catch(() => undefined);
  }
}

/**
 * Execute all enabled post-meeting automation steps for a meeting and record the run.
 * Failures in one step never abort subsequent steps.
 */
export async function runMeetingPipeline(
  meeting: MeetingRow,
  opts: { trigger: "auto" | "manual"; summaryId?: string; configOverride?: PipelineConfig | null } = { trigger: "auto" },
): Promise<PipelineRunRow | null> {
  const cfg = opts.configOverride !== undefined ? opts.configOverride : parseJson<PipelineConfig | null>(meeting.pipeline ?? null, null);
  if (!cfg) return null;

  const hasEnabled =
    cfg.autoSeriesSync?.enabled ||
    cfg.autoTodoist?.enabled ||
    cfg.autoHighlights?.enabled ||
    (cfg.notifyEmail?.enabled && (cfg.notifyEmail.recipients?.length ?? 0) > 0) ||
    cfg.webhook?.enabled;
  if (!hasEnabled) return null;

  const owner = db.query<UserRow, { id: string }>("SELECT * FROM users WHERE id = $id").get({ id: meeting.owner_id });
  if (!owner) return null;

  const runId = newId(12);
  const startMs = now();
  try {
    db.query(
      "INSERT INTO pipeline_runs (id, meeting_id, owner_id, trigger, status, steps_json, created_at) VALUES ($id, $m, $u, $trig, 'running', '[]', $t)",
    ).run({ id: runId, m: meeting.id, u: owner.id, trig: opts.trigger, t: startMs });
  } catch (e) {
    // L2: partial unique index `pipeline_runs_auto_once` prevents concurrent auto-pipeline double-firing.
    if (opts.trigger === "auto" && e instanceof Error && e.message.includes("UNIQUE")) {
      return null;
    }
    throw e;
  }

  const summary = opts.summaryId
    ? db
        .query<SummaryRow, { id: string; m: string }>(
          "SELECT * FROM summaries WHERE id = $id AND meeting_id = $m AND status = 'done' AND content IS NOT NULL",
        )
        .get({ id: opts.summaryId, m: meeting.id })
    : db
        .query<SummaryRow, { m: string }>(
          "SELECT * FROM summaries WHERE meeting_id = $m AND status = 'done' AND content IS NOT NULL ORDER BY created_at DESC LIMIT 1",
        )
        .get({ m: meeting.id });

  const steps: PipelineStepResult[] = [];

  // 1) Auto Todoist export
  if (cfg.autoTodoist?.enabled) {
    try {
      if (!owner.todoist_token_enc) {
        steps.push({ step: "todoist", status: "skipped", detail: "Todoist is not connected.", ranAt: now() });
      } else if (!summary?.content) {
        steps.push({ step: "todoist", status: "skipped", detail: "No finished summary yet.", ranAt: now() });
      } else {
        const mOpts = meetingOptions(meeting);
        const names = effectiveMeetingNames(owner.meeting_name, mOpts.mySpeakerName);
        const extracted = extractActionItems(summary.content, names).filter((x) => !x.completed);
        const onlyMine = cfg.autoTodoist.onlyMine !== false;
        if (onlyMine && names.length === 0) {
          steps.push({
            step: "todoist",
            status: "skipped",
            detail: "Set your meeting name in Settings to filter 'only mine' action items.",
            ranAt: now(),
          });
        } else {
          const candidates = onlyMine ? extracted.filter((x) => x.matchesUser) : extracted;
          const already = listImportedItems(owner.id, summary.id);
          const pending = candidates.filter((x) => !already.has(x.hash)).slice(0, 25);
          if (pending.length === 0) {
            steps.push({ step: "todoist", status: "skipped", detail: "No new matching action items.", ranAt: now() });
          } else {
            const res = await importActionItemsToTodoist(owner, meeting, summary.id, pending, {
              projectId: cfg.autoTodoist.projectId,
              labels: cfg.autoTodoist.labels,
              dueField: cfg.autoTodoist.dueField,
            });
            steps.push({
              step: "todoist",
              status: res.failed.length && !res.created.length ? "failed" : "done",
              detail: `Created ${res.created.length} task(s)${res.failed.length ? `, ${res.failed.length} failed` : ""}.`,
              ranAt: now(),
            });
          }
        }
      }
    } catch (e) {
      steps.push({ step: "todoist", status: "failed", detail: e instanceof Error ? e.message : String(e), ranAt: now() });
    }
  }

  // 2) Auto Series sync (runs after Todoist so todoist_task_id links cleanly!)
  if (cfg.autoSeriesSync?.enabled) {
    try {
      if (!meeting.series_id) {
        steps.push({ step: "series_sync", status: "skipped", detail: "Meeting is not in a series.", ranAt: now() });
      } else {
        const res = await syncMeetingToSeries(meeting, {
          summaryId: summary?.id,
          useLlm: false,
          autoCompleteTodoist: false,
        });
        steps.push({
          step: "series_sync",
          status: "done",
          detail: `+${res.addedCommitments} commitments, ${res.resolvedCommitments} resolved, +${res.addedDecisions} decisions`,
          ranAt: now(),
        });
      }
    } catch (e) {
      steps.push({ step: "series_sync", status: "failed", detail: e instanceof Error ? e.message : String(e), ranAt: now() });
    }
  }

  // 3) Auto Highlight Reel (M5: enforce active-reel & per-user concurrency caps on both auto and manual triggers)
  if (cfg.autoHighlights?.enabled) {
    try {
      const activeForMeeting = db
        .query<{ id: string }, { m: string }>(
          "SELECT id FROM highlight_reels WHERE meeting_id = $m AND status IN ('queued', 'running') LIMIT 1",
        )
        .get({ m: meeting.id });
      const doneForMeeting =
        opts.trigger === "auto"
          ? db
              .query<{ id: string }, { m: string }>(
                "SELECT id FROM highlight_reels WHERE meeting_id = $m AND status = 'done' LIMIT 1",
              )
              .get({ m: meeting.id })
          : null;
      const activeForUser =
        db
          .query<{ n: number }, { u: string }>(
            "SELECT COUNT(*) AS n FROM highlight_reels WHERE created_by = $u AND status IN ('queued', 'running')",
          )
          .get({ u: owner.id })?.n ?? 0;
      if (activeForMeeting || doneForMeeting) {
        steps.push({ step: "highlights", status: "skipped", detail: "Highlight reel already exists or is running.", ranAt: now() });
      } else if (activeForUser >= 2) {
        steps.push({ step: "highlights", status: "skipped", detail: "Highlight concurrency limit reached.", ranAt: now() });
      } else {
        const est = highlightEstimatedTokens(meeting.id);
        let hold: number | null = null;
        try {
          hold = tokensHold(owner, est.input, est.output);
        } catch (e) {
          if (e instanceof CreditsError) {
            steps.push({ step: "highlights", status: "skipped", detail: "Not enough plan allowance.", ranAt: now() });
            hold = -1;
          } else {
            throw e;
          }
        }
        if (hold !== -1) {
          enqueueHighlightReel(meeting, owner.id, cfg.autoHighlights.targetSec ?? 120, hold);
          steps.push({ step: "highlights", status: "done", detail: `Queued ${cfg.autoHighlights.targetSec ?? 120}s highlight reel.`, ranAt: now() });
        }
      }
    } catch (e) {
      steps.push({ step: "highlights", status: "failed", detail: e instanceof Error ? e.message : String(e), ranAt: now() });
    }
  }

  // 4) Email Recap (C2: prevent SMTP abuse — restrict non-admin accounts to their own verified email and cap daily volume)
  if (cfg.notifyEmail?.enabled && cfg.notifyEmail.recipients.length > 0) {
    try {
      if (!mailConfigured()) {
        steps.push({ step: "email", status: "skipped", detail: "SMTP is not configured on this server.", ranAt: now() });
      } else {
        const verifiedSelf = owner.email && owner.email_verified_at != null ? owner.email.toLowerCase() : null;
        const allowedRecipients =
          owner.role === "admin"
            ? cfg.notifyEmail.recipients.slice(0, 5)
            : cfg.notifyEmail.recipients.filter((r) => verifiedSelf && r.toLowerCase() === verifiedSelf).slice(0, 1);
        if (allowedRecipients.length === 0) {
          steps.push({
            step: "email",
            status: "skipped",
            detail: "Only your verified account email can receive automated recaps.",
            ranAt: now(),
          });
        } else if (dailyEmailLimiter.check(owner.id) > 0) {
          steps.push({ step: "email", status: "skipped", detail: "Daily email recap limit reached.", ranAt: now() });
        } else {
          const link = config.publicUrl ? `${config.publicUrl.replace(/\/+$/, "")}/m/${meeting.id}` : null;
          const bodyText = `${meeting.title}\n\n${summary?.content ?? "(Summary not available yet)"}${link ? `\n\nOpen in Minutes: ${link}` : ""}`;
          let sent = 0;
          for (const to of allowedRecipients) {
            if (dailyEmailLimiter.check(owner.id) > 0) break;
            dailyEmailLimiter.hit(owner.id);
            await sendMail({
              to,
              subject: `Minutes: ${meeting.title.replace(/[\r\n\u0000-\u001f]+/g, " ").trim() || "Meeting"}`,
              text: bodyText,
              links: link ? [link] : undefined,
            });
            sent++;
          }
          steps.push({ step: "email", status: "done", detail: `Sent to ${sent} recipient(s).`, ranAt: now() });
        }
      }
    } catch (e) {
      steps.push({ step: "email", status: "failed", detail: e instanceof Error ? e.message : String(e), ranAt: now() });
    }
  }

  // 5) Webhook (Slack / Discord / LINE / Generic)
  if (cfg.webhook?.enabled) {
    try {
      const detail = await sendWebhook(owner.id, cfg.webhook, meeting, summary);
      steps.push({ step: "webhook", status: "done", detail, ranAt: now() });
    } catch (e) {
      steps.push({ step: "webhook", status: "failed", detail: e instanceof Error ? e.message : String(e), ranAt: now() });
    }
  }

  const failed = steps.filter((s) => s.status === "failed").length;
  const done = steps.filter((s) => s.status === "done").length;
  const finalStatus: PipelineRunRow["status"] = failed === 0 ? "done" : done > 0 ? "partial" : "failed";

  db.query("UPDATE pipeline_runs SET status = $st, steps_json = $steps, finished_at = $t WHERE id = $id").run({
    id: runId,
    st: finalStatus,
    steps: JSON.stringify(steps),
    t: now(),
  });
  publish(owner.id, { type: "meeting.updated", meetingId: meeting.id });
  return db.query<PipelineRunRow, { id: string }>("SELECT * FROM pipeline_runs WHERE id = $id").get({ id: runId })!;
}
