import { RotateCcw } from "lucide-react";
import { Children, useEffect, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link, useLocation, useNavigate } from "react-router";
import { api } from "../api/client";
import { Modal } from "../components/Modal";
import { PublicHeader } from "../components/PublicHeader";
import { SellerLine } from "../components/Seller";
import { useToast } from "../components/Toast";
import { ZoomImage } from "../components/ZoomImage";
import enText from "../help/en.md?raw";
import { fillHelp, headingAnchor, parseHelp } from "../help/parse";
import shots from "../help/shots.json";
import zhText from "../help/zh-TW.md?raw";
import { useI18n, type TKey } from "../i18n";
import { useAuth } from "../lib/auth";
import { useForceNewUi } from "../lib/newUi";

const TEXT = { "zh-TW": zhText, en: enText };
type Shot = { src: string; alt: string; width?: number; height?: number };

/** The text of a heading written as plain text (the help's headings are; any markup inside one is left out). */
function plain(children: ReactNode): string {
  return Children.toArray(children)
    .map((c) => (typeof c === "string" || typeof c === "number" ? String(c) : ""))
    .join("");
}

/**
 * How to use the site, with pictures of it: open to anyone, signed in or not,
 * in the reader's language. The text is Markdown (src/help), its pictures are
 * taken from the app with sample data by `bun run helpshots`.
 */
export function HelpPage() {
  // The landing page's look, like the price list and the terms beside it.
  useForceNewUi();
  const { t, locale } = useI18n();
  const { user, setUser, helpContact } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const { hash } = useLocation();
  const [zoomed, setZoomed] = useState<Shot | null>(null);

  // The plans are of no use to someone who never pays; a visitor may be about to.
  const pays = !user || user.billing === "prepaid";
  const sections = useMemo(
    () => parseHelp(fillHelp(TEXT[locale], (key) => t(key as TKey))).filter((s) => s.only !== "prepaid" || pays),
    [locale, t, pays],
  );

  // An address with an anchor (a link from the guide) opens at that part, once the text is there.
  useEffect(() => {
    if (!hash) return;
    let id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      /* not an encoded anchor (a stray %): looked up as written */
    }
    document.getElementById(id)?.scrollIntoView();
  }, [hash, sections]);

  const components = useMemo<Components>(() => {
    const dims = (shots as Record<string, Record<string, number[]>>)[locale] ?? {};
    return {
      h3: ({ children }) => {
        const [text, id] = headingAnchor(plain(children));
        return <h3 id={id ?? undefined}>{text}</h3>;
      },
      // A picture of the app: it stands alone in its paragraph, which becomes the figure.
      p: ({ children, node }) => {
        const only = node?.children.length === 1 ? node.children[0] : null;
        if (only?.type === "element" && only.tagName === "img") return <>{children}</>;
        return <p>{children}</p>;
      },
      img: ({ src, alt }) => {
        const name = String(src ?? "").replace(/\.webp$/, "");
        const [width, height] = dims[name] ?? [];
        const shot: Shot = { src: `/help-shots/${locale}/${name}.webp`, alt: alt ?? "", width, height };
        return (
          // Taken at twice its size: never shown larger than it was on the screen.
          <figure className="help-shot" style={width ? { maxWidth: width / 2 } : undefined}>
            <button type="button" onClick={() => setZoomed(shot)} aria-label={`${t("help.zoom")}: ${shot.alt}`}>
              <img src={shot.src} alt={shot.alt} width={width} height={height} loading="lazy" decoding="async" />
            </button>
          </figure>
        );
      },
      a: ({ href, children }) =>
        href?.startsWith("/") ? (
          <Link to={href}>{children}</Link>
        ) : (
          <a href={href} {...(href?.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
            {children}
          </a>
        ),
    };
  }, [locale, t]);

  const restart = async () => {
    try {
      const { user: u } = await api.updateMe({ guide: { done: false, seen: [] } });
      setUser(u);
      toast.show(t("help.guideRestarted"));
      navigate("/");
    } catch (err) {
      toast.error(err);
    }
  };

  return (
    <div className="terms-page help-page">
      <PublicHeader back={{ to: "/", label: t("pricing.backToApp") }} />
      <main className="terms-body help-body">
        <header className="help-head">
          <h1 className="pricing-title">{t("help.title")}</h1>
          <p className="pricing-intro">{t("help.intro")}</p>
        </header>
        <div className="help-layout">
          <nav className="help-toc" aria-label={t("help.contents")}>
            <h2>{t("help.contents")}</h2>
            <ol>
              {sections.map((s) => (
                <li key={s.id}>
                  <a href={`#${s.id}`}>{s.title}</a>
                </li>
              ))}
              {user && (
                <li>
                  <a href="#guide">{t("help.guideTitle")}</a>
                </li>
              )}
            </ol>
          </nav>
          <div className="help-text">
            {sections.map((s) => (
              <section key={s.id} className="help-section prose" aria-labelledby={s.id}>
                <h2 id={s.id}>{s.title}</h2>
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
                  {s.body}
                </ReactMarkdown>
              </section>
            ))}
            {user && (
              <section className="help-section help-guide" aria-labelledby="guide">
                <h2 id="guide">{t("help.guideTitle")}</h2>
                <p>{t("help.guideBody")}</p>
                <button type="button" className="btn" onClick={() => void restart()}>
                  <RotateCcw /> {t("help.guideRestart")}
                </button>
              </section>
            )}
            {helpContact && (
              <section className="help-section" aria-labelledby="contact">
                <h2 id="contact">{t("help.contactTitle")}</h2>
                <p>{t("help.contactBody", { contact: helpContact })}</p>
              </section>
            )}
            <SellerLine className="terms-seller" />
          </div>
        </div>
      </main>
      {zoomed && (
        <Modal full title={zoomed.alt} onClose={() => setZoomed(null)}>
          <div className="slide-viewer">
            <ZoomImage src={zoomed.src} alt={zoomed.alt} width={zoomed.width} height={zoomed.height} />
          </div>
        </Modal>
      )}
    </div>
  );
}
