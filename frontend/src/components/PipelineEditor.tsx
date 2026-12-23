import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clapperboard, FolderKanban, ListTodo, Mail, Play, Webhook, Workflow, XCircle } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";
import type { MeetingDetail, PipelineConfig, PipelineConfigInput, PipelineRun, WebhookKind } from "../api/types";
import { useI18n } from "../i18n";
import { relative } from "../lib/format";
import { Modal } from "./Modal";
import { useToast } from "./Toast";

export function toPipelineInput(p: PipelineConfig | null | undefined): PipelineConfigInput {
  if (!p) return {};
  return {
    ...(p.autoTodoist ? { autoTodoist: { ...p.autoTodoist } } : {}),
    ...(p.autoHighlights ? { autoHighlights: { ...p.autoHighlights } } : {}),
    ...(p.autoSeriesSync ? { autoSeriesSync: { ...p.autoSeriesSync } } : {}),
    ...(p.notifyEmail ? { notifyEmail: { ...p.notifyEmail, recipients: [...p.notifyEmail.recipients] } } : {}),
    ...(p.webhook
      ? {
          webhook: {
            enabled: p.webhook.enabled,
            kind: p.webhook.kind,
            url: p.webhook.url,
            lineTargetId: p.webhook.lineTargetId ?? null,
          },
        }
      : {}),
  };
}

export function PipelineEditor({
  value,
  hasStoredSecret,
  onChange,
}: {
  value: PipelineConfigInput;
  hasStoredSecret?: boolean;
  onChange: (next: PipelineConfigInput) => void;
}) {
  const { t } = useI18n();
  const [emailsText, setEmailsText] = useState((value.notifyEmail?.recipients ?? []).join(", "));

  const todoistOn = !!value.autoTodoist?.enabled;
  const seriesOn = !!value.autoSeriesSync?.enabled;
  const hlOn = !!value.autoHighlights?.enabled;
  const emailOn = !!value.notifyEmail?.enabled;
  const webhookOn = !!value.webhook?.enabled;
  const webhookKind: WebhookKind = value.webhook?.kind ?? "slack";

  const updateRecipients = (raw: string) => {
    setEmailsText(raw);
    const recipients = raw
      .split(/[,;\s\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 5);
    onChange({ ...value, notifyEmail: { enabled: emailOn, recipients } });
  };

  return (
    <div className="pipeline-editor">
      {/* 1. Auto Todoist */}
      <div className="pipe-row">
        <label className="switch">
          <input
            type="checkbox"
            checked={todoistOn}
            onChange={(e) =>
              onChange({
                ...value,
                autoTodoist: { ...(value.autoTodoist ?? { onlyMine: true }), enabled: e.target.checked },
              })
            }
          />
          <span className="switch-track" />
          <span className="switch-label">
            <ListTodo /> {t("pipeline.autoTodoist")}
          </span>
        </label>
        {todoistOn && (
          <div className="pipe-sub">
            <label className="switch">
              <input
                type="checkbox"
                checked={value.autoTodoist?.onlyMine !== false}
                onChange={(e) =>
                  onChange({
                    ...value,
                    autoTodoist: { ...value.autoTodoist!, enabled: true, onlyMine: e.target.checked },
                  })
                }
              />
              <span className="switch-track" />
              <span className="switch-label">{t("pipeline.todoistOnlyMine")}</span>
            </label>
          </div>
        )}
      </div>

      {/* 2. Auto Series Sync */}
      <div className="pipe-row">
        <label className="switch">
          <input
            type="checkbox"
            checked={seriesOn}
            onChange={(e) => onChange({ ...value, autoSeriesSync: { enabled: e.target.checked } })}
          />
          <span className="switch-track" />
          <span className="switch-label">
            <FolderKanban /> {t("pipeline.autoSeriesSync")}
          </span>
        </label>
      </div>

      {/* 3. Auto Highlight Reel */}
      <div className="pipe-row">
        <label className="switch">
          <input
            type="checkbox"
            checked={hlOn}
            onChange={(e) =>
              onChange({
                ...value,
                autoHighlights: { enabled: e.target.checked, targetSec: value.autoHighlights?.targetSec ?? 120 },
              })
            }
          />
          <span className="switch-track" />
          <span className="switch-label">
            <Clapperboard /> {t("pipeline.autoHighlights")}
          </span>
        </label>
        {hlOn && (
          <div className="pipe-sub segmented">
            {[60, 120, 180].map((sec) => (
              <button
                key={sec}
                type="button"
                aria-pressed={(value.autoHighlights?.targetSec ?? 120) === sec}
                onClick={() => onChange({ ...value, autoHighlights: { enabled: true, targetSec: sec } })}
              >
                {t("highlights.seconds", { n: sec })}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 4. Email Recap */}
      <div className="pipe-row">
        <label className="switch">
          <input
            type="checkbox"
            checked={emailOn}
            onChange={(e) =>
              onChange({
                ...value,
                notifyEmail: { enabled: e.target.checked, recipients: value.notifyEmail?.recipients ?? [] },
              })
            }
          />
          <span className="switch-track" />
          <span className="switch-label">
            <Mail /> {t("pipeline.notifyEmail")}
          </span>
        </label>
        {emailOn && (
          <div className="pipe-sub">
            <input
              className="input"
              placeholder={t("pipeline.emailPlaceholder")}
              value={emailsText}
              onChange={(e) => updateRecipients(e.target.value)}
            />
          </div>
        )}
      </div>

      {/* 5. Webhook (Slack / Discord / LINE / Generic) */}
      <div className="pipe-row">
        <label className="switch">
          <input
            type="checkbox"
            checked={webhookOn}
            onChange={(e) =>
              onChange({
                ...value,
                webhook: {
                  enabled: e.target.checked,
                  kind: value.webhook?.kind ?? "slack",
                  url: value.webhook?.url ?? "",
                  secret: value.webhook?.secret,
                  lineTargetId: value.webhook?.lineTargetId ?? null,
                },
              })
            }
          />
          <span className="switch-track" />
          <span className="switch-label">
            <Webhook /> {t("pipeline.webhook")}
          </span>
        </label>
        {webhookOn && (
          <div className="pipe-sub pipe-webhook-fields">
            <div className="segmented">
              {(["slack", "discord", "line", "generic"] as WebhookKind[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={webhookKind === k}
                  onClick={() =>
                    onChange({
                      ...value,
                      webhook: {
                        ...value.webhook!,
                        enabled: true,
                        kind: k,
                        url: k === webhookKind ? (value.webhook?.url ?? "") : "",
                        secret: k === webhookKind ? value.webhook?.secret : "",
                        lineTargetId: k === "line" ? (value.webhook?.lineTargetId ?? null) : null,
                      },
                    })
                  }
                >
                  {k === "slack" ? "Slack" : k === "discord" ? "Discord" : k === "line" ? "LINE" : t("pipeline.webhookGeneric")}
                </button>
              ))}
            </div>
            {webhookKind !== "line" && (
              <input
                className="input"
                type="url"
                placeholder="https://hooks.slack.com/services/..."
                value={value.webhook?.url ?? ""}
                onChange={(e) => onChange({ ...value, webhook: { ...value.webhook!, enabled: true, url: e.target.value } })}
              />
            )}
            {webhookKind === "line" && (
              <input
                className="input"
                placeholder={t("pipeline.lineTargetPlaceholder")}
                value={value.webhook?.lineTargetId ?? ""}
                onChange={(e) => onChange({ ...value, webhook: { ...value.webhook!, enabled: true, lineTargetId: e.target.value } })}
              />
            )}
            {(webhookKind === "generic" || webhookKind === "line") && (
              <input
                className="input"
                type="password"
                autoComplete="off"
                placeholder={
                  hasStoredSecret
                    ? t("pipeline.secretSavedPlaceholder")
                    : webhookKind === "line"
                      ? t("pipeline.lineTokenPlaceholder")
                      : t("pipeline.hmacSecretPlaceholder")
                }
                value={value.webhook?.secret ?? ""}
                onChange={(e) => onChange({ ...value, webhook: { ...value.webhook!, enabled: true, secret: e.target.value } })}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function MeetingPipelineModal({ meeting, onClose }: { meeting: MeetingDetail; onClose: () => void }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const [draft, setDraft] = useState<PipelineConfigInput>(() => toPipelineInput(meeting.pipeline));
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const runs: PipelineRun[] = meeting.pipelineRuns ?? [];

  const save = async () => {
    setSaving(true);
    try {
      await api.updateMeeting(meeting.id, { pipeline: draft });
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      toast.show(t("common.saved"));
    } catch (e) {
      toast.error(e);
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    setRunning(true);
    try {
      await api.updateMeeting(meeting.id, { pipeline: draft });
      await api.runMeetingPipeline(meeting.id);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      toast.show(t("pipeline.runFinished"));
    } catch (e) {
      toast.error(e);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      wide
      title={t("pipeline.modalTitle")}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t("common.close")}
          </button>
          <button type="button" className="btn" onClick={save} disabled={saving || running}>
            {saving && <span className="spinner" />} {t("common.save")}
          </button>
          <button type="button" className="btn btn-primary" onClick={runNow} disabled={saving || running || meeting.status !== "ready"}>
            {running ? <span className="spinner" /> : <Play />} {t("pipeline.runNow")}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginBottom: 14 }}>
        <Workflow style={{ width: 15, height: 15, verticalAlign: "-2px", marginRight: 6 }} />
        {t("pipeline.modalLede")}
      </p>
      <PipelineEditor value={draft} hasStoredSecret={meeting.pipeline?.webhook?.hasSecret} onChange={setDraft} />

      {runs.length > 0 && (
        <div className="pipe-runs">
          <div className="smallcaps" style={{ marginBottom: 8 }}>{t("pipeline.history")}</div>
          <ul className="pipe-run-list">
            {runs.slice(0, 5).map((r) => (
              <li key={r.id} className="pipe-run-item">
                <div className="pipe-run-head">
                  <span className={`pill ${r.status === "done" ? "ok" : r.status === "failed" ? "danger" : "warn"}`}>
                    {r.status}
                  </span>
                  <span className="faint">{relative(r.createdAt, t, locale)}</span>
                </div>
                <ul className="pipe-step-list">
                  {r.steps.map((st, idx) => (
                    <li key={idx}>
                      {st.status === "done" ? (
                        <CheckCircle2 style={{ width: 13, height: 13 }} />
                      ) : st.status === "failed" ? (
                        <XCircle style={{ width: 13, height: 13 }} />
                      ) : null}
                      <strong>{st.step}</strong>: <span className="muted">{st.detail || st.status}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
