import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, CopyMinus, Images, Maximize2, Play, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { MeetingDetail, Slide } from "../api/types";
import { useI18n } from "../i18n";
import { clock } from "../lib/format";
import { usePlayer } from "../lib/player";
import { findRepeatedSlides } from "../lib/slides";
import { Modal, useConfirm } from "./Modal";
import { SlideLightbox } from "./SlideLightbox";
import { useToast } from "./Toast";

export const slideUrl = (meetingId: string, slideId: string) => `/api/meetings/${encodeURIComponent(meetingId)}/slides/${encodeURIComponent(slideId)}`;

/** Which slides go before each transcript paragraph (by its start time), and which come after the last. */
export function slidesByBlock(slides: Slide[], starts: number[]): { before: Slide[][]; after: Slide[] } {
  const before: Slide[][] = starts.map(() => []);
  const after: Slide[] = [];
  for (const s of slides) {
    // The first paragraph that starts after the slide appeared; a slide shown mid-paragraph goes before the next one.
    let i = starts.findIndex((t) => t >= s.at - 0.5);
    if (i < 0) after.push(s);
    else before[i]!.push(s);
  }
  return { before, after };
}

/** The slide on screen at `time`: the last one that appeared by then (-1: none yet). */
export function currentSlideIndex(slides: Slide[], time: number): number {
  let found = -1;
  for (let i = 0; i < slides.length; i++) {
    if (slides[i]!.at <= time + 0.25) found = i;
    else break;
  }
  return found;
}

/**
 * The slides that appeared before a transcript paragraph, as small pictures side by side
 * (several in a row when the slides changed quickly), with when each appeared. A picture opens
 * the viewer; its time plays from there. The one on screen at the playback time is marked.
 */
export function SlideGroup({
  meeting,
  slides,
  indexOf,
  currentId,
  onOpen,
}: {
  meeting: MeetingDetail;
  slides: Slide[];
  indexOf: (s: Slide) => number;
  currentId: string | null;
  onOpen: (index: number) => void;
}) {
  const { t } = useI18n();
  const { seek } = usePlayer();
  if (!slides.length) return null;
  const long = (meeting.durationSec ?? 0) >= 3600;
  const total = meeting.slides?.length ?? 0;
  const first = indexOf(slides[0]!) + 1;
  const last = indexOf(slides[slides.length - 1]!) + 1;
  return (
    <div className={`slide-group ${slides.length > 1 ? "is-many" : ""}`}>
      <div className="slide-group-meta">
        <button type="button" className="block-time mono" onClick={() => seek(slides[0]!.at, true)}>
          {clock(slides[0]!.at, long)}
        </button>
        <span className="faint">{first === last ? t("slides.cardLabel", { n: first, total }) : t("slides.cardRange", { from: first, to: last, total })}</span>
      </div>
      <ul className="slide-group-list">
        {slides.map((sl) => {
          const i = indexOf(sl);
          return (
            <li key={sl.id} className={`slide-mini ${sl.id === currentId ? "is-current" : ""}`}>
              <button type="button" className="slide-mini-img" onClick={() => onOpen(i)} aria-label={t("slides.open", { n: i + 1 })}>
                <img src={slideUrl(meeting.id, sl.id)} alt={t("slides.thumbAlt", { t: clock(sl.at, long) })} width={sl.width} height={sl.height} loading="lazy" decoding="async" />
              </button>
              {slides.length > 1 && (
                <button type="button" className="slide-mini-time mono" onClick={() => seek(sl.at, true)} title={t("slides.playFrom", { t: clock(sl.at, long) })}>
                  {clock(sl.at, long)}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * All the slides of a meeting in one row above the transcript: the one on screen at the playback
 * time is marked and kept in view as playback goes on; a slide plays from when it appeared, and
 * its corner button opens it large. Folds away (remembered in this browser).
 */
export function SlidesOverview({ meeting, onOpen }: { meeting: MeetingDetail; onOpen: (index: number) => void }) {
  const { t } = useI18n();
  const { time, seek } = usePlayer();
  const slides = meeting.slides ?? [];
  const long = (meeting.durationSec ?? 0) >= 3600;
  const current = currentSlideIndex(slides, time);
  // Open unless chosen otherwise; on a phone or a short window it starts folded (the toolbar it sits
  // in stays on screen, and with the player below it would leave little room for the transcript).
  const [open, setOpen] = useState(() => readFlag(OVERVIEW_KEY, !window.matchMedia?.("(max-width: 640px), (max-height: 819px)").matches));
  const [dedupe, setDedupe] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);

  // The slide on screen stays in view in the row (the row scrolls, never the page).
  useEffect(() => {
    const list = listRef.current;
    const el = current >= 0 ? list?.children[current] : null;
    if (!list || !(el instanceof HTMLElement)) return;
    const left = el.offsetLeft - list.offsetLeft;
    if (left < list.scrollLeft + 8 || left + el.offsetWidth > list.scrollLeft + list.clientWidth - 8) {
      list.scrollTo({ left: left - (list.clientWidth - el.offsetWidth) / 2, behavior: "smooth" });
    }
  }, [current, open]);

  if (slides.length === 0) return null;
  const toggle = () => {
    setOpen(!open);
    writeFlag(OVERVIEW_KEY, !open);
  };
  return (
    <section className={`slides-overview ${open ? "is-open" : ""}`} aria-label={t("slides.overviewTitle")}>
      <div className="slides-overview-bar">
        <button type="button" className="slides-overview-head" onClick={toggle} aria-expanded={open}>
          <Images aria-hidden="true" />
          <span className="smallcaps">{t("slides.overviewTitle")}</span>
          <span className="faint">{current >= 0 ? t("slides.overviewNow", { n: current + 1, total: slides.length }) : t("slides.countShort", { n: slides.length })}</span>
          <ChevronDown className="slides-overview-chevron" aria-hidden="true" />
        </button>
        {open && slides.length > 1 && (
          <button type="button" className="btn btn-ghost btn-sm slides-overview-action" onClick={() => setDedupe(true)} title={t("slides.dedupeHint")}>
            <CopyMinus aria-hidden="true" /> {t("slides.dedupe")}
          </button>
        )}
      </div>
      {open && (
        <ol className="slides-overview-list" ref={listRef}>
          {slides.map((sl, i) => (
            <li key={sl.id} className={i === current ? "is-current" : ""} aria-current={i === current ? "true" : undefined}>
              <button type="button" className="slides-overview-thumb" onClick={() => seek(sl.at, true)} title={t("slides.playFrom", { t: clock(sl.at, long) })}>
                <img src={slideUrl(meeting.id, sl.id)} alt={t("slides.thumbAlt", { t: clock(sl.at, long) })} width={sl.width} height={sl.height} loading="lazy" decoding="async" />
                <span className="slides-overview-time mono">{clock(sl.at, long)}</span>
              </button>
              <button type="button" className="slides-overview-zoom" onClick={() => onOpen(i)} aria-label={t("slides.open", { n: i + 1 })} title={t("slides.open", { n: i + 1 })}>
                <Maximize2 />
              </button>
            </li>
          ))}
        </ol>
      )}
      {dedupe && <SlidesDedupe meeting={meeting} onClose={() => setDedupe(false)} />}
    </section>
  );
}

/**
 * Find the pictures that show the same slide as the one before them (read in this browser, by the
 * rule capture uses), show what would stay, and remove the repeats. For meetings whose slides were
 * captured from a meeting window before that rule, which could keep one slide dozens of times.
 */
function SlidesDedupe({ meeting, onClose }: { meeting: MeetingDetail; onClose: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  // The slides as they were when this opened: what was compared is what is removed.
  const [slides] = useState(() => meeting.slides ?? []);
  const long = (meeting.durationSec ?? 0) >= 3600;
  const [read, setRead] = useState(0);
  const [repeats, setRepeats] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    findRepeatedSlides(
      slides.map((s) => slideUrl(meeting.id, s.id)),
      { signal: ac.signal, onProgress: setRead },
    )
      .then(setRepeats)
      .catch((e) => {
        if (!ac.signal.aborted) {
          toast.error(e);
          onClose();
        }
      });
    return () => ac.abort();
    // Once, for the slides as they were when this opened.
  }, []);

  // Each slide that stays, with how many repeats of it follow.
  const kept = useMemo(() => {
    if (!repeats) return [];
    const gone = new Set(repeats);
    const out: { slide: Slide; merged: number }[] = [];
    slides.forEach((s, i) => {
      if (gone.has(i) && out.length) out[out.length - 1]!.merged++;
      else out.push({ slide: s, merged: 0 });
    });
    return out;
  }, [repeats, slides]);

  const remove = async () => {
    if (!repeats?.length) return;
    setBusy(true);
    try {
      const { deleted } = await api.deleteSlides(
        meeting.id,
        repeats.map((i) => slides[i]!.id),
      );
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      toast.show(t("slides.dedupeDone", { n: deleted }));
      onClose();
    } catch (e) {
      toast.error(e);
      setBusy(false);
    }
  };

  const found = repeats != null && repeats.length > 0;
  return (
    <Modal
      wide
      title={t("slides.dedupeTitle")}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            {found ? t("common.cancel") : t("common.close")}
          </button>
          {found && (
            <button className="btn btn-primary" onClick={() => void remove()} disabled={busy}>
              <Trash2 /> {t("slides.dedupeConfirm", { n: repeats.length })}
            </button>
          )}
        </>
      }
    >
      {repeats == null ? (
        <div className="slides-dedupe-reading" role="status">
          <p className="faint">{t("slides.dedupeReading", { done: read, total: slides.length })}</p>
          <div className="progress">
            <span style={{ width: `${(read / Math.max(1, slides.length)) * 100}%` }} />
          </div>
        </div>
      ) : !found ? (
        <p>{t("slides.dedupeNone")}</p>
      ) : (
        <>
          <p>{t("slides.dedupeFound", { total: slides.length, n: repeats.length, kept: kept.length })}</p>
          <ol className="slides-dedupe-grid" aria-label={t("slides.dedupeKeptLabel")}>
            {kept.map(({ slide, merged }) => (
              <li key={slide.id}>
                <img src={slideUrl(meeting.id, slide.id)} alt={t("slides.thumbAlt", { t: clock(slide.at, long) })} width={slide.width} height={slide.height} decoding="async" />
                <span className="slides-overview-time mono">{clock(slide.at, long)}</span>
                {merged > 0 && (
                  <span className="slides-dedupe-merged mono" title={t("slides.dedupeMerged", { n: merged })} aria-label={t("slides.dedupeMerged", { n: merged })}>
                    +{merged}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </Modal>
  );
}

const OVERVIEW_KEY = "mm.slidesOverview";
export const INLINE_SLIDES_KEY = "mm.transcriptSlides";

/** A remembered on/off choice in this browser (the default when storage cannot be read). */
export function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

export function writeFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // Not remembered: it still applies now.
  }
}

/** A slide at full size (and enlarged), with the ones before and after it, a jump to when it appeared, and deleting it. */
export function SlideViewer({ meeting, index, onIndex, onClose }: { meeting: MeetingDetail; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const { t } = useI18n();
  const { seek } = usePlayer();
  const confirm = useConfirm();
  const toast = useToast();
  const qc = useQueryClient();
  const slides = meeting.slides ?? [];
  const [busy, setBusy] = useState(false);
  const slide = slides[index];
  const long = (meeting.durationSec ?? 0) >= 3600;
  const items = useMemo(
    () =>
      slides.map((s) => ({
        key: s.id,
        src: slideUrl(meeting.id, s.id),
        alt: t("slides.thumbAlt", { t: clock(s.at, long) }),
        width: s.width,
        height: s.height,
        label: clock(s.at, long),
      })),
    [slides, meeting.id, long, t],
  );

  if (!slide) return null;

  const remove = async () => {
    const ok = await confirm({ title: t("slides.deleteTitle"), body: t("slides.deleteBody"), confirmLabel: t("common.delete"), danger: true });
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteSlide(meeting.id, slide.id);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      toast.show(t("slides.deleted"));
      if (slides.length <= 1) onClose();
      else if (index >= slides.length - 1) onIndex(index - 1);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SlideLightbox
      items={items}
      index={index}
      onIndex={onIndex}
      onClose={onClose}
      title={t("slides.viewerTitle", { n: index + 1, total: slides.length })}
      start={
        <button className="btn btn-ghost btn-danger" onClick={() => void remove()} disabled={busy}>
          <Trash2 /> {t("common.delete")}
        </button>
      }
      end={
        <button
          className="btn btn-ink"
          onClick={() => {
            seek(slide.at, true);
            onClose();
          }}
        >
          <Play /> {t("slides.playFrom", { t: clock(slide.at, long) })}
        </button>
      }
    />
  );
}
