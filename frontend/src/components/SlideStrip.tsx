import { Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { clock } from "../lib/format";
import type { CapturedSlide } from "../lib/slides";
import { SlideLightbox } from "./SlideLightbox";

/**
 * Slides picked in the browser, before they are uploaded: a row of thumbnails
 * with the time each appeared, and a way to leave one out. A thumbnail opens
 * the slide at nearly the window's size, where it can be enlarged.
 */
export function SlideStrip({ slides, onRemove, live = false }: { slides: CapturedSlide[]; onRemove?: (slot: string) => void; live?: boolean }) {
  const { t } = useI18n();
  const urls = useObjectUrls(slides);
  // The slide open in the viewer, by its slot (it stays open while the list changes during a recording).
  const [open, setOpen] = useState<string | null>(null);
  if (slides.length === 0) return null;
  // While recording the newest slide is the interesting one: show it first.
  const shown = live ? [...slides].reverse() : slides;
  const openIndex = open ? slides.findIndex((s) => s.slot === open) : -1;
  return (
    <>
    <ul className="slide-strip" aria-label={t("slides.stripLabel")}>
      {shown.map((s) => (
        <li key={s.slot} className="slide-thumb">
          <button type="button" className="slide-thumb-open" onClick={() => setOpen(s.slot)} aria-label={t("slides.open", { n: slides.indexOf(s) + 1 })}>
            <img src={urls.get(s.key)} alt={t("slides.thumbAlt", { t: clock(s.at) })} width={s.width} height={s.height} loading="lazy" decoding="async" />
          </button>
          <span className="slide-thumb-time mono">{clock(s.at)}</span>
          {onRemove && (
            <button type="button" className="slide-thumb-remove" onClick={() => onRemove(s.slot)} aria-label={t("slides.remove", { t: clock(s.at) })} title={t("slides.remove", { t: clock(s.at) })}>
              <X />
            </button>
          )}
        </li>
      ))}
    </ul>
    {openIndex >= 0 && (
      <SlideLightbox
        items={slides.map((s) => ({ key: s.key, src: urls.get(s.key) ?? "", alt: t("slides.thumbAlt", { t: clock(s.at) }), width: s.width, height: s.height }))}
        index={openIndex}
        onIndex={(i) => setOpen(slides[i]?.slot ?? null)}
        onClose={() => setOpen(null)}
        title={t("slides.viewerTitle", { n: openIndex + 1, total: slides.length })}
        start={
          onRemove && (
            <button
              className="btn btn-ghost btn-danger"
              onClick={() => {
                const s = slides[openIndex]!;
                // The next one (or the one before, at the end) stays open.
                const next = slides[openIndex + 1] ?? slides[openIndex - 1];
                setOpen(next ? next.slot : null);
                onRemove(s.slot);
              }}
            >
              <Trash2 /> {t("slides.removeShort")}
            </button>
          )
        }
      />
    )}
    </>
  );
}

/** One address per picture, made once and released when the picture is gone (or the strip is). */
function useObjectUrls(slides: CapturedSlide[]): Map<string, string> {
  const ref = useRef(new Map<string, string>());
  const map = ref.current;
  const live = new Set(slides.map((s) => s.key));
  for (const s of slides) if (!map.has(s.key)) map.set(s.key, URL.createObjectURL(s.blob));
  useEffect(() => {
    for (const [key, url] of map) {
      if (!live.has(key)) {
        URL.revokeObjectURL(url);
        map.delete(key);
      }
    }
  });
  // Released a moment after unmounting: development mode unmounts and mounts again at once.
  const pending = useRef<number | null>(null);
  useEffect(() => {
    if (pending.current != null) clearTimeout(pending.current);
    return () => {
      pending.current = window.setTimeout(() => {
        map.forEach((u) => URL.revokeObjectURL(u));
        map.clear();
      }, 0);
    };
  }, [map]);
  return map;
}
