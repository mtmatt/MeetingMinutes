import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Calendar, Check, Clock, ExternalLink, ListTodo, Sparkles, User } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { ActionItem, MeetingDetail, Summary, TodoistDueField } from "../api/types";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";
import { clock } from "../lib/format";
import { normalizeName, parseMeetingNames } from "../lib/meetingNames";
import { Modal } from "./Modal";
import { useToast } from "./Toast";

function safeTodoistUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (u.protocol === "https:" && (host === "todoist.com" || host.endsWith(".todoist.com"))) {
      return u.toString();
    }
  } catch {
    /* ignore invalid URLs */
  }
  return null;
}

function SafeTodoistLink({ url, label }: { url: string | null | undefined; label: string }) {
  const safe = safeTodoistUrl(url);
  if (!safe) return null;
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" aria-label={label}>
      <ExternalLink />
    </a>
  );
}

export function TodoistImportModal({
  meeting,
  summary,
  onClose,
}: {
  meeting: MeetingDetail;
  summary: Summary;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const { user, setUser } = useAuth();

  const initialName = meeting.options.mySpeakerName ?? user?.meetingName ?? "";
  const [nameInput, setNameInput] = useState(initialName);
  const [debouncedName, setDebouncedName] = useState(initialName);
  useEffect(() => {
    const id = setTimeout(() => setDebouncedName(nameInput), 250);
    return () => clearTimeout(id);
  }, [nameInput]);

  const query = useQuery({
    queryKey: ["action-items", meeting.id, summary.id, debouncedName],
    queryFn: () => api.summaryActionItems(meeting.id, summary.id, debouncedName),
  });

  const data = query.data;
  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const hasName = parseMeetingNames(debouncedName).length > 0;

  const [filter, setFilter] = useState<"mine" | "all">("all");
  const [filterInitialized, setFilterInitialized] = useState(false);
  useEffect(() => {
    if (!data || filterInitialized) return;
    const mineCount = data.items.filter((it) => it.matchesUser).length;
    setFilter(hasName && mineCount > 0 ? "mine" : "all");
    setFilterInitialized(true);
  }, [data, hasName, filterInitialized]);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [taskEdits, setTaskEdits] = useState<Record<string, string>>({});
  const [selectionKey, setSelectionKey] = useState<string>("");

  useEffect(() => {
    if (!data) return;
    const nextKey = `${summary.id}:${debouncedName}:${data.items.map((i) => `${i.hash}:${i.imported ? 1 : 0}:${i.matchesUser ? 1 : 0}`).join(",")}`;
    if (nextKey === selectionKey) return;
    setSelectionKey(nextKey);
    const next = new Set<string>();
    const hasMatches = data.items.some((i) => i.matchesUser && !i.imported);
    for (const it of data.items) {
      if (it.imported) continue;
      if (hasName ? (hasMatches ? it.matchesUser : false) : true) {
        next.add(it.hash);
      }
    }
    setSelected(next);
  }, [data, debouncedName, hasName, selectionKey, summary.id]);

  const todoistConnected = data?.todoistConnected ?? !!user?.todoistConnected;
  const projectsQuery = useQuery({
    queryKey: ["todoist-projects"],
    queryFn: api.todoistProjects,
    enabled: todoistConnected,
    staleTime: 60_000,
  });

  const [projectId, setProjectId] = useState<string>(user?.todoistProjectId ?? "");
  useEffect(() => {
    if (data?.defaultProjectId !== undefined) setProjectId(data.defaultProjectId ?? "");
  }, [data?.defaultProjectId]);

  const isPremium = projectsQuery.data?.isPremium ?? false;
  const [dueField, setDueField] = useState<TodoistDueField>("deadline");

  const [labelsInput, setLabelsInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [savingName, setSavingName] = useState(false);

  // Inline connect form when Todoist is not connected yet.
  const [tokenInput, setTokenInput] = useState("");
  const [connecting, setConnecting] = useState(false);

  const mineItems = useMemo(() => items.filter((it) => it.matchesUser), [items]);
  const visibleItems = filter === "mine" ? mineItems : items;
  const pendingVisible = visibleItems.filter((it) => !it.imported);

  const toggleItem = (item: ActionItem) => {
    if (item.imported) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(item.hash)) next.delete(item.hash);
      else next.add(item.hash);
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const it of pendingVisible) next.add(it.hash);
      return next;
    });
  };

  const clearSelection = () => setSelected(new Set());

  const saveForMeeting = async () => {
    setSavingName(true);
    try {
      const clean = nameInput.trim() || null;
      await api.updateMeeting(meeting.id, { mySpeakerName: clean });
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      toast.show(t("common.saved"));
    } catch (e) {
      toast.error(e);
    } finally {
      setSavingName(false);
    }
  };

  const saveAsDefault = async () => {
    setSavingName(true);
    try {
      const clean = nameInput.trim() || null;
      const { user: updated } = await api.updateMe({ meetingName: clean });
      setUser(updated);
      toast.show(t("common.saved"));
    } catch (e) {
      toast.error(e);
    } finally {
      setSavingName(false);
    }
  };

  const connectInline = async (e: FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    setConnecting(true);
    try {
      const res = await api.saveTodoistToken(tokenInput.trim());
      setTokenInput("");
      if (user) setUser({ ...user, todoistConnected: true, todoistProjectId: res.projectId });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["action-items", meeting.id, summary.id] }),
        qc.invalidateQueries({ queryKey: ["todoist-projects"] }),
      ]);
      toast.show(t("todoist.connectedToast"));
    } catch (err) {
      toast.error(err);
    } finally {
      setConnecting(false);
    }
  };

  const runImport = async () => {
    const chosen = items
      .filter((it) => selected.has(it.hash) && !it.imported)
      .map((it) => ({
        hash: it.hash,
        task: (taskEdits[it.hash] ?? it.task).trim() || it.task,
        owner: it.owner,
        due: it.due,
        notes: it.notes,
        timestampSec: it.timestampSec,
      }));
    if (chosen.length === 0) return;

    const labels = labelsInput
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);

    setBusy(true);
    try {
      const res = await api.exportSummaryTodoist(meeting.id, summary.id, {
        items: chosen,
        projectId: projectId || null,
        labels: labels.length > 0 ? labels : undefined,
        dueField: isPremium ? dueField : "auto",
      });
      if (res.failed.length === 0) {
        toast.show(t("todoist.importedToast", { n: res.created.length }));
      } else {
        toast.show(t("todoist.partialToast", { ok: res.created.length, failed: res.failed.length }));
      }
      await qc.invalidateQueries({ queryKey: ["action-items", meeting.id, summary.id] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const selectedPendingCount = items.filter((it) => selected.has(it.hash) && !it.imported).length;
  const activeSpeakerNorm = normalizeName(nameInput);

  return (
    <Modal
      wide
      title={t("todoist.modalTitle")}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t("common.close")}
          </button>
          {todoistConnected && items.length > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || selectedPendingCount === 0}
              onClick={() => void runImport()}
            >
              {busy ? <span className="spinner" /> : <ListTodo />} {t("todoist.importBtn", { n: selectedPendingCount })}
            </button>
          )}
        </>
      }
    >
      <div className="todoist-modal">
        <div className="field todoist-section-identity">
          <label htmlFor="todoist-meeting-name">{t("todoist.nameLabel")}</label>
          <div className="todoist-name-row">
            <input
              id="todoist-meeting-name"
              className="input"
              maxLength={200}
              placeholder={t("todoist.namePlaceholder")}
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={savingName || nameInput.trim() === (meeting.options.mySpeakerName ?? "")}
              onClick={() => void saveForMeeting()}
            >
              {t("todoist.saveMeetingName")}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={savingName || nameInput.trim() === (user?.meetingName ?? "")}
              onClick={() => void saveAsDefault()}
            >
              {t("todoist.saveDefaultName")}
            </button>
          </div>
          {meeting.speakers.length > 0 && (
            <div className="todoist-speaker-chips">
              {meeting.speakers.map((sp) => {
                const active = activeSpeakerNorm !== "" && normalizeName(sp.name) === activeSpeakerNorm;
                return (
                  <button
                    key={sp.key}
                    type="button"
                    className={`todoist-chip ${active ? "active" : ""}`}
                    onClick={() => {
                      setNameInput(sp.name);
                      setDebouncedName(sp.name);
                      setFilter("mine");
                      setFilterInitialized(true);
                    }}
                  >
                    <User /> {sp.name}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {query.isLoading ? (
          <div className="skeleton" style={{ height: 140 }} />
        ) : items.length === 0 ? (
          <div className="callout" role="status">
            <Sparkles />
            <div>{t("todoist.emptySummary")}</div>
          </div>
        ) : (
          <>
            <div className="todoist-section-items">
              <div className="todoist-toolbar">
                <div className="segmented" role="group">
                  <button type="button" aria-pressed={filter === "mine"} onClick={() => setFilter("mine")}>
                    {t("todoist.filterMine", { n: mineItems.length })}
                  </button>
                  <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
                    {t("todoist.filterAll", { n: items.length })}
                  </button>
                </div>
                <div className="todoist-select-actions">
                  <button type="button" className="btn btn-sm btn-ghost" disabled={pendingVisible.length === 0} onClick={selectAllVisible}>
                    {t("todoist.selectAll")}
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost" disabled={selectedPendingCount === 0} onClick={clearSelection}>
                    {t("todoist.clearSelection")}
                  </button>
                </div>
              </div>

              {!hasName && filter === "all" && (
                <p className="faint" style={{ margin: 0 }}>
                  {t("todoist.noMatchHint")}
                </p>
              )}

              {visibleItems.length === 0 ? (
                <div className="callout" role="status">
                  <div>{t("todoist.emptyMine", { name: nameInput.trim() || "–" })}</div>
                </div>
              ) : (
                <ul className="todoist-item-list">
                  {visibleItems.map((it) => {
                    const isImported = !!it.imported;
                    const checked = !isImported && selected.has(it.hash);
                    const duePreview =
                      it.due && it.resolvedDue && !it.due.includes(it.resolvedDue.date)
                        ? `${it.resolvedDue.date}${it.resolvedDue.time ? ` ${it.resolvedDue.time}` : ""}`
                        : null;
                    return (
                      <li key={it.hash} className={`todoist-item ${isImported ? "is-imported" : ""} ${it.matchesUser ? "is-mine" : ""}`}>
                        <label className="todoist-item-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isImported}
                            onChange={() => toggleItem(it)}
                          />
                        </label>
                        <div className="todoist-item-body">
                          <input
                            type="text"
                            className="todoist-item-title-input"
                            value={taskEdits[it.hash] ?? it.task}
                            disabled={isImported}
                            maxLength={500}
                            onChange={(e) => setTaskEdits((prev) => ({ ...prev, [it.hash]: e.target.value }))}
                          />
                          <div className="todoist-item-meta">
                            <span className={`todoist-meta-item ${it.matchesUser ? "is-mine" : ""}`}>
                              <User />
                              {it.owner ?? (it.isEveryone ? t("todoist.everyone") : t("todoist.unassigned"))}
                            </span>
                            {it.due && (
                              <span className="todoist-meta-item">
                                <Calendar />
                                <span>{it.due}</span>
                                {duePreview && <span className="faint mono">({duePreview})</span>}
                              </span>
                            )}
                            {it.timestampSec != null && (
                              <span className="todoist-meta-item mono">
                                <Clock /> {clock(it.timestampSec)}
                              </span>
                            )}
                            {isImported && (
                              <span className="pill accent">
                                <Check /> {t("todoist.importedBadge")}
                                <SafeTodoistLink url={it.imported?.url} label={t("todoist.openTask")} />
                              </span>
                            )}
                          </div>
                          {it.notes && <div className="faint todoist-item-notes">{it.notes}</div>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="todoist-section-target">
              {!todoistConnected ? (
                <form className="callout warn todoist-connect-inline" onSubmit={connectInline}>
                  <div>
                    <strong>{t("todoist.connectInlineTitle")}</strong>
                    <p>{t("todoist.connectInlineBody")}</p>
                    <div className="todoist-name-row" style={{ marginTop: 8 }}>
                      <input
                        type="password"
                        className="input"
                        placeholder={t("todoist.tokenPlaceholder")}
                        value={tokenInput}
                        onChange={(e) => setTokenInput(e.target.value)}
                      />
                      <button type="submit" className="btn btn-ink btn-sm" disabled={connecting || tokenInput.trim().length < 10}>
                        {connecting && <span className="spinner" />} {t("todoist.connect")}
                      </button>
                    </div>
                  </div>
                </form>
              ) : (
                <div className="todoist-target-grid">
                  <div className="field">
                    <label htmlFor="todoist-project">{t("todoist.projectLabel")}</label>
                    <select
                      id="todoist-project"
                      className="select"
                      value={projectId}
                      onChange={(e) => setProjectId(e.target.value)}
                    >
                      <option value="">{t("todoist.inbox")}</option>
                      {(projectsQuery.data?.projects ?? []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {isPremium && (
                    <div className="field">
                      <label htmlFor="todoist-due-field">{t("todoist.dueFieldLabel")}</label>
                      <select
                        id="todoist-due-field"
                        className="select"
                        value={dueField}
                        onChange={(e) => setDueField(e.target.value as TodoistDueField)}
                      >
                        <option value="deadline">{t("todoist.dueFieldDeadline")}</option>
                        <option value="date">{t("todoist.dueFieldDate")}</option>
                        <option value="both">{t("todoist.dueFieldBoth")}</option>
                      </select>
                    </div>
                  )}
                  <div className="field">
                    <label htmlFor="todoist-labels">{t("todoist.labelsLabel")}</label>
                    <input
                      id="todoist-labels"
                      className="input"
                      placeholder={t("todoist.labelsPlaceholder")}
                      value={labelsInput}
                      onChange={(e) => setLabelsInput(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
