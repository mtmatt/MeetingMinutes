import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileText,
  FolderKanban,
  GitBranch,
  Link2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Unlink,
} from "lucide-react";
import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link, useNavigate, useParams } from "react-router";
import { api } from "../api/client";
import type { CommitmentStatus, DecisionStatus, SeriesCommitment, SeriesDetail, SeriesSummary } from "../api/types";
import { Modal, useConfirm } from "../components/Modal";
import { MathRichText } from "../components/RichMarkdown";
import { useToast } from "../components/Toast";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";
import { clock, dateLong, relative } from "../lib/format";
import { PAGE_DATA_FRESH_MS } from "../lib/prefetch";

export function useSeriesList() {
  return useQuery({ queryKey: ["series"], queryFn: api.seriesList, staleTime: PAGE_DATA_FRESH_MS });
}

function CreateSeriesModal({ onClose, onCreated }: { onClose: () => void; onCreated: (s: SeriesSummary) => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const { series } = await api.createSeries({ name: name.trim(), description: description.trim() });
      onCreated(series);
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("series.new")}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn btn-primary" disabled={busy || !name.trim()} onClick={submit}>
            {busy && <span className="spinner" />} {t("common.create")}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="series-name">{t("series.name")}</label>
        <input
          id="series-name"
          className="input"
          value={name}
          maxLength={100}
          autoFocus
          placeholder={t("series.namePlaceholder")}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void submit()}
        />
      </div>
      <div className="field">
        <label htmlFor="series-desc">
          {t("series.description")} <span className="faint">· {t("common.optional")}</span>
        </label>
        <textarea
          id="series-desc"
          className="textarea"
          rows={3}
          maxLength={500}
          value={description}
          placeholder={t("series.descriptionPlaceholder")}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
    </Modal>
  );
}

export function SeriesListPage() {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data, isLoading } = useSeriesList();
  const [creating, setCreating] = useState(false);
  const items = data?.series ?? [];

  return (
    <div className="series-page">
      <div className="page-head">
        <div>
          <h1>{t("series.title")}</h1>
          <p className="lede">{t("series.lede")}</p>
        </div>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Plus /> {t("series.new")}
        </button>
      </div>
      <hr className="rule-double" />

      {isLoading ? (
        <div className="series-grid">
          {[0, 1, 2].map((i) => (
            <div key={i} className="card skeleton" style={{ height: 140 }} />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="empty">
          <FolderKanban style={{ width: 36, height: 36, opacity: 0.45, marginBottom: 10 }} />
          <h3>{t("series.emptyTitle")}</h3>
          <p className="muted">{t("series.emptyBody")}</p>
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Plus /> {t("series.new")}
          </button>
        </div>
      ) : (
        <div className="series-grid">
          {items.map((s) => (
            <Link key={s.id} to={`/series/${s.id}`} className="card series-card">
              <div className="series-card-head">
                <h3>{s.name}</h3>
                {s.slippedCommitments > 0 && (
                  <span className="pill danger">
                    <AlertTriangle /> {t("series.slippedBadge", { n: s.slippedCommitments })}
                  </span>
                )}
              </div>
              {s.description && <p className="series-card-desc muted">{s.description}</p>}
              <div className="series-card-stats">
                <span>{t("series.meetingCount", { n: s.meetingCount })}</span>
                <span>{t("series.openCount", { n: s.openCommitments })}</span>
                <span>{t("series.decisionCount", { n: s.activeDecisions })}</span>
              </div>
              {s.lastMeetingAt && (
                <div className="series-card-foot faint">
                  {t("series.lastMeeting", { when: relative(s.lastMeetingAt, t, locale) })}
                </div>
              )}
            </Link>
          ))}
        </div>
      )}

      {creating && (
        <CreateSeriesModal
          onClose={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            void qc.invalidateQueries({ queryKey: ["series"] });
            navigate(`/series/${s.id}`);
          }}
        />
      )}
    </div>
  );
}

function CommitmentRow({
  c,
  todoistConnected,
  onStatus,
  onDelete,
}: {
  c: SeriesCommitment;
  todoistConnected: boolean;
  onStatus: (status: CommitmentStatus, syncTodoist: boolean) => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const isDone = c.status === "done";
  return (
    <li className={`ledger-item is-${c.status}`}>
      <button
        type="button"
        className={`ledger-check ${isDone ? "checked" : ""}`}
        onClick={() => onStatus(isDone ? "open" : "done", !isDone && !!c.todoistTaskId && todoistConnected)}
        aria-label={isDone ? t("series.reopenCommitment") : t("series.completeCommitment")}
      >
        {isDone && <Check />}
      </button>
      <div className="ledger-item-main">
        <div className="ledger-item-title">
          <span className={isDone ? "is-strike" : ""}>{c.task}</span>
          {c.status === "slipped" && <span className="pill danger">{t("series.statusSlipped")}</span>}
          {c.todoistTaskId && <span className="pill ok">Todoist</span>}
        </div>
        <div className="ledger-item-meta faint">
          {c.assignee && <span>{c.assignee}</span>}
          {c.due && (
            <span>
              <Clock style={{ width: 12, height: 12, verticalAlign: "-1px" }} /> {c.due}
            </span>
          )}
          {c.sourceMeetingId && (
            <Link to={c.timestampSec != null ? `/m/${c.sourceMeetingId}?t=${Math.floor(c.timestampSec)}` : `/m/${c.sourceMeetingId}`}>
              {c.sourceMeetingTitle ?? t("series.sourceMeeting")}
              {c.timestampSec != null ? ` [${clock(c.timestampSec)}]` : ""}
            </Link>
          )}
        </div>
        {c.resolvedEvidence && (
          <div className="ledger-item-evidence">
            <CheckCircle2 style={{ width: 13, height: 13 }} />
            <span>
              {c.resolvedEvidence}
              {c.resolvedMeetingId && (
                <>
                  {" — "}
                  <Link to={c.resolvedTimestampSec != null ? `/m/${c.resolvedMeetingId}?t=${Math.floor(c.resolvedTimestampSec)}` : `/m/${c.resolvedMeetingId}`}>
                    {c.resolvedMeetingTitle ?? t("series.resolvedIn")}
                    {c.resolvedTimestampSec != null ? ` [${clock(c.resolvedTimestampSec)}]` : ""}
                  </Link>
                </>
              )}
            </span>
          </div>
        )}
      </div>
      <div className="ledger-item-actions">
        {c.status !== "slipped" && c.status !== "done" && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => onStatus("slipped", false)}>
            {t("series.markSlipped")}
          </button>
        )}
        <button type="button" className="icon-btn sm" onClick={onDelete} aria-label={t("common.delete")}>
          <Trash2 />
        </button>
      </div>
    </li>
  );
}

export function SeriesDetailPage() {
  const { id = "" } = useParams();
  const { t, locale } = useI18n();
  const { user } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [tab, setTab] = useState<"commitments" | "decisions" | "meetings">("commitments");
  const [syncing, setSyncing] = useState(false);
  const [briefingBusy, setBriefingBusy] = useState(false);
  const [copiedBrief, setCopiedBrief] = useState(false);
  const [newTask, setNewTask] = useState("");
  const [newAssignee, setNewAssignee] = useState("");
  const [newDue, setNewDue] = useState("");
  const [attaching, setAttaching] = useState(false);

  const q = useQuery({
    queryKey: ["series", id],
    queryFn: () => api.seriesDetail(id),
    staleTime: PAGE_DATA_FRESH_MS,
  });
  const allMeetingsQ = useQuery({
    queryKey: ["meetings", ""],
    queryFn: () => api.meetings(""),
    enabled: attaching,
    staleTime: 30_000,
  });

  if (q.isLoading) return <div className="skeleton" style={{ height: 260 }} />;
  if (q.isError || !q.data) {
    return (
      <div className="empty">
        <h3>{t("series.notFound")}</h3>
        <Link to="/series" className="btn">
          <ArrowLeft /> {t("series.backToList")}
        </Link>
      </div>
    );
  }

  const s: SeriesDetail = q.data.series;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["series", id] });
    void qc.invalidateQueries({ queryKey: ["series"] });
  };

  const runSync = async () => {
    setSyncing(true);
    try {
      const res = await api.syncSeries(s.id, undefined, true, false);
      qc.setQueryData(["series", id], { series: res.series });
      void qc.invalidateQueries({ queryKey: ["series"] });
      toast.show(t("series.synced"));
    } catch (e) {
      toast.error(e);
    } finally {
      setSyncing(false);
    }
  };

  const makeBriefing = async () => {
    setBriefingBusy(true);
    try {
      const res = await api.generateSeriesBriefing(s.id);
      qc.setQueryData(["series", id], { series: res.series });
      toast.show(t("series.briefingReady"));
    } catch (e) {
      toast.error(e);
    } finally {
      setBriefingBusy(false);
    }
  };

  const removeSeries = async () => {
    if (!(await confirm({ title: t("series.deleteTitle", { name: s.name }), body: t("series.deleteBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    await api.deleteSeries(s.id).catch((e) => toast.error(e));
    void qc.invalidateQueries({ queryKey: ["series"] });
    navigate("/series");
  };

  const addManualCommitment = async () => {
    if (!newTask.trim()) return;
    try {
      const res = await api.addSeriesCommitment(s.id, {
        task: newTask.trim(),
        assignee: newAssignee.trim() || null,
        due: newDue.trim() || null,
      });
      qc.setQueryData(["series", id], { series: res.series });
      setNewTask("");
      setNewAssignee("");
      setNewDue("");
    } catch (e) {
      toast.error(e);
    }
  };

  const toggleCommitment = async (cid: string, status: CommitmentStatus, syncTodoist: boolean) => {
    try {
      const res = await api.updateSeriesCommitment(s.id, cid, { status, syncTodoist });
      qc.setQueryData(["series", id], { series: res.series });
      void qc.invalidateQueries({ queryKey: ["series"] });
      if (res.todoistSynced) toast.show(t("series.todoistCompleted"));
    } catch (e) {
      toast.error(e);
    }
  };

  const deleteCommitment = async (cid: string) => {
    try {
      const res = await api.deleteSeriesCommitment(s.id, cid);
      qc.setQueryData(["series", id], { series: res.series });
    } catch (e) {
      toast.error(e);
    }
  };

  const setDecisionStatus = async (did: string, status: DecisionStatus) => {
    try {
      const res = await api.updateSeriesDecision(s.id, did, status);
      qc.setQueryData(["series", id], { series: res.series });
    } catch (e) {
      toast.error(e);
    }
  };

  const attachMeeting = async (meetingId: string, attach: boolean) => {
    try {
      const res = await api.attachSeriesMeeting(s.id, meetingId, attach);
      qc.setQueryData(["series", id], { series: res.series });
      refresh();
      toast.show(attach ? t("series.meetingAttached") : t("series.meetingDetached"));
    } catch (e) {
      toast.error(e);
    }
  };

  const unassignedMeetings = (allMeetingsQ.data?.meetings ?? []).filter((m) => !m.seriesId);

  return (
    <div className="series-detail">
      <div className="series-crumb">
        <Link to="/series" className="btn btn-sm btn-ghost">
          <ArrowLeft /> {t("series.title")}
        </Link>
      </div>

      <div className="page-head">
        <div>
          <h1>{s.name}</h1>
          {s.description && <p className="lede">{s.description}</p>}
          <div className="series-card-stats" style={{ marginTop: 8 }}>
            <span>{t("series.meetingCount", { n: s.meetingCount })}</span>
            <span>{t("series.openCount", { n: s.openCommitments })}</span>
            {s.slippedCommitments > 0 && <span className="pill danger">{t("series.slippedBadge", { n: s.slippedCommitments })}</span>}
            <span>{t("series.decisionCount", { n: s.activeDecisions })}</span>
          </div>
        </div>
        <div className="series-head-actions">
          <button type="button" className="btn btn-sm" onClick={runSync} disabled={syncing || s.meetingCount === 0}>
            {syncing ? <span className="spinner" /> : <RefreshCw />} {t("series.syncNow")}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={makeBriefing} disabled={briefingBusy}>
            {briefingBusy ? <span className="spinner" /> : <Sparkles />} {t("series.generateBriefing")}
          </button>
          <button type="button" className="icon-btn" onClick={removeSeries} aria-label={t("common.delete")} title={t("common.delete")}>
            <Trash2 />
          </button>
        </div>
      </div>
      <hr className="rule-double" />

      {/* Voiceprint & Title Suggested Meetings */}
      {s.suggestedMeetings.length > 0 && (
        <div className="callout series-suggest-box">
          <Sparkles />
          <div style={{ flex: 1 }}>
            <strong>{t("series.suggestedMeetingsTitle")}</strong>
            <p className="muted" style={{ marginTop: 2 }}>{t("series.suggestedMeetingsBody")}</p>
            <div className="series-suggest-chips">
              {s.suggestedMeetings.map((sm) => (
                <button key={sm.meetingId} type="button" className="btn btn-sm" onClick={() => attachMeeting(sm.meetingId, true)}>
                  <Plus /> {sm.title}
                  {sm.overlapSpeakers.length > 0 && <span className="faint">({sm.overlapSpeakers.slice(0, 3).join("、")})</span>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Pre-Meeting 30-Second Briefing & Suggested Agenda */}
      {s.latestBriefing && (
        <section className="card series-briefing">
          <div className="series-briefing-head">
            <div>
              <div className="smallcaps">{t("series.briefingTitle")}</div>
              <span className="faint" style={{ fontSize: "var(--step--2)" }}>
                {relative(s.latestBriefing.createdAt, t, locale)}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={async () => {
                await navigator.clipboard.writeText(s.latestBriefing!.content).catch(() => undefined);
                setCopiedBrief(true);
                setTimeout(() => setCopiedBrief(false), 1800);
              }}
            >
              {copiedBrief ? <Check /> : <Copy />} {copiedBrief ? t("common.copied") : t("common.copy")}
            </button>
          </div>
          <div className="prose">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                p({ children }) {
                  return (
                    <p>
                      {Array.isArray(children)
                        ? children.map((ch, i) => (typeof ch === "string" ? <MathRichText key={i} text={ch} /> : ch))
                        : typeof children === "string"
                          ? <MathRichText text={children} />
                          : children}
                    </p>
                  );
                },
                a({ href, children }) {
                  return (
                    <a href={href} target="_blank" rel="noopener noreferrer">
                      {children}
                    </a>
                  );
                },
                img({ alt }) {
                  return alt ? <span>{alt}</span> : null;
                },
                li({ children }) {
                  return (
                    <li>
                      {Array.isArray(children)
                        ? children.map((ch, i) => (typeof ch === "string" ? <MathRichText key={i} text={ch} /> : ch))
                        : typeof children === "string"
                          ? <MathRichText text={children} />
                          : children}
                    </li>
                  );
                },
              }}
            >
              {s.latestBriefing.content}
            </ReactMarkdown>
          </div>
        </section>
      )}

      {/* Living Ledger Tabs */}
      <div className="tabs" role="tablist" style={{ marginTop: 20 }}>
        <button role="tab" aria-selected={tab === "commitments"} onClick={() => setTab("commitments")}>
          {t("series.tabCommitments")} <span className="count">{s.commitments.length}</span>
        </button>
        <button role="tab" aria-selected={tab === "decisions"} onClick={() => setTab("decisions")}>
          {t("series.tabDecisions")} <span className="count">{s.decisions.length}</span>
        </button>
        <button role="tab" aria-selected={tab === "meetings"} onClick={() => setTab("meetings")}>
          {t("series.tabMeetings")} <span className="count">{s.meetings.length}</span>
        </button>
      </div>

      {tab === "commitments" && (
        <section className="series-tab-body">
          <div className="series-add-row">
            <input
              className="input"
              placeholder={t("series.addCommitmentPlaceholder")}
              value={newTask}
              onChange={(e) => setNewTask(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void addManualCommitment()}
            />
            <input
              className="input"
              style={{ maxWidth: 160 }}
              placeholder={t("series.assigneePlaceholder")}
              value={newAssignee}
              onChange={(e) => setNewAssignee(e.target.value)}
            />
            <input
              className="input"
              style={{ maxWidth: 150 }}
              placeholder={t("series.duePlaceholder")}
              value={newDue}
              onChange={(e) => setNewDue(e.target.value)}
            />
            <button type="button" className="btn btn-ink" disabled={!newTask.trim()} onClick={addManualCommitment}>
              <Plus /> {t("common.create")}
            </button>
          </div>

          {s.commitments.length === 0 ? (
            <p className="muted" style={{ padding: "24px 0" }}>{t("series.noCommitments")}</p>
          ) : (
            <ul className="ledger-list">
              {s.commitments.map((c) => (
                <CommitmentRow
                  key={c.id}
                  c={c}
                  todoistConnected={!!user?.todoistConnected}
                  onStatus={(st, syncT) => void toggleCommitment(c.id, st, syncT)}
                  onDelete={() => void deleteCommitment(c.id)}
                />
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === "decisions" && (
        <section className="series-tab-body">
          {s.decisions.length === 0 ? (
            <p className="muted" style={{ padding: "24px 0" }}>{t("series.noDecisions")}</p>
          ) : (
            <ul className="ledger-list">
              {s.decisions.map((d) => (
                <li key={d.id} className={`ledger-item is-${d.status}`}>
                  <GitBranch style={{ width: 16, height: 16, flexShrink: 0, marginTop: 3 }} />
                  <div className="ledger-item-main">
                    <div className="ledger-item-title">
                      <span className={d.status !== "active" ? "is-strike" : ""}>{d.title}</span>
                      <span className={`pill ${d.status === "active" ? "ok" : d.status === "reverted" ? "danger" : "warn"}`}>
                        {t(`series.decision_${d.status}`)}
                      </span>
                    </div>
                    {d.detail && <p className="muted" style={{ margin: "4px 0" }}>{d.detail}</p>}
                    <div className="ledger-item-meta faint">
                      {d.meetingId && (
                        <Link to={d.timestampSec != null ? `/m/${d.meetingId}?t=${Math.floor(d.timestampSec)}` : `/m/${d.meetingId}`}>
                          {d.meetingTitle ?? t("series.sourceMeeting")}
                          {d.timestampSec != null ? ` [${clock(d.timestampSec)}]` : ""}
                        </Link>
                      )}
                      <span>{dateLong(d.createdAt, locale)}</span>
                    </div>
                  </div>
                  <div className="ledger-item-actions">
                    {d.status === "active" ? (
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => void setDecisionStatus(d.id, "superseded")}>
                        {t("series.markSuperseded")}
                      </button>
                    ) : (
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => void setDecisionStatus(d.id, "active")}>
                        {t("series.restoreDecision")}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === "meetings" && (
        <section className="series-tab-body">
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <button type="button" className="btn btn-sm" onClick={() => setAttaching((v) => !v)}>
              <Link2 /> {t("series.attachMeeting")}
            </button>
          </div>

          {attaching && (
            <div className="card" style={{ marginBottom: 16, padding: 14 }}>
              <div className="smallcaps" style={{ marginBottom: 8 }}>{t("series.pickMeetingToAttach")}</div>
              {unassignedMeetings.length === 0 ? (
                <p className="faint">{t("series.noUnassigned")}</p>
              ) : (
                <div className="series-suggest-chips">
                  {unassignedMeetings.slice(0, 20).map((m) => (
                    <button key={m.id} type="button" className="btn btn-sm" onClick={() => void attachMeeting(m.id, true)}>
                      <Plus /> {m.title}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {s.meetings.length === 0 ? (
            <p className="muted" style={{ padding: "24px 0" }}>{t("series.noMeetings")}</p>
          ) : (
            <ul className="ledger-list">
              {s.meetings.map((m) => (
                <li key={m.id} className="ledger-item">
                  <FileText style={{ width: 16, height: 16, flexShrink: 0, marginTop: 3 }} />
                  <div className="ledger-item-main">
                    <Link to={`/m/${m.id}`} className="ledger-item-title">
                      <strong>{m.title}</strong>
                    </Link>
                    <div className="ledger-item-meta faint">
                      <span>{dateLong(m.occurredAt ?? m.createdAt, locale)}</span>
                      {m.durationSec != null && <span>{clock(m.durationSec)}</span>}
                    </div>
                    {m.summaryExcerpt && <p className="muted" style={{ marginTop: 4 }}>{m.summaryExcerpt}</p>}
                  </div>
                  <div className="ledger-item-actions">
                    <button type="button" className="icon-btn sm" onClick={() => void attachMeeting(m.id, false)} title={t("series.detachMeeting")} aria-label={t("series.detachMeeting")}>
                      <Unlink />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
