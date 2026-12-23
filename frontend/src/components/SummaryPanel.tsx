import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Coins, ChevronDown, ClipboardCopy, Copy, ExternalLink, FileText, ListTodo, MoreHorizontal, Pencil, RefreshCw, ScrollText, Sparkles, Square, Trash2, Users, FileImage } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../api/client";
import type { MeetingDetail, Summary, SummaryRequest } from "../api/types";
import { useI18n, type TKey } from "../i18n";
import { useAuth } from "../lib/auth";
import { clock, relative } from "../lib/format";
import { useAmount } from "../lib/billing";
import { usePlayer } from "../lib/player";
import { copyRichText, exportToGoogleDocs, GoogleDocsError, loadGoogleSignIn, NEW_GOOGLE_DOC, summaryDocument, type GoogleDocsFailure } from "../lib/googleDocs";
import { downloadText, linkTimestamps, safeFileName, summaryMarkdown, type SummaryExport } from "../lib/summaryExport";
import { printAsPdf } from "../lib/printPdf";
import { SlideViewer, slideUrl } from "./MeetingSlides";
import { MermaidDiagram, MathRichText } from "./RichMarkdown";
import { segmentAt } from "./Player";
import { Menu } from "./Menu";
import { Modal, useConfirm } from "./Modal";
import { DataFlowNote, SummaryComposer, defaultOutputLanguage, normalizeRequest, templateName, useTemplates } from "./SummaryComposer";
import { TodoistImportModal } from "./TodoistModal";
import { useToast } from "./Toast";
import { useSummaryEngine } from "../lib/summaryEngine";

/**
 * A clickable [hh:mm:ss]. Hovering or focusing it shows who spoke at that
 * moment and what they said, so a summary claim can be checked in place.
 */
function TsLink({ sec, meeting, children }: { sec: number; meeting: MeetingDetail; children: ReactNode }) {
  const { t } = useI18n();
  const { seek } = usePlayer();
  const segs = meeting.segments;
  let idx = segmentAt(segs, sec);
  if (idx < 0) idx = segs.findIndex((s) => s.start >= sec - 1);
  const quote = idx >= 0 ? segs.slice(idx, idx + 2) : [];
  const speaker = (key: string | null) => (key ? meeting.speakers.find((s) => s.key === key) : undefined);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<{ above: boolean; dx: number }>({ above: false, dx: 0 });
  // Open the quote where it fits inside what is actually visible: the summary
  // column scrolls (and clips), and the player bar covers the bottom.
  const measure = () => {
    const wrap = wrapRef.current;
    const pop = wrap?.querySelector<HTMLElement>(".ts-quote");
    if (!wrap || !pop) return;
    const link = wrap.getBoundingClientRect();
    let top = 0;
    let bottom = window.innerHeight;
    let left = 0;
    let right = window.innerWidth;
    for (let el = wrap.parentElement; el && el !== document.body; el = el.parentElement) {
      const o = getComputedStyle(el);
      if (/(auto|scroll|hidden)/.test(o.overflowY + o.overflowX)) {
        const r = el.getBoundingClientRect();
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
        left = Math.max(left, r.left);
        right = Math.min(right, r.right);
        break;
      }
    }
    const player = document.querySelector<HTMLElement>(".player");
    if (player) bottom = Math.min(bottom, player.getBoundingClientRect().top);
    const header = document.querySelector<HTMLElement>(".masthead");
    if (header) top = Math.max(top, header.getBoundingClientRect().bottom);
    // Hidden until hover, so fall back to typical sizes on the first measure.
    const h = pop.offsetHeight || 200;
    const w = pop.offsetWidth || Math.min(380, window.innerWidth * 0.8);
    const above = bottom - link.bottom < h + 12 && link.top - top > bottom - link.bottom;
    const dx = Math.min(0, right - 8 - (link.left + w)) + Math.max(0, left + 8 - link.left);
    setPlace({ above, dx: Math.round(dx) });
    // Measured before the popover was laid out: measure again with its real size.
    if (!pop.offsetHeight) requestAnimationFrame(measure);
  };
  return (
    <span className="ts-wrap" ref={wrapRef} onMouseEnter={measure} onFocus={measure}>
      <button className="ts-link mono" onClick={() => seek(sec, true)} aria-describedby={quote.length ? `ts-${sec}` : undefined}>
        {children}
      </button>
      {quote.length > 0 && (
        <span
          className={`ts-quote ${place.above ? "above" : ""}`}
          role="tooltip"
          id={`ts-${sec}`}
          style={{ "--dx": `${place.dx}px` } as CSSProperties}
        >
          <span className="ts-quote-head">{t("summary.quoteHead", { t: clock(sec, true) })}</span>
          {quote.map((q) => {
            const sp = speaker(q.speaker);
            return (
              <span key={q.id} className="ts-quote-line">
                <span className="ts-quote-who" style={{ color: `color-mix(in oklab, var(--spk-${(sp?.color ?? 8) % 10}) var(--spk-text), var(--ink))` }}>
                  {sp?.name ?? t("meeting.speaker")} <span className="mono faint">{clock(q.start)}</span>
                </span>
                <span className="ts-quote-text">{q.text}</span>
              </span>
            );
          })}
        </span>
      )}
    </span>
  );
}

/** A slide the summary shows, where it shows it: click to see it large (and the others). */
function SummarySlide({ meeting, index, alt }: { meeting: MeetingDetail; index: number; alt: string }) {
  const { t } = useI18n();
  const [viewing, setViewing] = useState<number | null>(null);
  const slide = meeting.slides![index]!;
  const long = (meeting.durationSec ?? 0) >= 3600;
  return (
    <span className="summary-slide">
      <button type="button" className="summary-slide-img" onClick={() => setViewing(index)} aria-label={t("slides.open", { n: index + 1 })}>
        <img src={slideUrl(meeting.id, slide.id)} alt={alt || t("slides.thumbAlt", { t: clock(slide.at, long) })} width={slide.width} height={slide.height} loading="lazy" decoding="async" />
      </button>
      <span className="summary-slide-caption">
        <TsLink sec={slide.at} meeting={meeting}>
          {clock(slide.at, long)}
        </TsLink>
        {alt && <span>{alt}</span>}
      </span>
      {viewing != null && <SlideViewer meeting={meeting} index={viewing} onIndex={setViewing} onClose={() => setViewing(null)} />}
    </span>
  );
}

function Markdown({ content, meeting }: { content: string; meeting: MeetingDetail }) {
  const { duration, seek } = usePlayer();
  // The player context changes several times a second during playback. Build
  // the tree only when the text changes, so timestamp links are not remounted
  // on every tick (which would drop keyboard focus and an open quote preview).
  return useMemo(
    () => (
      <div className="prose">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a({ href, children }) {
              if (href?.startsWith("#t=")) {
                return (
                  <TsLink sec={Number(href.slice(3))} meeting={meeting}>
                    {children}
                  </TsLink>
                );
              }
              return (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              );
            },
            table({ children }) {
              return (
                <div className="prose-table" tabIndex={0}>
                  <table>{children}</table>
                </div>
              );
            },
            pre({ children }) {
              // Unwrap mermaid code blocks so MermaidDiagram renders as its own card rather than inside <pre>
              const child = Array.isArray(children) ? children[0] : children;
              if (
                child &&
                typeof child === "object" &&
                "props" in child &&
                typeof (child as { props?: { className?: string } }).props?.className === "string" &&
                (child as { props: { className: string } }).props.className.includes("language-mermaid")
              ) {
                return <>{children}</>;
              }
              return <pre>{children}</pre>;
            },
            code({ className, children, ...rest }) {
              if (typeof className === "string" && className.includes("language-mermaid")) {
                const raw = String(children).replace(/\n$/, "");
                return <MermaidDiagram code={raw} onSeek={(sec) => seek(sec, true)} />;
              }
              return (
                <code className={className} {...rest}>
                  {children}
                </code>
              );
            },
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
            // A slide the summary shows; a picture from anywhere else is not loaded, its description is kept.
            img({ src, alt }) {
              const id = typeof src === "string" && src.startsWith("slide:") ? src.slice(6) : null;
              const index = id ? (meeting.slides ?? []).findIndex((x) => x.id === id) : -1;
              if (index >= 0) return <SummarySlide meeting={meeting} index={index} alt={alt ?? ""} />;
              return alt ? <span>{alt}</span> : null;
            },
          }}
          urlTransform={(url) => (url.startsWith("slide:") ? url : defaultUrlTransform(url))}
        >
          {linkTimestamps(content, duration)}
        </ReactMarkdown>
      </div>
    ),
    [content, duration, meeting, seek],
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <span className="mono">{clock((now - since) / 1000)}</span>;
}

/**
 * Speakers renamed after this summary was written whose names it could not
 * update by itself: a one-character name (replacing it could change unrelated
 * text) or a name another speaker also has (replacing would merge two people).
 * The person decides: replace anyway, where that is possible, or keep the text.
 */
function StaleNames({ summary, meeting }: { summary: Summary; meeting: MeetingDetail }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const stale = meeting.speakers.flatMap((sp) => {
    const written = summary.speakerNames?.[sp.key];
    if (written === undefined || written === sp.name) return [];
    const shared = meeting.speakers.some((o) => o.key !== sp.key && o.name === sp.name);
    return [{ key: sp.key, from: written, to: sp.name, shared }];
  });
  if (!stale.length) return null;

  const resolve = async (action: "replace" | "keep", keys: string[]) => {
    setBusy(true);
    try {
      await api.resolveSummaryNames(meeting.id, summary.id, action, keys);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="callout warn stale-names" role="status">
      <Users />
      <div className="stale-names-main">
        <strong>{t("summary.staleNamesTitle")}</strong>
        <ul>
          {stale.map((n) => (
            <li key={n.key}>
              <span className="stale-names-pair">{t("summary.staleNamesPair", { from: n.from, to: n.to })}</span>
              <span className="stale-names-why">{n.shared ? t("summary.staleNamesShared", { to: n.to }) : t("summary.staleNamesShort", { from: n.from })}</span>
              <span className="stale-names-actions">
                {!n.shared && (
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => resolve("replace", [n.key])}>
                    {t("summary.staleNamesReplace")}
                  </button>
                )}
                <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => resolve("keep", [n.key])}>
                  {t("summary.staleNamesKeep")}
                </button>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function Writing({ summary, onCancel }: { summary: Summary; onCancel: () => void }) {
  const { t } = useI18n();
  const engine = useSummaryEngine();
  const running = summary.status === "running";
  return (
    <div className="writing">
      <div className="writing-head">
        <span className="writing-pen">
          <Sparkles />
        </span>
        <div>
          <div className="writing-title">{running ? t("summary.running", { engine: engine.name }) : t("summary.queued")}</div>
          {running && summary.startedAt && (
            <div className="faint" style={{ fontSize: "var(--step--1)" }}>
              <Elapsed since={summary.startedAt} />
            </div>
          )}
        </div>
        <button className="btn btn-sm btn-ghost" onClick={onCancel} style={{ marginLeft: "auto" }}>
          <Square /> {t("summary.cancel")}
        </button>
      </div>
      <div className="writing-lines" aria-hidden="true">
        {[92, 78, 85, 40, 88, 70, 60].map((w, i) => (
          <div key={i} className="skeleton" style={{ width: `${w}%`, animationDelay: `${i * 120}ms` }} />
        ))}
      </div>
    </div>
  );
}


/** Prepaid accounts: what the summary will probably cost, against what is left. */
function SummaryCost({ meetingId, prompt, slides }: { meetingId: string; prompt: string; slides: boolean }) {
  const { t, locale } = useI18n();
  const amount = useAmount();
  const { user } = useAuth();
  const prepaid = user?.billing === "prepaid";
  const [debounced, setDebounced] = useState(prompt);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(prompt), 400);
    return () => clearTimeout(id);
  }, [prompt]);
  const { data } = useQuery({
    queryKey: ["summary-estimate", meetingId, debounced, slides],
    queryFn: () => api.summaryEstimate(meetingId, debounced, slides),
    enabled: prepaid && !!debounced.trim(),
    staleTime: 60_000,
  });
  if (!prepaid || data?.credits == null) return null;
  if (data.credits === 0) return <p className="composer-cost faint">{t("summary.costFree")}</p>;
  const short = data.available != null && data.credits > data.available;
  return (
    <p className={`composer-cost ${short ? "is-short" : "faint"}`}>
      <Coins />
      {short
        ? t("summary.costShort", { cost: amount(data.credits), have: amount(data.available ?? 0) })
        : t("summary.cost", { cost: amount(data.credits), have: amount(data.available ?? 0) })}
      {short && (
        <a href="/billing" target="_blank" rel="noopener">
          {t("upload.buyMinutes")}
        </a>
      )}
    </p>
  );
}

export function Composer({ meeting, onClose, initial }: { meeting: MeetingDetail; onClose: () => void; initial?: SummaryRequest }) {
  const engine = useSummaryEngine();
  const { t, locale } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const [value, setValue] = useState<SummaryRequest>(
    initial ??
      (meeting.autoSummary
        ? { ...meeting.autoSummary, prompt: meeting.autoSummary.templateId ? "" : meeting.autoSummary.prompt }
        : { templateId: "builtin-minutes", prompt: "", outputLanguage: defaultOutputLanguage(locale) }),
  );
  const [busy, setBusy] = useState(false);
  const { data: templates } = useTemplates();
  const slideCount = meeting.slides?.length ?? 0;
  const canReadSlides = !!engine.info?.vision;
  // Unless turned off, a summary of a meeting with slides reads them too.
  const withSlides = canReadSlides && slideCount > 0 && value.slides !== false;
  const submit = async () => {
    setBusy(true);
    try {
      await api.createSummary(meeting.id, { ...normalizeRequest(value, templates?.templates ?? []), slides: withSlides });
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      onClose();
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };
  return (
    <Modal
      wide
      title={meeting.summaries.length ? t("summary.regenerate") : t("summary.generate")}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary" onClick={submit} disabled={busy || !value.prompt.trim()}>
            {busy ? <span className="spinner" /> : <Sparkles />} {t("summary.generate")}
          </button>
        </>
      }
    >
      <p className="composer-note">{t(meeting.summaries.length ? "summary.regenerateNote" : "summary.firstNote", { engine: engine.name })}</p>
      <SummaryComposer value={value} onChange={setValue} />
      {slideCount > 0 && (
        <div className="field composer-slides">
          <label className="switch">
            <input type="checkbox" checked={withSlides} disabled={!canReadSlides} onChange={(e) => setValue({ ...value, slides: e.target.checked })} />
            <span className="switch-track" />
            <span className="switch-label">{t("slides.composerSwitch", { n: slideCount })}</span>
          </label>
          <span className="field-hint">{canReadSlides ? t("slides.composerHint") : t("slides.composerNoVision")}</span>
        </div>
      )}
      <SummaryCost meetingId={meeting.id} prompt={normalizeRequest(value, templates?.templates ?? []).prompt} slides={withSlides} />
      <DataFlowNote />
    </Modal>
  );
}

/**
 * Which summary version is on screen. Owned by the meeting page so its Export
 * menu and the summary panel always act on the same version.
 */
export function useSummarySelection(summaries: Summary[]) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Follow the newest version when one is added.
  const newestId = summaries[0]?.id ?? null;
  useEffect(() => {
    setSelectedId(newestId);
  }, [newestId]);
  const current = summaries.find((s) => s.id === selectedId) ?? summaries[0] ?? null;
  return { current, select: setSelectedId };
}
export type SummarySelection = ReturnType<typeof useSummarySelection>;

/** Version numbers, display names and exports (Markdown, Google Docs) for a meeting's summaries. */
export function useSummaryInfo(meeting: MeetingDetail) {
  const { t, tMaybe, locale } = useI18n();
  const { googleClientId } = useAuth();
  const toast = useToast();
  const { data: tpl } = useTemplates();
  const summaries = meeting.summaries;
  const versionOf = (s: Summary) => summaries.length - summaries.indexOf(s);
  const labelOf = (s: Summary) => {
    const known = s.templateId ? tpl?.templates.find((x) => x.id === s.templateId) : undefined;
    if (known) return templateName(known, tMaybe);
    if (s.templateId?.startsWith("builtin-")) return tMaybe(`builtin.${s.templateId}.name`) ?? s.templateName ?? t("summary.custom");
    return s.templateName ?? t("summary.custom");
  };
  const exportOf = (s: Summary, withTranscript: boolean, speakerNames: boolean): SummaryExport => ({
    slideWord: t("slides.word"),
    meeting,
    summary: s,
    version: versionOf(s),
    templateLabel: labelOf(s),
    withTranscript,
    speakerNames,
    locale,
    transcriptHeading: t("meeting.transcript"),
  });
  /** "Weekly sync summary v2": the file or document name, without an extension. */
  const nameOf = (s: Summary, withTranscript: boolean) => {
    const kind = withTranscript ? t("summary.fileWithTranscript") : t("summary.fileSummary");
    const version = summaries.length > 1 ? ` v${versionOf(s)}` : "";
    return `${meeting.title} ${kind}${version}`;
  };
  // `speakerNames` off (the Export menu's switch): the file does not say who spoke.
  const exportMarkdown = (s: Summary, withTranscript: boolean, speakerNames: boolean) => {
    downloadText(`${safeFileName(nameOf(s, withTranscript))}.md`, summaryMarkdown(exportOf(s, withTranscript, speakerNames)));
  };
  /**
   * A new Google Doc in the person's Drive when the server has a Google client
   * ID; otherwise the formatted summary is copied for pasting into one. Called
   * straight from a click: it may open Google's sign-in window.
   */
  const exportGoogleDoc = (s: Summary, withTranscript: boolean, speakerNames: boolean) => {
    const x = exportOf(s, withTranscript, speakerNames);
    const doc = summaryDocument(x, t);
    const open = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
    if (!googleClientId) {
      copyRichText(doc.body, summaryMarkdown({ ...x, frontMatter: false })).then(
        () => toast.show(t("summary.googleDocsCopied"), { label: t("summary.googleDocsNew"), onClick: () => open(NEW_GOOGLE_DOC) }),
        () => toast.error(t("summary.googleDocsCopyFailed")),
      );
      return;
    }
    const name = nameOf(s, withTranscript);
    exportToGoogleDocs(googleClientId, name, doc.page, () => toast.show(t("summary.googleDocsCreating"))).then(
      (url) => toast.show(t("summary.googleDocsCreated", { name }), { label: t("summary.googleDocsOpen"), onClick: () => open(url) }),
      (e: unknown) => {
        const reason = e instanceof GoogleDocsError ? e.reason : "drive";
        if (reason === "canceled") return;
        const messages: Record<Exclude<GoogleDocsFailure, "canceled" | "drive">, TKey> = {
          popup_blocked: "summary.googleDocsPopupBlocked",
          denied: "summary.googleDocsDenied",
          unreachable: "summary.googleDocsUnreachable",
          expired: "summary.googleDocsExpired",
          drive_api_off: "summary.googleDocsApiOff",
        };
        toast.error(
          reason === "drive" ? t("summary.googleDocsFailed", { error: e instanceof Error ? e.message : String(e) }) : t(messages[reason]),
        );
      },
    );
  };
  /**
   * The summary and the transcript as one print-ready document, through the
   * browser's print dialog ("Save as PDF"): the slides the summary shows where
   * it shows them, and every slide in the transcript where it appeared.
   */
  const exportPdf = (s: Summary, speakerNames: boolean) => {
    const x: SummaryExport = { ...exportOf(s, true, speakerNames), slideImages: (id) => slideUrl(meeting.id, id) };
    printAsPdf(summaryDocument(x, t).body, nameOf(s, true)).catch((e: unknown) => toast.error(e));
  };
  return { versionOf, labelOf, exportMarkdown, exportGoogleDoc, exportPdf };
}

/** Export choices for one summary version, used by the page's Export menu. */
export function SummaryExportItems({
  onExport,
  onGoogleDoc,
  onPdf,
}: {
  onExport: (withTranscript: boolean) => void;
  onGoogleDoc: (withTranscript: boolean) => void;
  onPdf: () => void;
}) {
  const { t } = useI18n();
  const { googleClientId } = useAuth();
  // Ready before an item is clicked, so Google's sign-in window can open from the click.
  useEffect(() => {
    if (googleClientId) loadGoogleSignIn().catch(() => {});
  }, [googleClientId]);
  return (
    <>
      <button className="menu-item menu-item-rich" onClick={() => onExport(false)}>
        <FileText />
        <span>
          <span className="menu-item-title">{t("summary.exportSummaryOnly")}</span>
          <span className="menu-item-desc">{t("summary.exportSummaryOnlyDesc")}</span>
        </span>
        <span className="end mono">.md</span>
      </button>
      <button className="menu-item menu-item-rich" onClick={() => onExport(true)}>
        <ScrollText />
        <span>
          <span className="menu-item-title">{t("summary.exportWithTranscript")}</span>
          <span className="menu-item-desc">{t("summary.exportWithTranscriptDesc")}</span>
        </span>
        <span className="end mono">.md</span>
      </button>
      <div className="menu-sep" />
      <button className="menu-item menu-item-rich" onClick={onPdf}>
        <FileImage />
        <span>
          <span className="menu-item-title">{t("slides.pdfTitle")}</span>
          <span className="menu-item-desc">{t("slides.pdfNote")}</span>
        </span>
        <span className="end mono">.pdf</span>
      </button>
      <div className="menu-sep" />
      <div className="menu-label smallcaps">{t("summary.googleDocs")}</div>
      <p className="menu-note">{googleClientId ? t("summary.googleDocsDrive") : t("summary.googleDocsCopy")}</p>
      <button className="menu-item" onClick={() => onGoogleDoc(false)}>
        <FileText /> {t("summary.exportSummaryOnly")}
        <span className="end">{googleClientId ? <ExternalLink /> : <ClipboardCopy />}</span>
      </button>
      <button className="menu-item" onClick={() => onGoogleDoc(true)}>
        <ScrollText /> {t("summary.exportWithTranscript")}
        <span className="end">{googleClientId ? <ExternalLink /> : <ClipboardCopy />}</span>
      </button>
    </>
  );
}

export function SummaryPanel({ meeting, selection }: { meeting: MeetingDetail; selection: SummarySelection }) {
  const engine = useSummaryEngine();
  const { t, locale } = useI18n();
  const amount = useAmount();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const summaries = meeting.summaries;
  const [composer, setComposer] = useState<SummaryRequest | null | false>(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [todoistFor, setTodoistFor] = useState<Summary | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const [copied, setCopied] = useState(false);

  const { current, select: setSelectedId } = selection;
  const { versionOf, labelOf } = useSummaryInfo(meeting);
  const invalidate = () => qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });

  const cancel = async (s: Summary) => {
    await api.cancelSummary(meeting.id, s.id).catch(toast.error);
    await invalidate();
  };

  const remove = async (s: Summary) => {
    if (!(await confirm({ title: t("summary.deleteTitle"), confirmLabel: t("common.delete"), danger: true }))) return;
    await api.deleteSummary(meeting.id, s.id).catch(toast.error);
    await invalidate();
  };

  const copy = async (s: Summary) => {
    await navigator.clipboard.writeText(s.content ?? "");
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  let body: ReactNode;
  if (meeting.status !== "ready") {
    body = (
      <div className="summary-empty">
        <FileText />
        <p>{t("summary.waitTranscript")}</p>
      </div>
    );
  } else if (!current) {
    body = (
      <div className="summary-empty">
        <span className="summary-empty-mark">
          <Sparkles />
        </span>
        <h3>{t("summary.none")}</h3>
        <p>{t("summary.noneBody", { engine: engine.name })}</p>
        <button className="btn btn-primary" onClick={() => setComposer(null)} data-guide="summary">
          <Sparkles /> {t("summary.generate")}
        </button>
      </div>
    );
  } else if (current.status === "queued" || current.status === "running") {
    body = <Writing summary={current} onCancel={() => cancel(current)} />;
  } else if (current.status === "failed" || current.status === "canceled") {
    body = (
      <div className="summary-failed">
        <div className={`callout ${current.status === "failed" ? "danger" : ""}`}>
          <AlertTriangle />
          <div>
            <strong>{current.status === "failed" ? t("summary.failed") : t("summary.canceled")}</strong>
            {current.error && <pre className="summary-error mono">{current.error}</pre>}
          </div>
        </div>
        <button
          className="btn btn-ink"
          onClick={() => setComposer({ templateId: current.templateId, prompt: current.prompt, outputLanguage: current.outputLanguage })}
        >
          {t("common.retry")}
        </button>
      </div>
    );
  } else if (editing === current.id) {
    body = <SummaryEditor summary={current} onDone={() => setEditing(null)} meetingId={meeting.id} />;
  } else {
    body = (
      <>
        <StaleNames summary={current} meeting={meeting} />
        <Markdown content={current.content ?? ""} meeting={meeting} />
        <div className="summary-foot">
          <button className="summary-prompt-toggle" onClick={() => setShowPrompt((v) => !v)} aria-expanded={showPrompt}>
            <ChevronDown style={{ transform: showPrompt ? "rotate(180deg)" : undefined }} /> {t("summary.promptUsed")}
          </button>
          <span className="faint mono">
            {current.usage?.input_tokens != null &&
              t("summary.tokens", {
                input: current.usage.input_tokens.toLocaleString(),
                output: (current.usage.output_tokens ?? 0).toLocaleString(),
              })}
            {current.charged != null && current.charged > 0 && (
              <>
                {current.usage?.input_tokens != null && " · "}
                {t("summary.charged", { points: amount(current.charged) })}
              </>
            )}
          </span>
        </div>
        {showPrompt && <pre className="summary-prompt mono" tabIndex={0}>{current.prompt}</pre>}
      </>
    );
  }

  return (
    <div className="summary-panel">
      <header className="summary-head">
        <div className="summary-head-left">
          <h2>{t("meeting.summary")}</h2>
          {current && summaries.length > 1 && (
            <Menu
              align="left"
              trigger={({ toggle }) => (
                <button className="version-chip" onClick={toggle} title={t("summary.versions")}>
                  {t("summary.versionOf", { n: versionOf(current), total: summaries.length })}
                  <ChevronDown />
                </button>
              )}
            >
              {(close) =>
                summaries.map((s) => (
                  <button
                    key={s.id}
                    className="menu-item"
                    onClick={() => {
                      setSelectedId(s.id);
                      close();
                    }}
                  >
                    <span className="faint">{t("summary.version", { n: versionOf(s) })}</span>
                    <span>{labelOf(s)}</span>
                    <span className="end" style={{ fontSize: "var(--step--2)" }}>
                      {s.status === "done" ? relative(s.createdAt, t, locale) : t(`status.${s.status === "failed" ? "summaryFailed" : s.status === "running" ? "summarizing" : s.status === "queued" ? "summaryQueued" : "failed"}`)}
                    </span>
                  </button>
                ))
              }
            </Menu>
          )}
        </div>
        {meeting.status === "ready" && (
          <div className="summary-actions">
            {current?.status === "done" && editing !== current.id && (
              <>
                <button className="btn btn-sm" onClick={() => setTodoistFor(current)} title={t("todoist.modalTitle")}>
                  <ListTodo /> {t("todoist.button")}
                </button>
                <button className="icon-btn" onClick={() => copy(current)} title={t("summary.copyMarkdown")} aria-label={t("summary.copyMarkdown")}>
                  {copied ? <Check /> : <Copy />}
                </button>
              </>
            )}
            {current && (
              <Menu
                trigger={({ toggle }) => (
                  <button className="icon-btn" onClick={toggle} aria-label={t("common.more")}>
                    <MoreHorizontal />
                  </button>
                )}
              >
                {(close) => (
                  <>
                    {current.status === "done" && (
                      <button
                        className="menu-item"
                        onClick={() => {
                          setEditing(current.id);
                          close();
                        }}
                      >
                        <Pencil /> {t("summary.editMarkdown")}
                      </button>
                    )}
                    <button
                      className="menu-item danger"
                      onClick={() => {
                        close();
                        void remove(current);
                      }}
                    >
                      <Trash2 /> {t("summary.deleteVersion")}
                    </button>
                  </>
                )}
              </Menu>
            )}
            {current && (
              <button
                className="btn btn-sm"
                onClick={() =>
                  // Template-based summaries start from the template's current text;
                  // only a fully custom prompt is carried over verbatim.
                  setComposer({
                    templateId: current.templateId,
                    prompt: current.templateId ? "" : current.prompt,
                    outputLanguage: current.outputLanguage,
                    slides: current.withSlides,
                  })
                }
                title={t("summary.regenerateHint")}
              >
                <RefreshCw /> {t("summary.regenerate")}
              </button>
            )}
          </div>
        )}
      </header>
      {current && meeting.status === "ready" && (
        <div className="summary-context">
          <span>
            {t("summary.templateLabel")}：{labelOf(current)}
          </span>
          <span>{relative(current.createdAt, t, locale)}</span>
          {summaries.length === 1 && <span>{t("summary.version", { n: 1 })}</span>}
          {!!current.slidesSent && <span>{t("slides.summaryRead", { n: current.slidesSent })}</span>}
        </div>
      )}
      <div className="summary-body">{body}</div>
      {composer !== false && <Composer meeting={meeting} onClose={() => setComposer(false)} initial={composer ?? undefined} />}
      {todoistFor && <TodoistImportModal meeting={meeting} summary={todoistFor} onClose={() => setTodoistFor(null)} />}
    </div>
  );
}

function SummaryEditor({ summary, meetingId, onDone }: { summary: Summary; meetingId: string; onDone: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const [text, setText] = useState(summary.content ?? "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.updateSummary(meetingId, summary.id, text);
      await qc.invalidateQueries({ queryKey: ["meeting", meetingId] });
      onDone();
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };
  return (
    <div className="summary-editor">
      <textarea className="textarea code" value={text} onChange={(e) => setText(e.target.value)} rows={24} autoFocus />
      <div className="summary-editor-actions">
        <button className="btn btn-ghost" onClick={onDone}>
          {t("common.cancel")}
        </button>
        <button className="btn btn-ink" onClick={save} disabled={busy}>
          {busy && <span className="spinner" />} {t("common.save")}
        </button>
      </div>
    </div>
  );
}
