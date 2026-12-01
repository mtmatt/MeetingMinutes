import { Maximize2, Minus, Plus } from "lucide-react";
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";

/** Most a picture is enlarged, as a multiple of its size fitted to the viewer. */
const MAX_SCALE = 6;
/** One click (or the + button, or a key) enlarges by this much. */
const STEP = 1.6;
/** A click on a fitted picture enlarges it this much, around the point clicked. */
const CLICK_SCALE = 2.5;

/**
 * A picture fitted to its box that can be enlarged to read the small print on
 * a slide: a click enlarges it around the point clicked (and fits it again
 * when enlarged), the wheel and two fingers zoom where they are, dragging
 * moves an enlarged picture, and the buttons (or +, - and 0, which the viewer
 * passes on through `zoomRef`) zoom around the middle. It is fitted again
 * whenever `src` changes.
 */
export function ZoomImage({
  src,
  alt,
  width,
  height,
  zoomRef,
}: {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  /** Filled with a function the viewer's keys call: "in", "out" or "fit". */
  zoomRef?: MutableRefObject<((how: "in" | "out" | "fit") => void) | null>;
}) {
  const { t } = useI18n();
  const stage = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  // Pointers down on the picture, for dragging and pinching.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ moved: boolean; dist: number | null; startX: number; startY: number }>({ moved: false, dist: null, startX: 0, startY: 0 });

  /** Keep an enlarged picture covering the box: it is not dragged out of view. */
  const clamp = useCallback((s: number, x: number, y: number) => {
    const box = stage.current;
    const pic = img.current;
    if (!box || !pic || s <= 1) return { s: 1, x: 0, y: 0 };
    const maxX = Math.max(0, (pic.offsetWidth * s - box.clientWidth) / 2);
    const maxY = Math.max(0, (pic.offsetHeight * s - box.clientHeight) / 2);
    return { s, x: Math.min(maxX, Math.max(-maxX, x)), y: Math.min(maxY, Math.max(-maxY, y)) };
  }, []);

  /** Zoom to `next` keeping the point (px, py), from the box's middle, where it is. */
  const zoomAt = useCallback(
    (next: number, px = 0, py = 0) => {
      const { s, x, y } = viewRef.current;
      const s2 = Math.min(MAX_SCALE, Math.max(1, next));
      const k = s2 / s;
      setView(clamp(s2, px - (px - x) * k, py - (py - y) * k));
    },
    [clamp],
  );

  /** Where a pointer is, from the middle of the box. */
  const fromMiddle = (clientX: number, clientY: number) => {
    const r = stage.current!.getBoundingClientRect();
    return { px: clientX - r.left - r.width / 2, py: clientY - r.top - r.height / 2 };
  };

  // A new picture starts fitted.
  useEffect(() => setView({ s: 1, x: 0, y: 0 }), [src]);

  useEffect(() => {
    if (!zoomRef) return;
    zoomRef.current = (how) => {
      if (how === "fit") setView({ s: 1, x: 0, y: 0 });
      else zoomAt(viewRef.current.s * (how === "in" ? STEP : 1 / STEP));
    };
    return () => {
      zoomRef.current = null;
    };
  }, [zoomRef, zoomAt]);

  // The wheel zooms where the pointer is (a listener that may cancel the page's scrolling).
  useEffect(() => {
    const box = stage.current;
    if (!box) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { px, py } = fromMiddle(e.clientX, e.clientY);
      zoomAt(viewRef.current.s * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0018)), px, py);
    };
    box.addEventListener("wheel", onWheel, { passive: false });
    return () => box.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // The box changing size (the window resized) keeps an enlarged picture in view.
  useEffect(() => {
    const box = stage.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setView((v) => clamp(v.s, v.x, v.y)));
    ro.observe(box);
    return () => ro.disconnect();
  }, [clamp]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    stage.current?.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) gesture.current = { moved: false, dist: null, startX: e.clientX, startY: e.clientY };
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current.dist = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      gesture.current.moved = true;
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const last = pointers.current.get(e.pointerId);
    if (!last) return;
    const now = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, now);
    const g = gesture.current;
    if (pointers.current.size >= 2 && g.dist) {
      // Two fingers: zoom by how far apart they moved, around the point between them.
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      const { px, py } = fromMiddle((a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
      zoomAt(viewRef.current.s * (dist / g.dist), px, py);
      g.dist = dist;
      return;
    }
    if (!g.moved && Math.hypot(now.x - g.startX, now.y - g.startY) < 4) return;
    g.moved = true;
    const { s, x, y } = viewRef.current;
    if (s > 1) setView(clamp(s, x + now.x - last.x, y + now.y - last.y));
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const had = pointers.current.delete(e.pointerId);
    if (!had) return;
    if (pointers.current.size === 0 && !gesture.current.moved && e.type === "pointerup") {
      // A click: enlarge around it, or fit again.
      if (viewRef.current.s > 1) setView({ s: 1, x: 0, y: 0 });
      else {
        const { px, py } = fromMiddle(e.clientX, e.clientY);
        zoomAt(CLICK_SCALE, px, py);
      }
    }
    if (pointers.current.size < 2) gesture.current.dist = null;
  };

  // How large it is now, against the picture's own pixels (null until it has loaded).
  const fitted = img.current?.offsetWidth ?? 0;
  const natural = width ?? img.current?.naturalWidth ?? 0;
  const percent = fitted && natural ? Math.round(((fitted * view.s) / natural) * 100) : null;
  const zoomed = view.s > 1;

  return (
    <div className="zoom-image">
      <div
        ref={stage}
        className={`zoom-image-stage ${zoomed ? "is-zoomed" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <img
          ref={img}
          src={src}
          alt={alt}
          width={width}
          height={height}
          draggable={false}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}
          onLoad={() => setView((v) => ({ ...v }))}
        />
      </div>
      <div className="zoom-image-tools" role="group" aria-label={t("slides.zoomTools")}>
        <button type="button" className="icon-btn" onClick={() => zoomAt(view.s / STEP)} disabled={!zoomed} aria-label={t("slides.zoomOut")} title={t("slides.zoomOut")}>
          <Minus />
        </button>
        <span className="zoom-image-level mono" aria-live="polite">
          {percent != null ? `${percent}%` : ""}
        </span>
        <button type="button" className="icon-btn" onClick={() => zoomAt(view.s * STEP)} disabled={view.s >= MAX_SCALE} aria-label={t("slides.zoomIn")} title={t("slides.zoomIn")}>
          <Plus />
        </button>
        <button type="button" className="icon-btn" onClick={() => setView({ s: 1, x: 0, y: 0 })} disabled={!zoomed} aria-label={t("slides.zoomFit")} title={t("slides.zoomFit")}>
          <Maximize2 />
        </button>
      </div>
    </div>
  );
}
