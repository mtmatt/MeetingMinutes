import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Check, Copy, KeyRound, Laptop, ListTodo, LogOut, Monitor, Moon, Plus, Smartphone, Sun, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { McpTokenInfo, McpTokenScope } from "../api/types";
import { Modal, useConfirm } from "../components/Modal";
import { PresetManager } from "../components/Presets";
import { useToast } from "../components/Toast";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";
import { relative, until } from "../lib/format";
import { useTheme, type ThemePref } from "../lib/theme";

function deviceLabel(ua: string | null): { label: string; mobile: boolean } {
  if (!ua) return { label: "Unknown device", mobile: false };
  const mobile = /iPhone|Android|Mobile|iPad/i.test(ua);
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? (mobile ? "iOS" : "macOS") : /Android/.test(ua) ? "Android" : /Linux/.test(ua) ? "Linux" : /iPhone|iPad/.test(ua) ? "iOS" : "";
  return { label: `${browser}${os ? ` · ${os}` : ""}`, mobile };
}

function Section({ title, lede, children }: { title: string; lede?: string; children: React.ReactNode }) {
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <h2>{title}</h2>
        {lede && <p className="muted">{lede}</p>}
      </div>
      <div className="settings-section-body">{children}</div>
    </section>
  );
}

/** The account's email address: used for "Forgot password" (and receipts). Changing it sends a link to the new one. */
function EmailSection() {
  const { t } = useI18n();
  const { user, passwordReset } = useAuth();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  // Email cannot be sent from this site: nothing to confirm an address with.
  if (!passwordReset) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.changeEmail(email.trim(), password);
      setPassword("");
      setEditing(false);
      if (r.sent) setSentTo(email.trim());
      else toast.show(t("settings.emailUnchanged"));
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={t("settings.email")} lede={t("settings.emailLede")}>
      <div className="settings-form">
        <div className="settings-email-current">
          {user?.email ? (
            <>
              <span className="mono">{user.email}</span>
              {user.emailVerified ? <span className="pill ok">{t("settings.emailVerified")}</span> : <span className="pill warn">{t("settings.emailUnverified")}</span>}
            </>
          ) : (
            <span className="muted">{t("settings.noEmail")}</span>
          )}
        </div>
        {sentTo && (
          <div className="callout" role="status">
            <span>{t("settings.emailSent", { email: sentTo })}</span>
          </div>
        )}
        {editing ? (
          <form className="settings-form" onSubmit={submit}>
            <div className="field">
              <label htmlFor="new-email">{t("settings.newEmail")}</label>
              <input id="new-email" className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
            </div>
            <div className="field">
              <label htmlFor="email-password">{t("settings.currentPassword")}</label>
              <input id="email-password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </div>
            <div className="settings-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>
                {t("common.cancel")}
              </button>
              <button className="btn btn-ink" disabled={busy || !email.trim() || !password}>
                {busy && <span className="spinner" />} {t("settings.sendConfirmation")}
              </button>
            </div>
          </form>
        ) : (
          <div>
            <button type="button" className="btn" onClick={() => { setEditing(true); setSentTo(null); setEmail(user?.email ?? ""); }}>
              {user?.email ? t("settings.changeEmail") : t("settings.addEmail")}
            </button>
          </div>
        )}
      </div>
    </Section>
  );
}

export function SettingsPage() {
  const { t, locale, setLocale } = useI18n();
  const { user, setUser } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [theme, setTheme] = useTheme();
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [meetingName, setMeetingName] = useState(user?.meetingName ?? "");
  useEffect(() => {
    setMeetingName(user?.meetingName ?? "");
  }, [user?.meetingName]);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [leftNew, setLeftNew] = useState(false);
  const newTooShort = next.length > 0 && next.length < 10 && leftNew;
  const [busy, setBusy] = useState(false);
  const sessions = useQuery({ queryKey: ["sessions"], queryFn: api.sessions });

  const saveProfile = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const { user: u } = await api.updateMe({
        displayName: displayName.trim(),
        meetingName: meetingName.trim() || null,
      });
      setUser(u);
      toast.show(t("common.saved"));
    } catch (err) {
      toast.error(err);
    }
  };
  const profileDirty = displayName.trim() !== (user?.displayName ?? "") || meetingName.trim() !== (user?.meetingName ?? "");

  const changeLocale = async (l: "en" | "zh-TW") => {
    setLocale(l);
    const { user: u } = await api.updateMe({ locale: l });
    setUser(u);
  };

  const changeNewUi = async (on: boolean) => {
    try {
      const { user: u } = await api.updateMe({ newUi: on });
      setUser(u);
    } catch (err) {
      toast.error(err);
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.changePassword(current, next);
      setCurrent("");
      setNext("");
      toast.show(t("settings.passwordChanged"));
      await qc.invalidateQueries({ queryKey: ["sessions"] });
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    await api.revokeSession(id).catch(toast.error);
    await qc.invalidateQueries({ queryKey: ["sessions"] });
  };
  const revokeOthers = async () => {
    await api.revokeOtherSessions().catch(toast.error);
    await qc.invalidateQueries({ queryKey: ["sessions"] });
  };

  const themes: { id: ThemePref; icon: typeof Sun; label: string }[] = [
    { id: "system", icon: Monitor, label: t("theme.system") },
    { id: "light", icon: Sun, label: t("theme.light") },
    { id: "dark", icon: Moon, label: t("theme.dark") },
  ];

  return (
    <div className="settings">
      <div className="page-head">
        <div>
          <h1>{t("settings.title")}</h1>
        </div>
      </div>
      <hr className="rule-double" />

      <Section title={t("settings.profile")}>
        <form className="settings-form" onSubmit={saveProfile}>
          <div className="field">
            <label htmlFor="dn">{t("auth.displayName")}</label>
            <input id="dn" className="input" value={displayName} maxLength={80} onChange={(e) => setDisplayName(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="mn">{t("settings.meetingName")}</label>
            <input
              id="mn"
              className="input"
              value={meetingName}
              maxLength={200}
              placeholder={t("settings.meetingNamePlaceholder")}
              onChange={(e) => setMeetingName(e.target.value)}
            />
            <span className="field-hint">{t("settings.meetingNameHint")}</span>
          </div>
          <div>
            <button className="btn btn-ink" disabled={!displayName.trim() || !profileDirty}>
              {t("common.save")}
            </button>
          </div>
        </form>
      </Section>

      <EmailSection />

      <TodoistSection />

      <McpSection />

      <Section title={t("settings.preferences")}>
        <div className="settings-form">
          <div className="field">
            <span className="field-label">{t("nav.language")}</span>
            <div className="segmented">
              <button aria-pressed={locale === "zh-TW"} onClick={() => changeLocale("zh-TW")}>
                繁體中文
              </button>
              <button aria-pressed={locale === "en"} onClick={() => changeLocale("en")}>
                English
              </button>
            </div>
          </div>
          <div className="field">
            <span className="field-label">{t("nav.theme")}</span>
            <div className="theme-cards">
              {themes.map(({ id, icon: Icon, label }) => (
                <button key={id} className={`theme-card theme-${id}`} aria-pressed={theme === id} onClick={() => setTheme(id)}>
                  <span className="theme-card-preview" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span className="theme-card-label">
                    <Icon /> {label}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span className="field-label">{t("settings.newUi")}</span>
            <label className="switch">
              <input type="checkbox" checked={!!user?.newUi} onChange={(e) => void changeNewUi(e.target.checked)} />
              <span className="switch-track" />
              <span className="switch-label">{t("settings.newUiSwitch")}</span>
            </label>
            <p className="faint">{t("settings.newUiHint")}</p>
          </div>
        </div>
      </Section>

      <RetentionSection />

      <Section title={t("presets.title")} lede={t("presets.lede")}>
        <PresetManager />
      </Section>

      <Section title={t("settings.security")}>
        <form className="settings-form" onSubmit={changePassword}>
          <input type="text" autoComplete="username" value={user?.username ?? ""} readOnly hidden />
          <div className="grid-2 even">
            <div className="field">
              <label htmlFor="cur">{t("settings.currentPassword")}</label>
              <input id="cur" className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="new">{t("settings.newPassword")}</label>
              <input
                id="new"
                className="input"
                type="password"
                autoComplete="new-password"
                minLength={10}
                value={next}
                onChange={(e) => setNext(e.target.value)}
                onBlur={() => setLeftNew(true)}
                aria-invalid={newTooShort || undefined}
                aria-describedby={newTooShort ? "new-rule" : undefined}
              />
              {newTooShort && (
                <span id="new-rule" className="field-error">
                  {t("apiError.weakPassword")}
                </span>
              )}
            </div>
          </div>
          <div>
            <button className="btn btn-ink" disabled={busy || !current || next.length < 10}>
              {busy && <span className="spinner" />} {t("settings.changePassword")}
            </button>
          </div>
        </form>
      </Section>

      <Section title={t("settings.sessions")} lede={t("settings.sessionsLede")}>
        <ul className="session-list">
          {sessions.data?.sessions.map((s) => {
            const d = deviceLabel(s.userAgent);
            const Icon = d.mobile ? Smartphone : Laptop;
            return (
              <li key={s.id}>
                <span className="session-icon">
                  <Icon />
                </span>
                <div className="session-main">
                  <div className="session-name">
                    {d.label} {s.current && <span className="pill ok">{t("settings.thisDevice")}</span>}
                  </div>
                  <div className="faint mono" style={{ fontSize: "var(--step--2)" }}>
                    {s.ip ?? "–"} · {t("settings.lastActive", { when: relative(s.lastSeenAt, t, locale) })}
                  </div>
                </div>
                {!s.current && (
                  <button className="btn btn-sm btn-ghost" onClick={() => revoke(s.id)}>
                    <LogOut /> {t("settings.revoke")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {(sessions.data?.sessions.length ?? 0) > 1 && (
          <button className="btn btn-sm" onClick={revokeOthers} style={{ marginTop: 12 }}>
            {t("settings.revokeOthers")}
          </button>
        )}
      </Section>
    </div>
  );
}

/**
 * How long this person's recordings are kept after transcription: as long as
 * the site keeps them, or a shorter period (7 or 30 days). The transcript and
 * summaries are never deleted with them.
 */
function RetentionSection() {
  const { t } = useI18n();
  const toast = useToast();
  const { user, setUser, siteRetentionDays: site } = useAuth();
  const [busy, setBusy] = useState(false);
  const own = user?.mediaRetentionDays ?? null;
  // A choice no shorter than the site's is the same as the site's.
  const current = own != null && (site == null || own < site) ? own : null;
  const choices: (7 | 30 | null)[] = site == null ? [null, 30, 7] : site > 7 ? [null, 7] : [];

  const choose = async (days: 7 | 30 | null) => {
    if (days === current) return;
    setBusy(true);
    try {
      const { user: u } = await api.updateMe({ mediaRetentionDays: days });
      setUser(u);
      toast.show(t("common.saved"));
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const label = (d: 7 | 30 | null) =>
    d != null ? t("retention.days", { n: d }) : site == null ? t("retention.keep") : t("retention.siteDefault", { n: site });
  const effective = current ?? site;

  return (
    <Section title={t("retention.title")} lede={t("retention.lede")}>
      <div className="settings-form">
        {choices.length > 0 ? (
          <div className="field">
            <span className="field-label">{t("retention.label")}</span>
            <div className="segmented" role="group" aria-label={t("retention.label")}>
              {choices.map((d) => (
                <button key={String(d)} aria-pressed={current === d} disabled={busy} onClick={() => void choose(d)}>
                  {label(d)}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <p className="faint">
          {effective == null ? t("retention.hintKeep") : t("retention.hintDelete", { n: effective })}
          {site != null && choices.length > 0 ? ` ${t("retention.hintSite", { n: site })}` : ""}
        </p>
      </div>
    </Section>
  );
}

function TodoistSection() {
  const { t } = useI18n();
  const { user, setUser } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const connected = !!user?.todoistConnected;
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [savingProj, setSavingProj] = useState(false);

  const projects = useQuery({
    queryKey: ["todoist-projects"],
    queryFn: api.todoistProjects,
    enabled: connected,
    staleTime: 60_000,
  });

  const saveToken = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    try {
      const res = await api.saveTodoistToken(token.trim());
      setToken("");
      setEditing(false);
      if (user) setUser({ ...user, todoistConnected: true, todoistProjectId: res.projectId });
      await qc.invalidateQueries({ queryKey: ["todoist-projects"] });
      toast.show(t("todoist.connectedToast"));
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const changeProject = async (pid: string) => {
    const next = pid || null;
    setSavingProj(true);
    try {
      await api.updateTodoistSettings(next);
      if (user) setUser({ ...user, todoistProjectId: next });
      toast.show(t("common.saved"));
    } catch (err) {
      toast.error(err);
    } finally {
      setSavingProj(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await api.disconnectTodoist();
      if (user) setUser({ ...user, todoistConnected: false, todoistProjectId: null });
      qc.removeQueries({ queryKey: ["todoist-projects"] });
      toast.show(t("todoist.disconnected"));
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={t("todoist.sectionTitle")} lede={t("todoist.sectionLede")}>
      <div className="settings-form">
        <div className="settings-email-current">
          <span className={`pill ${connected ? "ok" : ""}`}>
            <ListTodo style={{ width: 13, height: 13 }} />
            {connected ? t("todoist.statusConnected") : t("todoist.statusDisconnected")}
          </span>
        </div>

        {connected && !editing ? (
          <>
            <div className="field">
              <label htmlFor="todoist-default-project">{t("todoist.defaultProject")}</label>
              <select
                id="todoist-default-project"
                className="select"
                value={user?.todoistProjectId ?? ""}
                disabled={savingProj}
                onChange={(e) => void changeProject(e.target.value)}
              >
                <option value="">{t("todoist.inbox")}</option>
                {(projects.data?.projects ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="settings-actions">
              <button type="button" className="btn" onClick={() => setEditing(true)}>
                {t("todoist.changeToken")}
              </button>
              <button type="button" className="btn btn-ghost danger" disabled={busy} onClick={() => void disconnect()}>
                {t("todoist.disconnect")}
              </button>
            </div>
          </>
        ) : (
          <form className="settings-form" onSubmit={saveToken}>
            <div className="field">
              <label htmlFor="todoist-token">{t("todoist.tokenLabel")}</label>
              <input
                id="todoist-token"
                type="password"
                className="input"
                placeholder={t("todoist.tokenPlaceholder")}
                value={token}
                maxLength={256}
                onChange={(e) => setToken(e.target.value)}
                required
              />
              <span className="field-hint">
                {t("todoist.tokenHint")}{" "}
                <a href="https://app.todoist.com/app/settings/integrations/developer" target="_blank" rel="noopener noreferrer">
                  Todoist Developer
                </a>
              </span>
            </div>
            <div className="settings-actions">
              {editing && (
                <button type="button" className="btn btn-ghost" onClick={() => { setEditing(false); setToken(""); }}>
                  {t("common.cancel")}
                </button>
              )}
              <button type="submit" className="btn btn-ink" disabled={busy || token.trim().length < 10}>
                {busy && <span className="spinner" />} {t("todoist.connect")}
              </button>
            </div>
          </form>
        )}
      </div>
    </Section>
  );
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />} {copied ? t("common.copied") : t("common.copy")}
    </button>
  );
}

function CopyableSnippet({ label, text }: { label: string; text: string }) {
  return (
    <div className="mcp-snippet">
      <div className="mcp-snippet-head">
        <span className="field-label">{label}</span>
        <CopyButton text={text} />
      </div>
      <pre className="mono asr-env" tabIndex={0}>
        {text}
      </pre>
    </div>
  );
}

/** Allow only clean HTTP/HTTPS MCP endpoints; fall back to current browser origin otherwise. */
function safeMcpEndpoint(raw: string | null | undefined): string {
  const fallback = `${window.location.origin}/mcp`;
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    if ((u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !u.search && !u.hash) {
      return u.toString();
    }
  } catch {
    /* ignore malformed or untrusted endpoint strings */
  }
  return fallback;
}

/** POSIX single-quote escaping so untrusted values cannot inject shell metacharacters. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function McpSection() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["mcp-tokens"], queryFn: api.mcpTokens });

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<McpTokenScope>("read");
  const [expiry, setExpiry] = useState<string>("90");
  const [busy, setBusy] = useState(false);
  const [createdToken, setCreatedToken] = useState<{ token: string; info: McpTokenInfo } | null>(null);

  const data = q.data;
  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const expiresInDays = expiry === "never" ? null : Number(expiry);
      const res = await api.createMcpToken({ name: name.trim(), scope, expiresInDays });
      setCreating(false);
      setName("");
      setScope("read");
      setExpiry("90");
      setCreatedToken(res);
      await qc.invalidateQueries({ queryKey: ["mcp-tokens"] });
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (tok: McpTokenInfo) => {
    const ok = await confirm({
      title: t("mcp.revokeTitle", { name: tok.name }),
      body: t("mcp.revokeBody"),
      confirmLabel: t("mcp.revokeBtn"),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.revokeMcpToken(tok.id);
      toast.show(t("mcp.revokedToast"));
      await qc.invalidateQueries({ queryKey: ["mcp-tokens"] });
    } catch (err) {
      toast.error(err);
    }
  };

  const mbUsed = data ? (data.usageToday.bytesOut / (1024 * 1024)).toFixed(2) : "0";
  const endpoint = safeMcpEndpoint(data?.endpoint);

  return (
    <Section title={t("mcp.sectionTitle")} lede={t("mcp.sectionLede")}>
      <div className="settings-form">
        {data && !data.enabled && (
          <div className="callout warn" role="status">
            <Bot />
            <div>{t("mcp.disabledSite")}</div>
          </div>
        )}

        <div className="field">
          <span className="field-label">{t("mcp.endpointLabel")}</span>
          <div className="mcp-endpoint-row">
            <code className="mono">{endpoint}</code>
          </div>
          {data && (
            <>
              <span className="field-hint">
                {t("mcp.limitsSummary", {
                  rpm: data.limits.requestsPerMinute,
                  rph: data.limits.requestsPerHour,
                  rpd: data.limits.requestsPerDay,
                  mb: data.limits.maxBytesPerDayMb,
                  conc: data.limits.maxConcurrentPerUser,
                })}
              </span>
              <span className="field-hint mono">
                {t("mcp.usageToday", {
                  req: data.usageToday.requests,
                  rpd: data.limits.requestsPerDay,
                  mb: mbUsed,
                  maxMb: data.limits.maxBytesPerDayMb,
                })}
              </span>
            </>
          )}
        </div>

        <div>
          <button
            type="button"
            className="btn btn-ink"
            disabled={data ? data.tokens.filter((x) => !x.expired).length >= data.maxTokens : false}
            onClick={() => setCreating(true)}
          >
            <Plus /> {t("mcp.createBtn")}
          </button>
        </div>

        {data && data.tokens.length === 0 ? (
          <p className="faint" style={{ margin: 0 }}>
            {t("mcp.noTokens")}
          </p>
        ) : (
          <ul className="session-list">
            {data?.tokens.map((tok) => (
              <li key={tok.id}>
                <span className="session-icon">
                  <KeyRound />
                </span>
                <div className="session-main">
                  <div className="session-name">
                    {tok.name}{" "}
                    <span className="mono faint" style={{ fontSize: "var(--step--2)" }}>
                      {tok.tokenPrefix}…
                    </span>{" "}
                    <span className={`pill ${tok.scope === "read_write" ? "accent" : ""}`}>
                      {tok.scope === "read_write" ? t("mcp.scopeReadWrite") : t("mcp.scopeRead")}
                    </span>
                    {tok.expired && <span className="pill danger">{t("mcp.expired")}</span>}
                  </div>
                  <div className="faint mono" style={{ fontSize: "var(--step--2)" }}>
                    {tok.lastUsedAt
                      ? t("mcp.lastUsed", { when: relative(tok.lastUsedAt, t, locale), ip: tok.lastIp ?? "–" })
                      : t("mcp.neverUsed")}
                    {tok.expiresAt && ` · ${t("mcp.expiresAt", { when: until(tok.expiresAt, locale) })}`}
                  </div>
                </div>
                <button type="button" className="btn btn-sm btn-ghost danger" onClick={() => void revoke(tok)}>
                  <Trash2 /> {t("mcp.revokeBtn")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {creating && (
        <Modal
          title={t("mcp.createTitle")}
          onClose={() => setCreating(false)}
          footer={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setCreating(false)}>
                {t("common.cancel")}
              </button>
              <button type="submit" form="mcp-create-form" className="btn btn-primary" disabled={busy || !name.trim()}>
                {busy && <span className="spinner" />} {t("common.create")}
              </button>
            </>
          }
        >
          <form id="mcp-create-form" className="settings-form" onSubmit={create}>
            <div className="field">
              <label htmlFor="mcp-token-name">{t("mcp.tokenName")}</label>
              <input
                id="mcp-token-name"
                className="input"
                maxLength={80}
                placeholder={t("mcp.tokenNamePlaceholder")}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                autoFocus
              />
            </div>
            <div className="field">
              <span className="field-label">{t("mcp.scopeLabel")}</span>
              <div className="mcp-scope-choices">
                <label className="mcp-scope-option">
                  <input type="radio" name="mcp-scope" checked={scope === "read"} onChange={() => setScope("read")} />
                  <div>
                    <strong>{t("mcp.scopeRead")}</strong>
                    <p className="faint">{t("mcp.scopeReadDesc")}</p>
                  </div>
                </label>
                <label className="mcp-scope-option">
                  <input type="radio" name="mcp-scope" checked={scope === "read_write"} onChange={() => setScope("read_write")} />
                  <div>
                    <strong>{t("mcp.scopeReadWrite")}</strong>
                    <p className="faint">{t("mcp.scopeReadWriteDesc")}</p>
                  </div>
                </label>
              </div>
            </div>
            <div className="field">
              <label htmlFor="mcp-expiry">{t("mcp.expiryLabel")}</label>
              <select id="mcp-expiry" className="select" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                <option value="30">{t("mcp.exp30")}</option>
                <option value="90">{t("mcp.exp90")}</option>
                <option value="365">{t("mcp.exp365")}</option>
                <option value="never">{t("mcp.expNever")}</option>
              </select>
            </div>
          </form>
        </Modal>
      )}

      {createdToken && (
        <Modal
          wide
          title={t("mcp.createdTitle")}
          onClose={() => setCreatedToken(null)}
          footer={
            <button type="button" className="btn btn-primary" onClick={() => setCreatedToken(null)}>
              {t("common.close")}
            </button>
          }
        >
          <div className="mcp-created-body">
            <div className="callout warn">
              <KeyRound />
              <div>{t("mcp.createdOnce")}</div>
            </div>
            <div className="copy-field">
              <code className="mono">{createdToken.token}</code>
              <CopyButton text={createdToken.token} />
            </div>
            <CopyableSnippet
              label={t("mcp.snippetClaude")}
              text={`claude mcp add --transport http meetingminutes ${shQuote(endpoint)} --header ${shQuote(`Authorization: Bearer ${createdToken.token}`)}`}
            />
            <CopyableSnippet
              label={t("mcp.snippetJson")}
              text={JSON.stringify(
                {
                  mcpServers: {
                    meetingminutes: {
                      type: "http",
                      url: endpoint,
                      headers: { Authorization: `Bearer ${createdToken.token}` },
                    },
                  },
                },
                null,
                2,
              )}
            />
          </div>
        </Modal>
      )}
    </Section>
  );
}
