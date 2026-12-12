import { AdminPerf } from "./AdminPerf";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Coins, Cpu, HardDrive, KeyRound, Link2, MoreHorizontal, Plus, ShieldCheck, Trash2, UserCheck, UserMinus, UserX } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { api } from "../api/client";
import type { AdminUser, Invite, Role, WorkerInfo } from "../api/types";
import { Menu } from "../components/Menu";
import { Modal, useConfirm } from "../components/Modal";
import { useToast } from "../components/Toast";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";
import { diarizationReason } from "../lib/errors";
import { bytes, initials, pointsText, relative, until } from "../lib/format";
import { useSummaryEngine } from "../lib/summaryEngine";
import { VENDOR_NAMES } from "../components/SummaryComposer";
import { StoragePolicy } from "./AdminStorage";
import { McpSettingsCard } from "./AdminMcp";
import { WorkerKeys } from "./AdminWorkerKeys";
import { SummaryModel } from "./AdminSummaryModel";
import { RefineSettingsCard } from "./AdminRefine";
import { Transcription } from "./AdminTranscription";
import { AdminBilling } from "./AdminBilling";
import { AdminSecurity } from "./AdminSecurity";
import { AdminAnnouncements } from "./AdminAnnouncements";

function CopyLink({ url }: { url: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-field">
      <code>{url}</code>
      <button
        className="btn btn-sm btn-ink"
        onClick={async () => {
          await navigator.clipboard.writeText(url);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? t("common.copied") : t("common.copy")}
      </button>
    </div>
  );
}

function Users() {
  const { t, locale } = useI18n();
  const { user: me } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data } = useQuery({ queryKey: ["admin", "users"], queryFn: api.adminUsers });
  const [resetFor, setResetFor] = useState<{ name: string; url: string } | null>(null);
  const [creditsFor, setCreditsFor] = useState<AdminUser | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["admin", "users"] });

  const update = async (u: AdminUser, b: { role?: Role; disabled?: boolean; billing?: "exempt" | "prepaid" }) => {
    try {
      await api.adminUpdateUser(u.id, b);
      await refresh();
    } catch (e) {
      toast.error(e);
    }
  };
  const resetLink = async (u: AdminUser) => {
    try {
      const { url } = await api.adminResetLink(u.id);
      setResetFor({ name: u.displayName, url });
    } catch (e) {
      toast.error(e);
    }
  };
  const remove = async (u: AdminUser) => {
    const ok = await confirm({
      title: t("admin.deleteUserTitle", { name: u.displayName }),
      body: t("admin.deleteUserBody"),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.adminDeleteUser(u.id);
      await refresh();
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <>
      <p className="admin-hint">{t("admin.resetHint")}</p>
      <div className="table-wrap card" tabIndex={0}>
        <table className="table">
          <thead>
            <tr>
              <th>{t("auth.displayName")}</th>
              <th>{t("admin.role")}</th>
              <th>{t("admin.status")}</th>
              <th>{t("admin.billingCol")}</th>
              <th style={{ textAlign: "right" }}>{t("admin.meetings")}</th>
              <th>{t("admin.lastLogin")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.users.map((u) => (
              <tr key={u.id} className={u.disabled ? "row-disabled" : ""}>
                <td>
                  <div className="user-cell">
                    <span className="avatar">{initials(u.displayName)}</span>
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        {u.displayName} {u.id === me?.id && <span className="faint">({t("common.you")})</span>}
                      </div>
                      <div className="faint mono" style={{ fontSize: "var(--step--2)" }}>
                        @{u.username}
                      </div>
                    </div>
                  </div>
                </td>
                <td>
                  <span className={`pill ${u.role === "admin" ? "accent" : ""}`}>
                    {u.role === "admin" && <ShieldCheck style={{ width: 12, height: 12 }} />}
                    {u.role === "admin" ? t("admin.admin") : t("admin.member")}
                  </span>
                </td>
                <td>
                  <span className={`pill ${u.disabled ? "danger" : "ok"}`}>
                    <span className="dot" />
                    {u.disabled ? t("admin.disabled") : t("admin.active")}
                  </span>
                </td>
                <td>
                  {u.billing === "prepaid" ? (
                    <span className={`mono ${u.credits <= 0 ? "faint" : ""}`}>{pointsText(u.credits, locale)}</span>
                  ) : (
                    <span className="faint">{t("admin.freeAccount")}</span>
                  )}
                  {u.email && <div className="faint admin-user-email">{u.email}</div>}
                </td>
                <td className="mono" style={{ textAlign: "right" }}>
                  {u.meetings}
                </td>
                <td className="faint">{u.lastLoginAt ? relative(u.lastLoginAt, t, locale) : t("common.never")}</td>
                <td style={{ textAlign: "right" }}>
                  <Menu
                    trigger={({ toggle }) => (
                      <button className="icon-btn" onClick={toggle} aria-label={t("common.more")}>
                        <MoreHorizontal />
                      </button>
                    )}
                  >
                    {(close) => {
                      const act = (fn: () => void) => () => {
                        close();
                        fn();
                      };
                      return (
                        <>
                          {u.role === "member" ? (
                            <button className="menu-item" onClick={act(() => update(u, { role: "admin" }))}>
                              <ShieldCheck /> {t("admin.makeAdmin")}
                            </button>
                          ) : (
                            <button className="menu-item" onClick={act(() => update(u, { role: "member" }))}>
                              <UserMinus /> {t("admin.makeMember")}
                            </button>
                          )}
                          <button className="menu-item" onClick={act(() => resetLink(u))}>
                            <KeyRound /> {t("admin.resetLink")}
                          </button>
                          <div className="menu-sep" />
                          <button className="menu-item" onClick={act(() => navigate(`/usage?user=${u.id}`))}>
                            <BarChart3 /> {t("admin.viewUsage")}
                          </button>
                          <button className="menu-item" onClick={act(() => setCreditsFor(u))}>
                            <Coins /> {t("admin.adjustMinutes")}
                          </button>
                          <button className="menu-item" onClick={act(() => update(u, { billing: u.billing === "prepaid" ? "exempt" : "prepaid" }))}>
                            <Coins /> {u.billing === "prepaid" ? t("admin.makeFree") : t("admin.makePrepaid")}
                          </button>
                          {u.id !== me?.id && (
                            <button className="menu-item" onClick={act(() => update(u, { disabled: !u.disabled }))}>
                              {u.disabled ? <UserCheck /> : <UserX />} {u.disabled ? t("admin.enable") : t("admin.disable")}
                            </button>
                          )}
                          {u.id !== me?.id && (
                            <>
                              <div className="menu-sep" />
                              <button className="menu-item danger" onClick={act(() => remove(u))}>
                                <Trash2 /> {t("admin.deleteUser")}
                              </button>
                            </>
                          )}
                        </>
                      );
                    }}
                  </Menu>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {creditsFor && <AdjustMinutes user={creditsFor} onClose={() => setCreditsFor(null)} onDone={refresh} />}
      {resetFor && (
        <Modal title={t("admin.resetLink")} onClose={() => setResetFor(null)}>
          <p>{t("admin.resetLinkBody", { name: resetFor.name })}</p>
          <CopyLink url={resetFor.url} />
        </Modal>
      )}
    </>
  );
}

/** Same bound as the server (MAX_INVITE_USES in backend/src/auth/invites.ts). */
const MAX_INVITE_USES = 100;

function clampUses(value: string): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_INVITE_USES) : 1;
}

const INVITE_PILL: Record<Invite["status"], string> = { active: "info", used_up: "ok", revoked: "neutral", expired: "neutral" };

function InviteRow({ invite: i, onRevoke }: { invite: Invite; onRevoke: () => void }) {
  const { t, locale } = useI18n();
  const status =
    i.status === "active"
      ? t(i.useCount > 0 ? "admin.inUse" : "admin.pending")
      : i.status === "used_up"
        ? t(i.maxUses === 1 ? "admin.usedOnce" : "admin.usedUp")
        : t(i.status === "revoked" ? "admin.revoked" : "admin.expired");
  const when =
    i.status === "active"
      ? t("admin.expires", { when: until(i.expiresAt, locale) })
      : i.status === "used_up"
        ? t(i.maxUses === 1 ? "admin.usedOnceWhen" : "admin.usedUpWhen", { when: relative(i.usedAt ?? i.expiresAt, t, locale) })
        : i.status === "revoked"
          ? t("admin.revokedWhen", { when: relative(i.revokedAt ?? i.expiresAt, t, locale) })
          : t("admin.expiredWhen", { when: relative(i.expiresAt, t, locale) });
  // Everyone who joined, shortened for long lists (the full list is in the tooltip).
  const SHOWN = 4;
  const sep = locale === "zh-TW" ? "、" : ", ";
  const names = i.usedBy.slice(0, SHOWN).join(sep);
  const joined =
    i.usedBy.length === 0
      ? null
      : i.usedBy.length > SHOWN
        ? t("admin.joinedMore", { names, n: i.usedBy.length })
        : t("admin.joined", { names });
  return (
    <li className={i.status === "active" ? "" : "invite-closed"}>
      <span className={`pill ${INVITE_PILL[i.status]}`}>{status}</span>
      <div className="invite-main">
        <span className="invite-note">{i.note || <span className="faint">—</span>}</span>
        {joined && (
          <span className="invite-joined faint" title={i.usedBy.join(sep)}>
            {joined}
          </span>
        )}
      </div>
      <span className="faint">{i.role === "admin" ? t("admin.admin") : t("admin.member")}</span>
      <span className="faint mono-nums">{t("admin.usesCount", { used: i.useCount, max: i.maxUses })}</span>
      <span className="faint">{when}</span>
      {i.status === "active" ? (
        <button className="btn btn-sm btn-ghost" onClick={onRevoke}>
          {t("admin.revoke")}
        </button>
      ) : (
        <span />
      )}
    </li>
  );
}

function Invites() {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["admin", "invites"], queryFn: api.adminInvites });
  const [role, setRole] = useState<Role>("member");
  const [note, setNote] = useState("");
  const [ttl, setTtl] = useState(72);
  // Typed as text so the field can be cleared while editing; a blank or
  // out-of-range value is corrected when leaving the field and when creating.
  const [uses, setUses] = useState("1");
  const [created, setCreated] = useState<{ url: string; maxUses: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const maxUses = role === "admin" ? 1 : clampUses(uses);

  const create = async () => {
    setBusy(true);
    try {
      const { url, invite } = await api.adminCreateInvite({ role, note: note.trim() || null, ttlHours: ttl, maxUses });
      setUses(String(maxUses));
      setCreated({ url, maxUses: invite.maxUses });
      setNote("");
      await qc.invalidateQueries({ queryKey: ["admin", "invites"] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    await api.adminDeleteInvite(id).catch(toast.error);
    await qc.invalidateQueries({ queryKey: ["admin", "invites"] });
  };

  return (
    <div className="invites">
      <div className="card invite-form">
        <h3>{t("admin.invite")}</h3>
        <div className="invite-grid">
          <div className="field">
            <label htmlFor="inv-note">{t("admin.inviteNote")}</label>
            <input id="inv-note" className="input" placeholder={t("admin.inviteNotePlaceholder")} value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
          </div>
          <div className="field">
            <span className="field-label">{t("admin.role")}</span>
            <div className="segmented">
              <button aria-pressed={role === "member"} onClick={() => setRole("member")}>
                {t("admin.member")}
              </button>
              <button aria-pressed={role === "admin"} onClick={() => setRole("admin")}>
                {t("admin.admin")}
              </button>
            </div>
          </div>
          <div className="field">
            <label htmlFor="inv-uses">{t("admin.inviteUses")}</label>
            <input
              id="inv-uses"
              className="input invite-uses"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_INVITE_USES}
              step={1}
              value={role === "admin" ? "1" : uses}
              disabled={role === "admin"}
              aria-describedby={role === "admin" ? "inv-uses-hint" : undefined}
              onChange={(e) => setUses(e.target.value)}
              onBlur={() => setUses(String(clampUses(uses)))}
            />
          </div>
          <div className="field">
            <label htmlFor="inv-ttl">{t("admin.inviteExpires")}</label>
            <select id="inv-ttl" className="select" value={ttl} onChange={(e) => setTtl(Number(e.target.value))}>
              <option value={24}>{t("admin.hours", { n: 24 })}</option>
              <option value={72}>{t("admin.days", { n: 3 })}</option>
              <option value={168}>{t("admin.days", { n: 7 })}</option>
              <option value={720}>{t("admin.days", { n: 30 })}</option>
            </select>
          </div>
          <button className="btn btn-primary" onClick={create} disabled={busy}>
            <Link2 /> {t("common.create")}
          </button>
        </div>
        {role === "admin" && (
          <p id="inv-uses-hint" className="field-hint">
            {t("admin.inviteUsesAdminHint")}
          </p>
        )}
        {created && (
          <div className="invite-created">
            <div className="field-label">{t("admin.inviteCreated")}</div>
            <CopyLink url={created.url} />
            <span className="field-hint">
              {created.maxUses > 1 ? t("admin.inviteCreatedBodyMany", { n: created.maxUses }) : t("admin.inviteCreatedBody")}
            </span>
          </div>
        )}
      </div>

      <ul className="invite-list">
        {data?.invites.length === 0 && <li className="faint">{t("admin.noInvites")}</li>}
        {data?.invites.map((i) => (
          <InviteRow key={i.id} invite={i} onRevoke={() => revoke(i.id)} />
        ))}
      </ul>
    </div>
  );
}

function System() {
  const { t, locale } = useI18n();
  const engine = useSummaryEngine();
  const { data, isLoading } = useQuery({ queryKey: ["admin", "system"], queryFn: api.adminSystem, refetchInterval: 10_000 });
  // Workers started on demand (a wake-up address): offline between jobs by design.
  const profiles = useQuery({ queryKey: ["admin", "worker-profiles"], queryFn: api.adminWorkerProfiles, refetchInterval: 10_000 });
  const wakeOf = (workerId: string) => Object.entries(profiles.data?.wake ?? {}).find(([k]) => workerId === k || workerId.startsWith(`${k}-`))?.[1];
  const onDemand = (workerId: string) => wakeOf(workerId) !== undefined;
  if (isLoading || !data) return <div className="skeleton" style={{ height: 240 }} />;
  const diskUsed = data.disk ? 1 - data.disk.freeBytes / data.disk.totalBytes : 0;
  // Online workers first, in name order (gpu0, gpu1, …); workers gone for more
  // than a day (renamed, retired machines) are counted but not listed.
  const DAY = 24 * 60 * 60 * 1000;
  const recent = data.workers.filter((w) => w.online || Date.now() - w.lastSeenAt < DAY);
  const shownWorkers = [...recent].sort(
    (a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  const hiddenWorkers = data.workers.length - recent.length;
  return (
    <div className="system">
      <section>
        <h3 className="system-h">
          <Cpu /> {t("admin.workers")}
        </h3>
        {data.workers.length === 0 ? (
          <div className="callout">{t("admin.noWorkers")}</div>
        ) : (
          <>
          <div className="worker-grid">
            {shownWorkers.map((w) => (
              <div key={w.id} className={`card worker ${w.online ? "" : "offline"}`}>
                <div className="worker-top">
                  <span className={`pill ${w.online ? (w.info.state === "busy" ? "accent live" : "ok") : wakeOf(w.id)?.starting ? "accent live" : ""}`}>
                    <span className="dot" />
                    {w.online
                      ? w.info.state === "busy"
                        ? t("admin.busy")
                        : t("admin.idle")
                      : wakeOf(w.id)?.starting
                        ? t("workers.starting")
                        : onDemand(w.id)
                          ? t("workers.standby")
                          : t("admin.offline")}
                  </span>
                  <span className="faint" style={{ fontSize: "var(--step--2)" }}>
                    {relative(w.lastSeenAt, t, locale)}
                  </span>
                </div>
                <div className="worker-gpu">
                  {w.info.gpu ?? (w.info.cuda === false || (w.info.capabilities && !w.info.capabilities.asr.includes("local")) ? "CPU" : "GPU")}
                </div>
                <div className="worker-name mono faint">{w.name}</div>
                {w.info.vramTotalGb != null && w.info.vramFreeGb != null && <VramBar info={w.info} />}
                {w.info.unifiedMemoryGb != null && (
                  <div className="mono faint worker-unified">{t("admin.unifiedMemory", { gb: w.info.unifiedMemoryGb })}</div>
                )}
                <div className="worker-model mono">
                  {w.info.capabilities && !w.info.capabilities.asr.includes("local") ? t("admin.apisOnly") : `${w.info.asrModel} · ${w.info.asrBackend}`}
                </div>
                {w.online && w.info.modelsLoaded !== undefined && !(w.info.capabilities && !w.info.capabilities.asr.includes("local")) && (
                  <div className="worker-load faint">
                    <span className="speaker-dot" style={{ ["--spk" as string]: w.info.modelsLoaded ? "var(--accent)" : "var(--ok)" }} />
                    {w.info.modelsLoaded ? t("admin.modelsLoaded") : t("admin.modelsUnloaded")}
                  </div>
                )}
                {/* Only when loading actually failed; nothing is known before a GPU session has run. */}
                {w.info.diarization === "unavailable" && (
                  <div className="worker-warn" title={w.info.diarizationError ?? undefined}>
                    <span className="pill warn">{t("admin.diarizationOff")}</span>
                    <span className="faint">{t(diarizationReason(w.info.diarizationError))}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
          {hiddenWorkers > 0 && <p className="faint system-help">{t("admin.staleWorkersHidden", { n: hiddenWorkers })}</p>}
          </>
        )}
      </section>

      <div className="system-row">
        <section className="card system-card">
          <h3 className="system-h">{t("admin.queue")}</h3>
          <dl className="kv">
            <dt>{t("admin.transcriptionJobs")}</dt>
            <dd className="mono">{t("admin.runningQueued", { running: data.jobs.running, queued: data.jobs.queued })}</dd>
            {data.jobs.voiceprints && (
              <>
                <dt>{t("admin.voiceprintJobs")}</dt>
                <dd className="mono">{t("admin.runningQueued", { running: data.jobs.voiceprints.running, queued: data.jobs.voiceprints.queued })}</dd>
              </>
            )}
            {data.transcriber && (
              <>
                <dt>{t("admin.asrEngine")}</dt>
                <dd>
                  {data.transcriber.engine === "api" ? (
                    <>
                      <span className="mono">{data.transcriber.model}</span>
                      <span className="faint"> · {data.transcriber.provider === "openrouter" ? "OpenRouter" : (data.transcriber.host ?? t("admin.summaryModelLocal"))}</span>
                    </>
                  ) : (
                    t("admin.asrLocal")
                  )}
                </dd>
              </>
            )}
            <dt>{t("admin.summaryJobs")}</dt>
            <dd className="mono">{t("admin.runningQueued", { running: data.summaries.running, queued: data.summaries.queued })}</dd>
            <dt>{t("admin.summaryModel")}</dt>
            <dd>
              {engine.model}
              {data.summaries.provider === "local" ? (
                <span className="faint"> · {t("admin.summaryModelLocal")}</span>
              ) : (
                engine.info?.vendor && <span className="faint"> · {VENDOR_NAMES[engine.info.vendor]}</span>
              )}
            </dd>
          </dl>
        </section>
        <section className="card system-card">
          <h3 className="system-h">
            <HardDrive /> {t("admin.storage")}
          </h3>
          {data.disk && (
            <>
              <div className="progress" style={{ height: 6 }}>
                <span style={{ width: `${diskUsed * 100}%`, background: diskUsed > 0.9 ? "var(--danger)" : undefined }} />
              </div>
              <p className="mono faint system-detail">{t("admin.free", { free: bytes(data.disk.freeBytes), total: bytes(data.disk.totalBytes) })}</p>
            </>
          )}
          <p className="muted system-help">
            {t("admin.totalsBody", { users: data.stats.users, meetings: data.stats.meetings, hours: data.stats.audioHours.toFixed(1) })}
          </p>
        </section>
      </div>
      <WorkerKeys />
      <StoragePolicy compactions={data.jobs.compactions} />
      <McpSettingsCard />
    </div>
  );
}

/** Add or take away a person's minutes (a gift, a correction, a refund made in ECPay's back office). */
function AdjustMinutes({ user, onClose, onDone }: { user: AdminUser; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const [minutes, setMinutes] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // Points, to a thousandth.
  const n = Math.round(Number(minutes) * 1000) / 1000;
  const ok = minutes.trim() !== "" && Number.isFinite(n) && n !== 0 && note.trim().length > 0;
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.adminAdjustCredits(user.id, n, note.trim());
      toast.show(t("admin.minutesAdjusted", { name: user.displayName, balance: pointsText(r.balance, locale) }));
      onDone();
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("admin.adjustMinutesTitle", { name: user.displayName })}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn btn-ink" onClick={save} disabled={busy || !ok}>
            {busy && <span className="spinner" />} {t("common.save")}
          </button>
        </>
      }
    >
      <p className="muted">{t("admin.adjustMinutesBody", { balance: pointsText(user.credits, locale) })}</p>
      {user.billing !== "prepaid" && <p className="faint">{t("admin.adjustMinutesExempt")}</p>}
      <div className="field">
        <label htmlFor="adjust-minutes">{t("admin.adjustMinutesField")}</label>
        <input id="adjust-minutes" className="input mono" type="number" step="any" value={minutes} onChange={(e) => setMinutes(e.target.value)} autoFocus placeholder="100 / -20" />
      </div>
      <div className="field">
        <label htmlFor="adjust-note">{t("admin.adjustNote")}</label>
        <input id="adjust-note" className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("admin.adjustNotePlaceholder")} />
      </div>
    </Modal>
  );
}

const TABS = ["users", "invites", "announcements", "asr", "model", "sales", "perf", "security", "system"] as const;
type Tab = (typeof TABS)[number];

export function AdminPage() {
  const { t } = useI18n();
  // ?tab=security: the link in a security alert email.
  const [tab, setTab] = useState<Tab>(() => {
    const asked = new URLSearchParams(window.location.search).get("tab");
    return TABS.includes(asked as Tab) ? (asked as Tab) : "users";
  });
  return (
    <div className="admin">
      <div className="page-head">
        <div>
          <h1>{t("admin.title")}</h1>
        </div>
        {tab !== "invites" && (
          <button className="btn btn-primary" onClick={() => setTab("invites")}>
            <Plus /> {t("admin.invite")}
          </button>
        )}
      </div>
      <div className="tabs admin-tabs" role="tablist">
        {TABS.map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
            {t(`admin.${k}`)}
          </button>
        ))}
      </div>
      <div className="admin-body">
        {tab === "users" && <Users />}
        {tab === "invites" && <Invites />}
        {tab === "announcements" && <AdminAnnouncements />}
        {tab === "asr" && <Transcription />}
        {tab === "model" && (
          <>
            <SummaryModel />
            <RefineSettingsCard />
          </>
        )}
        {tab === "sales" && <AdminBilling />}
        {tab === "perf" && <AdminPerf />}
        {tab === "security" && <AdminSecurity />}
        {tab === "system" && <System />}
      </div>
    </div>
  );
}

/** GPU memory in use. While this worker holds no models, all of it belongs to other programs. */
function VramBar({ info }: { info: WorkerInfo["info"] }) {
  const { t } = useI18n();
  const total = info.vramTotalGb ?? 0;
  const used = total - (info.vramFreeGb ?? 0);
  const others = !info.modelsLoaded;
  return (
    <div className={`worker-vram ${others ? "others" : ""}`}>
      <div className="progress">
        <span style={{ width: `${total ? (used / total) * 100 : 0}%` }} />
      </div>
      <span className="mono faint">
        {used.toFixed(1)} / {total} GB
        {others && used >= 0.5 && <> · {t("admin.vramOthers")}</>}
      </span>
    </div>
  );
}
