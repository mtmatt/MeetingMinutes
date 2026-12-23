import { AudioLines, BarChart3, ChevronDown, CircleHelp, FolderKanban, Megaphone, Clock, Coins, FileText, Languages, Library, LogOut, Mic, Monitor, Moon, Plus, Settings, Shield, Sun, Upload, BookA } from "lucide-react";
import { NavLink, useNavigate } from "react-router";
import { api } from "../api/client";
import { useAnnouncements } from "../lib/announcements";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";
import { initials } from "../lib/format";
import { useBilling, useAmount } from "../lib/billing";
import { useTheme, type ThemePref } from "../lib/theme";
import { usePageContext } from "../lib/pageContext";
import { Menu } from "./Menu";
import { Wordmark } from "./Seal";

export function Masthead() {
  const { t, locale, setLocale } = useI18n();
  const amount = useAmount();
  const { user, setUser } = useAuth();
  const [theme, setTheme] = useTheme();
  const navigate = useNavigate();
  const context = usePageContext();
  const prepaid = user?.billing === "prepaid";
  const billing = useBilling(prepaid);
  const available = billing.data?.available ?? null;
  const announcements = useAnnouncements(!!user);
  const unseen = announcements.data?.unseen ?? 0;

  const switchLocale = async (l: "en" | "zh-TW") => {
    setLocale(l);
    try {
      const { user: u } = await api.updateMe({ locale: l });
      setUser(u);
    } catch {
      /* local preference still applies */
    }
  };

  const signOut = async () => {
    await api.logout().catch(() => undefined);
    setUser(null);
    navigate("/login");
  };

  const themes: { id: ThemePref; icon: typeof Sun; label: string }[] = [
    { id: "system", icon: Monitor, label: t("theme.system") },
    { id: "light", icon: Sun, label: t("theme.light") },
    { id: "dark", icon: Moon, label: t("theme.dark") },
  ];

  return (
    <header className="masthead">
      <div className="masthead-inner">
        <NavLink to="/" className="masthead-brand">
          <Wordmark />
        </NavLink>
        <nav className="masthead-nav">
          <NavLink to="/" end>
            {t("nav.library")}
          </NavLink>
          <NavLink to="/series">{t("nav.series")}</NavLink>
          <NavLink to="/templates">{t("nav.templates")}</NavLink>
          <NavLink to="/glossaries">{t("nav.glossaries")}</NavLink>
          <NavLink to="/voices">{t("nav.voices")}</NavLink>
          {user?.role === "admin" && <NavLink to="/admin">{t("nav.admin")}</NavLink>}
        </nav>
        {context && (
          <button className="masthead-context" onClick={context.onClick} title={context.title}>
            <span className="masthead-context-title">{context.title}</span>
            {context.subtitle && <span className="masthead-context-sub">{context.subtitle}</span>}
          </button>
        )}
        <div className="masthead-actions">
          {prepaid && available != null && (
            <NavLink
              to="/billing"
              // Low: less than ten minutes of recording.
              className={`masthead-credits ${available < 10 * 1000 * (billing.data?.rates.perMinute || 1) ? "is-low" : ""}`}
              title={t("billing.mastheadTitle")}
              aria-label={t("billing.mastheadLabel", { points: amount(available) })}
            >
              <Clock />
              <span>{amount(available)}</span>
            </NavLink>
          )}
          <Menu
            trigger={({ toggle, open }) => (
              <button className="btn btn-primary btn-sm masthead-new" onClick={toggle} aria-expanded={open} aria-haspopup="menu" aria-label={t("nav.add")}>
                <Plus />
                <span>{t("nav.add")}</span>
                <ChevronDown className="chev-sm" />
              </button>
            )}
          >
            {(close) => (
              <>
                <NavLink className="menu-item menu-item-rich" to="/new" onClick={close}>
                  <Upload />
                  <span>
                    <span className="menu-item-title">{t("nav.addUpload")}</span>
                    <span className="menu-item-desc">{t("nav.addUploadDesc")}</span>
                  </span>
                </NavLink>
                <NavLink className="menu-item menu-item-rich" to="/new?mode=record" onClick={close}>
                  <Mic />
                  <span>
                    <span className="menu-item-title">{t("nav.addRecord")}</span>
                    <span className="menu-item-desc">{t("nav.addRecordDesc")}</span>
                  </span>
                </NavLink>
              </>
            )}
          </Menu>
          <Menu
            trigger={({ toggle, open }) => (
              <button className="user-chip" onClick={toggle} aria-expanded={open} aria-haspopup="menu">
                <span className="avatar" style={{ ["--size" as string]: "28px" }}>
                  {initials(user?.displayName ?? "?")}
                  {unseen > 0 && <span className="avatar-dot" aria-label={t("announce.unseenN", { n: unseen })} />}
                </span>
                <span className="user-chip-name">{user?.displayName}</span>
                <ChevronDown className="chev" />
              </button>
            )}
          >
            {(close) => (
              <>
                <div className="menu-label">
                  <div style={{ fontWeight: 600 }}>{user?.displayName}</div>
                  <div className="faint mono" style={{ fontSize: "var(--step--2)" }}>
                    @{user?.username}
                  </div>
                </div>
                <div className="menu-sep" />
                <div className="mobile-only">
                  <NavLink className="menu-item" to="/" end onClick={close}>
                    <Library /> {t("nav.library")}
                  </NavLink>
                  <NavLink className="menu-item" to="/series" onClick={close}>
                    <FolderKanban /> {t("nav.series")}
                  </NavLink>
                  <NavLink className="menu-item" to="/templates" onClick={close}>
                    <FileText /> {t("nav.templates")}
                  </NavLink>
                  <NavLink className="menu-item" to="/glossaries" onClick={close}>
                    <BookA /> {t("nav.glossaries")}
                  </NavLink>
                  <NavLink className="menu-item" to="/voices" onClick={close}>
                    <AudioLines /> {t("nav.voices")}
                  </NavLink>
                  <div className="menu-sep" />
                </div>
                <div className="menu-label smallcaps">{t("nav.theme")}</div>
                <div className="menu-row">
                  {themes.map(({ id, icon: Icon, label }) => (
                    <button key={id} className="menu-chip" role="menuitemradio" aria-checked={theme === id} onClick={() => setTheme(id)} title={label}>
                      <Icon />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <div className="menu-label smallcaps">
                  <Languages style={{ width: 12, height: 12, display: "inline", verticalAlign: "-1px" }} /> {t("nav.language")}
                </div>
                <div className="menu-row">
                  <button className="menu-chip" role="menuitemradio" aria-checked={locale === "zh-TW"} onClick={() => switchLocale("zh-TW")}>
                    繁體中文
                  </button>
                  <button className="menu-chip" role="menuitemradio" aria-checked={locale === "en"} onClick={() => switchLocale("en")}>
                    English
                  </button>
                </div>
                <div className="menu-sep" />
                <NavLink className="menu-item" to="/settings" onClick={close}>
                  <Settings /> {t("nav.settings")}
                </NavLink>
                <NavLink className="menu-item" to="/announcements" onClick={close}>
                  <Megaphone /> {t("nav.announcements")}
                  {unseen > 0 && <span className="menu-count">{unseen}</span>}
                </NavLink>
                <NavLink className="menu-item" to="/usage" onClick={close}>
                  <BarChart3 /> {t("nav.usage")}
                </NavLink>
                {prepaid && (
                  <NavLink className="menu-item" to="/billing" onClick={close}>
                    <Coins /> {t("nav.billing")}
                  </NavLink>
                )}
                {user?.role === "admin" && (
                  <NavLink className="menu-item" to="/admin" onClick={close}>
                    <Shield /> {t("nav.admin")}
                  </NavLink>
                )}
                <NavLink className="menu-item" to="/help" onClick={close}>
                  <CircleHelp /> {t("help.nav")}
                </NavLink>
                <button className="menu-item" onClick={signOut}>
                  <LogOut /> {t("nav.signOut")}
                </button>
              </>
            )}
          </Menu>
        </div>
      </div>
    </header>
  );
}
