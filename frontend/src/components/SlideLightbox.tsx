import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { Modal } from "./Modal";
import { ZoomImage } from "./ZoomImage";

export interface LightboxItem {
  key: string;
  src: string;
  alt: string;
  width?: number;
  height?: number;
  /** Shown under its thumbnail in the strip ("12:34"). */
  label?: string;
}

/**
 * Slides at nearly the size of the window, one at a time, each of which can be
 * enlarged (ZoomImage), with a strip of all of them below to go straight to
 * any one. The arrow keys page through them, +, - and 0 zoom.
 * `start` and `end` go in the foot, before and after the paging buttons (the
 * meeting page puts deleting and playing from the slide's time there).
 */
export function SlideLightbox({
  items,
  index,
  onIndex,
  onClose,
  title,
  start,
  end,
}: {
  items: LightboxItem[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  title: ReactNode;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const zoom = useRef<((how: "in" | "out" | "fit") => void) | null>(null);
  const strip = useRef<HTMLOListElement>(null);

  // The slide shown stays in view in the strip (the strip scrolls, nothing else).
  useEffect(() => {
    const list = strip.current;
    const el = list?.children[index];
    if (!list || !(el instanceof HTMLElement)) return;
    const left = el.offsetLeft - list.offsetLeft;
    if (left < list.scrollLeft || left + el.offsetWidth > list.scrollLeft + list.clientWidth) {
      list.scrollTo({ left: left - (list.clientWidth - el.offsetWidth) / 2, behavior: "smooth" });
    }
  }, [index]);
  const item = items[index];

  // Arrow keys page through the slides here, instead of skipping the recording; +, - and 0 zoom.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      let handled = true;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const next = index + (e.key === "ArrowRight" ? 1 : -1);
        if (next >= 0 && next < items.length) onIndex(next);
      } else if (e.key === "+" || e.key === "=") zoom.current?.("in");
      else if (e.key === "-" || e.key === "_") zoom.current?.("out");
      else if (e.key === "0") zoom.current?.("fit");
      else handled = false;
      if (handled) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [index, items.length, onIndex]);

  // The neighbours load while this one is looked at.
  useEffect(() => {
    for (const n of [items[index - 1], items[index + 1]]) if (n) new Image().src = n.src;
  }, [index, items]);

  if (!item) return null;
  return (
    <Modal
      full
      title={title}
      onClose={onClose}
      footer={
        <>
          {start}
          <span className="modal-foot-spacer" />
          <button className="btn" onClick={() => onIndex(index - 1)} disabled={index === 0} aria-label={t("slides.previous")} title={t("slides.previous")}>
            <ChevronLeft />
          </button>
          <button className="btn" onClick={() => onIndex(index + 1)} disabled={index >= items.length - 1} aria-label={t("slides.next")} title={t("slides.next")}>
            <ChevronRight />
          </button>
          {end}
        </>
      }
    >
      <div className="slide-viewer">
        <ZoomImage key={item.key} src={item.src} alt={item.alt} width={item.width} height={item.height} zoomRef={zoom} />
        {items.length > 1 ? (
          <ol className="slide-viewer-strip" ref={strip} aria-label={t("slides.stripLabel")}>
            {items.map((it, i) => (
              <li key={it.key} className={i === index ? "is-current" : ""}>
                <button type="button" onClick={() => onIndex(i)} aria-current={i === index ? "true" : undefined} aria-label={t("slides.goTo", { n: i + 1 })}>
                  <img src={it.src} alt="" loading="lazy" decoding="async" />
                  <span className="slide-viewer-strip-label mono">
                    {i + 1}
                    {it.label ? ` · ${it.label}` : ""}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        ) : (
          <span />
        )}
        <p className="slide-viewer-hint faint">{t("slides.zoomHint")}</p>
      </div>
    </Modal>
  );
}
