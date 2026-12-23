import { Check, Code2, Copy, Download, Network } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { downloadBlob } from "../lib/download";

const TS_IN_NODE = /\[?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]?/;

/** Parse the first `[hh:mm:ss]` or `[mm:ss]` timestamp inside a text label, returning seconds or null. */
export function parseLabelTimestamp(label: string): number | null {
  const m = label.match(TS_IN_NODE);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || !Number.isInteger(sec) || min >= 60 || sec >= 60) return null;
  return h * 3600 + min * 60 + sec;
}

let mermaidPromise: Promise<typeof import("mermaid")> | null = null;
function loadMermaid() {
  if (!mermaidPromise) mermaidPromise = import("mermaid");
  return mermaidPromise;
}

let katexPromise: Promise<typeof import("katex")> | null = null;
let katexCssLoaded = false;
async function loadKatex() {
  if (!katexCssLoaded) {
    katexCssLoaded = true;
    void import("katex/dist/katex.min.css");
  }
  if (!katexPromise) katexPromise = import("katex");
  return katexPromise;
}

/**
 * Interactive Mermaid diagram block rendered strictly on the client with `securityLevel: 'strict'`.
 * Any node containing a `[hh:mm:ss]` or `[mm:ss]` timestamp becomes clickable and jumps playback
 * straight to that moment in the meeting recording.
 */
export function MermaidDiagram({ code, onSeek }: { code: string; onSeek?: (sec: number) => void }) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const containerRef = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clickableCount, setClickableCount] = useState(0);

  useEffect(() => {
    let alive = true;
    setError(null);
    void (async () => {
      try {
        const mod = await loadMermaid();
        const mermaid = mod.default;
        const dark = document.documentElement.dataset.theme === "dark" ||
          (document.documentElement.dataset.theme !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: dark ? "dark" : "neutral",
          fontFamily: "inherit",
        });
        const rendered = await mermaid.render(`mm-mmd-${uid}-${Date.now()}`, code.trim());
        if (!alive) return;
        setSvg(rendered.svg);
      } catch (e) {
        if (!alive) return;
        setError(e instanceof Error ? e.message : "Could not render diagram.");
        setSvg(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [code, uid]);

  // Bind click handlers onto rendered SVG nodes that contain [hh:mm:ss] timestamps.
  useEffect(() => {
    const host = containerRef.current;
    if (!host || !svg) return;
    host.innerHTML = svg;
    if (!onSeek) {
      setClickableCount(0);
      return;
    }
    const candidates = host.querySelectorAll<SVGGElement>("g.node, g.mindmap-node, g.actor, g.note, g.cluster");
    const cleanups: (() => void)[] = [];
    let count = 0;
    candidates.forEach((node) => {
      const sec = parseLabelTimestamp(node.textContent ?? "");
      if (sec == null) return;
      count++;
      node.classList.add("mm-mermaid-ts-node");
      node.setAttribute("role", "button");
      node.setAttribute("tabindex", "0");
      node.setAttribute("aria-label", `${node.textContent?.trim() ?? ""} — ${t("artifacts.jumpToAudio")}`);
      const onClick = () => onSeek(sec);
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          onSeek(sec);
        }
      };
      node.addEventListener("click", onClick);
      node.addEventListener("keydown", onKey);
      cleanups.push(() => {
        node.removeEventListener("click", onClick);
        node.removeEventListener("keydown", onKey);
      });
    });
    setClickableCount(count);
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [svg, onSeek, t]);

  const copySource = async () => {
    await navigator.clipboard.writeText(code).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const downloadSvg = () => {
    if (!svg) return;
    downloadBlob("diagram.svg", new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  };

  return (
    <div className="mm-mermaid-card">
      <div className="mm-mermaid-bar">
        <span className="mm-mermaid-title">
          <Network /> {t("artifacts.diagram")}
          {clickableCount > 0 && <span className="mm-mermaid-hint">{t("artifacts.clickNodeHint", { n: clickableCount })}</span>}
        </span>
        <div className="mm-mermaid-actions">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowCode((v) => !v)}>
            <Code2 /> {showCode ? t("artifacts.showDiagram") : t("artifacts.showSource")}
          </button>
          <button type="button" className="icon-btn sm" onClick={copySource} title={t("common.copy")} aria-label={t("common.copy")}>
            {copied ? <Check /> : <Copy />}
          </button>
          {svg && (
            <button type="button" className="icon-btn sm" onClick={downloadSvg} title={t("artifacts.downloadSvg")} aria-label={t("artifacts.downloadSvg")}>
              <Download />
            </button>
          )}
        </div>
      </div>
      {showCode || error ? (
        <div className="mm-mermaid-code">
          {error && <p className="field-error" style={{ marginBottom: 8 }}>{error}</p>}
          <pre className="mono">{code}</pre>
        </div>
      ) : (
        <div className="mm-mermaid-canvas" ref={containerRef}>
          {!svg && <div className="skeleton" style={{ height: 180 }} />}
        </div>
      )}
    </div>
  );
}

/** Render a single LaTeX expression using lazy-loaded KaTeX (no external CDN, strict CSP safe). */
export function KatexFormula({ latex, display = false }: { latex: string; display?: boolean }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void loadKatex().then((mod) => {
      if (!alive) return;
      try {
        const rendered = mod.default.renderToString(latex, {
          displayMode: display,
          throwOnError: false,
          strict: false,
          trust: false,
        });
        setHtml(rendered);
      } catch {
        setHtml(null);
      }
    });
    return () => {
      alive = false;
    };
  }, [latex, display]);

  if (!html) {
    return display ? <pre className="mm-math-fallback mono">{latex}</pre> : <code className="mm-math-fallback mono">{latex}</code>;
  }
  return display ? (
    <div className="mm-math-block" dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <span className="mm-math-inline" dangerouslySetInnerHTML={{ __html: html }} />
  );
}

const MATH_TOKEN_RE = /(\$\$[\s\S]+?\$\$|\$(?!\s)(?:[^$\n\\]|\\.)+?(?<!\s)\$)/g;

/**
 * Render plain text that may contain inline `$...$` or display `$$...$$` LaTeX formulas.
 * Leaves currency values like `$100` untouched.
 */
export function MathRichText({ text }: { text: string }) {
  if (!text.includes("$")) return <>{text}</>;
  const parts = text.split(MATH_TOKEN_RE);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, idx) => {
        if (part.startsWith("$$") && part.endsWith("$$") && part.length > 4) {
          return <KatexFormula key={idx} latex={part.slice(2, -2).trim()} display />;
        }
        if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
          const inner = part.slice(1, -1);
          // Avoid treating "$50 and $60" as math when it starts with digits followed by space/words
          if (/^\d+(?:[.,]\d+)?\s/.test(inner)) return <span key={idx}>{part}</span>;
          return <KatexFormula key={idx} latex={inner} />;
        }
        return <span key={idx}>{part}</span>;
      })}
    </>
  );
}
