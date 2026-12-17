import { ArrowLeftToLine, ArrowRightToLine, Pause, Play, RotateCcw, Scissors, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useI18n, type TKey } from "../i18n";
import { MIN_CUT_SEC, MIN_KEPT_SEC, PEAK_SEC, cutAt, cutClock, cutSeconds, normalizeCuts, parseCutClock, sameCuts, type TimeRange } from "../lib/cuts";
import { clock } from "../lib/format";
import { useConfirm } from "./Modal";

/** As far in as it goes: this many seconds across the whole width. */
const CLOSEST_VIEW_SEC = 12;
/** A drag shorter than this is a click; the edge of a selection is caught from this far. */
const DRAG_PX = 4;
const EDGE_PX = 8;
/** Playback goes on this far past a cut: the browser rounds a time down, which would leave it inside. */
const PAST_CUT_SEC = 0.005;

/** A time that can be typed, nudged with the arrow keys, or taken from where playback is. */
function TimeField({ label, value, max, onChange, onHere, hereLabel, hereIcon }: {
  label: string;
  value: number | null;
  max: number;
  onChange: (t: number) => void;
  onHere: () => void;
  hereLabel: string;
  hereIcon: ReactNode;
}) {
  const id = useId();
  const shown = value === null ? "" : cutClock(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const t = parseCutClock(text);
    if (t === null || text === shown) return setText(shown);
    const at = Math.min(max, t);
    setText(cutClock(at));
    onChange(at);
  };
  return (
    <div className="trim-time">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        value={text}
        placeholder="0:00.0"
        autoComplete="off"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            // Not the form's: that would upload the recording.
            e.preventDefault();
            commit();
          } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && value !== null) {
            e.preventDefault();
            onChange(Math.max(0, Math.min(max, value + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 1 : 0.1))));
          }
        }}
      />
      <button type="button" className="icon-btn" onClick={onHere} aria-label={hereLabel} title={hereLabel}>
        {hereIcon}
      </button>
    </div>
  );
}

/**
 * Choosing which parts of a recording to leave out before it is uploaded. The
 * recording itself is not touched: cuts are a list, each can be taken back, and
 * playing skips them, so what is heard is what would be uploaded.
 */
export function RecordingEditor({ file, durationSec, applied, draft, applying, error, onApply, onCancel, onDirty }: {
  /** The whole recording, as it was made. */
  file: File;
  durationSec: number;
  /** The cuts made to what is uploaded now. */
  applied: TimeRange[];
  /** Cuts to start from instead, not made yet. */
  draft: TimeRange[] | null;
  applying: boolean;
  error: TKey | null;
  onApply: (cuts: TimeRange[]) => void;
  onCancel: () => void;
  /** Whether there is something not applied yet: cuts, or a part chosen and not cut. */
  onDirty: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [cuts, setCuts] = useState<TimeRange[]>(draft ?? applied);
  // Either end can be set first, so each may be missing.
  const [selection, setSelection] = useState<{ start: number | null; end: number | null }>({ start: null, end: null });
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [peaks, setPeaks] = useState<{ data: Float32Array; done: number } | null>(null);
  const [noPeaks, setNoPeaks] = useState(false);

  const audio = useRef<HTMLAudioElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ anchor: number; x: number; moved: boolean } | null>(null);
  /** The click that ends a drag is not a click on the picture. */
  const dragged = useRef(false);

  const selected: TimeRange | null =
    selection.start !== null && selection.end !== null && selection.end - selection.start >= MIN_CUT_SEC ? { start: selection.start, end: selection.end } : null;
  const changed = !sameCuts(cuts, applied);
  // A part chosen and then forgotten is most likely one that was to be cut.
  const dirty = changed || selected !== null;
  const tellDirty = useRef(onDirty);
  tellDirty.current = onDirty;
  useEffect(() => {
    tellDirty.current(dirty);
    return () => tellDirty.current(false);
  }, [dirty]);

  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  useEffect(() => {
    const ctrl = new AbortController();
    setPeaks(null);
    setNoPeaks(false);
    import("../lib/audioCut")
      .then((m) => m.audioPeaks(file, durationSec, ctrl.signal, (data, done) => setPeaks({ data, done })))
      .catch(() => {
        // Without a picture of the sound, everything else still works.
        if (!ctrl.signal.aborted) setNoPeaks(true);
      });
    return () => ctrl.abort();
  }, [file, durationSec]);

  // ------------------------------------------------------------- the picture

  const maxZoom = Math.max(1, durationSec / CLOSEST_VIEW_SEC);
  const content = width * zoom;
  const pxPerSec = content / durationSec;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(() => {
    const c = canvas.current;
    const el = scroller.current;
    if (!c || !el || !width) return;
    const h = c.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(width * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(width * dpr);
      c.height = Math.round(h * dpr);
    }
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, h);
    const css = getComputedStyle(c);
    const color = (name: string) => css.getPropertyValue(name).trim();
    const left = el.scrollLeft;
    const x = (sec: number) => sec * pxPerSec - left;
    const mid = h / 2;

    const loud = peaks?.data;
    if (loud) {
      const wave = color("--ink-2");
      const gone = color("--ink-4");
      const sel = color("--accent");
      for (let px = 0; px < width; px += 3) {
        const from = (px + left) / pxPerSec;
        const a = Math.floor(from / PEAK_SEC);
        const b = Math.min(loud.length, Math.max(a + 1, Math.ceil((px + 3 + left) / pxPerSec / PEAK_SEC)));
        let v = 0;
        for (let i = a; i < b; i++) if (loud[i]! > v) v = loud[i]!;
        // Quiet speech should still be seen next to loud speech.
        const half = Math.max(0.75, Math.sqrt(v) * (mid - 4));
        g.fillStyle = cutAt(cuts, from) ? gone : selected && from >= selected.start && from < selected.end ? sel : wave;
        g.fillRect(px, mid - half, 2, half * 2);
      }
    } else {
      g.fillStyle = color("--rule-strong");
      g.fillRect(0, mid - 0.5, width, 1);
    }

    for (const cut of cuts) {
      const x0 = Math.max(0, x(cut.start));
      const x1 = Math.min(width, x(cut.end));
      if (x1 <= x0) continue;
      g.save();
      g.beginPath();
      g.rect(x0, 0, Math.max(1.5, x1 - x0), h);
      g.clip();
      g.globalAlpha = 0.75;
      g.fillStyle = color("--surface-3");
      g.fillRect(x0, 0, x1 - x0 + 2, h);
      g.globalAlpha = 1;
      g.strokeStyle = color("--ink-4");
      g.lineWidth = 1;
      g.beginPath();
      // Lines that stay with the sound when scrolled.
      const step = 9;
      for (let s = x0 - h - ((((x0 + left) % step) + step) % step); s < x1; s += step) {
        g.moveTo(s, h);
        g.lineTo(s + h, 0);
      }
      g.stroke();
      g.restore();
    }

    g.fillStyle = color("--accent");
    if (selected) {
      const x0 = x(selected.start);
      const x1 = x(selected.end);
      g.globalAlpha = 0.14;
      g.fillRect(x0, 0, x1 - x0, h);
      g.globalAlpha = 1;
    }
    for (const edge of [selection.start, selection.end]) if (edge !== null) g.fillRect(x(edge) - 1, 0, 2, h);

    const at = x(audio.current?.currentTime ?? 0);
    g.fillStyle = color("--ink");
    g.fillRect(at - 0.75, 0, 1.5, h);
    g.beginPath();
    g.moveTo(at - 5, 0);
    g.lineTo(at + 5, 0);
    g.lineTo(at, 7);
    g.fill();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `selected` follows `selection`
  }, [width, pxPerSec, peaks, cuts, selection]);

  // Also after `pos` changes: the playhead is drawn here.
  useLayoutEffect(draw, [draw, pos]);

  // Zooming keeps the playhead where it was on screen (or brings it to the middle).
  const keepAt = useRef<number | null>(null);
  const zoomTo = (next: number) => {
    const z = Math.max(1, Math.min(maxZoom, next));
    const el = scroller.current;
    const x = (audio.current?.currentTime ?? 0) * pxPerSec - (el?.scrollLeft ?? 0);
    keepAt.current = x >= 0 && x <= width ? x : width / 2;
    setZoom(z);
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || keepAt.current === null) return;
    el.scrollLeft = (audio.current?.currentTime ?? 0) * pxPerSec - keepAt.current;
    keepAt.current = null;
    draw();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the zoom changed
  }, [zoom]);

  // ---------------------------------------------------------------- playing

  const seek = useCallback(
    (to: number) => {
      const el = audio.current;
      if (!el) return;
      const at = Math.max(0, Math.min(durationSec, to));
      el.currentTime = at;
      setPos(at);
    },
    [durationSec],
  );

  const inView = useCallback(
    (sec: number) => {
      const el = scroller.current;
      const x = sec * pxPerSec - (el?.scrollLeft ?? 0);
      return !el || (x >= 0 && x <= el.clientWidth);
    },
    [pxPerSec],
  );
  /** Bring a moment into view. */
  const reveal = useCallback(
    (sec: number) => {
      const el = scroller.current;
      if (el && !inView(sec)) el.scrollLeft = sec * pxPerSec - el.clientWidth * 0.1;
    },
    [pxPerSec, inView],
  );

  /** What is cut is not heard. */
  const skipCut = useCallback(() => {
    const el = audio.current;
    if (!el || el.paused || el.seeking) return;
    const cut = cutAt(cuts, el.currentTime);
    if (cut && cut.end >= durationSec - MIN_CUT_SEC) el.pause();
    else if (cut) el.currentTime = cut.end + PAST_CUT_SEC;
  }, [cuts, durationSec]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = audio.current?.currentTime ?? 0;
    const tick = () => {
      const el = audio.current;
      if (el && !el.seeking) {
        skipCut();
        setPos(el.currentTime);
        // Followed along, unless the person has scrolled away from it.
        if (inView(last)) reveal(el.currentTime);
        last = el.currentTime;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, skipCut, inView, reveal]);

  const togglePlay = () => {
    const el = audio.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    const cut = cutAt(cuts, el.currentTime);
    const over = el.currentTime >= durationSec - 0.05 || (cut && cut.end >= durationSec - MIN_CUT_SEC);
    if (over) seek(cutAt(cuts, 0)?.end ?? 0);
    void el.play().catch(() => undefined);
  };

  // --------------------------------------------------------------- choosing

  const timeAt = (clientX: number) => {
    const el = scroller.current!;
    return Math.max(0, Math.min(durationSec, (clientX - el.getBoundingClientRect().left + el.scrollLeft) / pxPerSec));
  };
  /** The other end of the selection, when the pointer is on one of its edges. */
  const edgeNear = (clientX: number): number | null => {
    if (!selected) return null;
    const sec = timeAt(clientX);
    if (Math.abs(sec - selected.start) * pxPerSec <= EDGE_PX) return selected.end;
    if (Math.abs(sec - selected.end) * pxPerSec <= EDGE_PX) return selected.start;
    return null;
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    dragged.current = false;
    // A finger scrolls the picture; a tap still moves the playhead (the click below).
    if (e.pointerType === "touch" || e.button !== 0 || applying) return;
    // Not on the scroll bar.
    if (e.clientY > canvas.current!.getBoundingClientRect().bottom) return;
    const other = edgeNear(e.clientX);
    drag.current = { anchor: other ?? timeAt(e.clientX), x: e.clientX, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const el = e.currentTarget;
    if (!d) {
      el.style.cursor = e.pointerType !== "touch" && edgeNear(e.clientX) !== null ? "col-resize" : "";
      return;
    }
    if (!d.moved && Math.abs(e.clientX - d.x) < DRAG_PX) return;
    d.moved = dragged.current = true;
    // Past the edge: scroll on.
    const box = el.getBoundingClientRect();
    if (e.clientX < box.left) el.scrollLeft -= (box.left - e.clientX) / 4;
    else if (e.clientX > box.right) el.scrollLeft += (e.clientX - box.right) / 4;
    const at = timeAt(e.clientX);
    setSelection({ start: Math.min(d.anchor, at), end: Math.max(d.anchor, at) });
  };
  const endDrag = () => {
    drag.current = null;
  };
  const onClick = (e: { clientX: number; clientY: number }) => {
    if (dragged.current || applying || e.clientY > canvas.current!.getBoundingClientRect().bottom) return;
    seek(timeAt(e.clientX));
  };

  const onWaveKey = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1;
    const to = {
      ArrowRight: pos + step,
      ArrowUp: pos + step,
      ArrowLeft: pos - step,
      ArrowDown: pos - step,
      PageUp: pos + 60,
      PageDown: pos - 60,
      Home: 0,
      End: durationSec,
    }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      seek(to);
      reveal(Math.max(0, Math.min(durationSec, to)));
    } else if (e.key === " ") {
      e.preventDefault();
      togglePlay();
    }
  };

  /** One end of the selection; the other is dropped when it would be on the wrong side. */
  const setStart = (start: number) => setSelection((s) => ({ start, end: s.end !== null && s.end > start ? s.end : null }));
  const setEnd = (end: number) => setSelection((s) => ({ start: s.start !== null && s.start < end ? s.start : null, end }));

  const kept = durationSec - cutSeconds(cuts);
  const [tooShort, setTooShort] = useState(false);
  /** Asked to apply while a part was chosen and not cut. */
  const [undecided, setUndecided] = useState(false);
  useEffect(() => {
    if (!selected) setUndecided(false);
  }, [selected]);
  const cut = (range: TimeRange) => {
    const next = normalizeCuts([...cuts, range], durationSec);
    if (durationSec - cutSeconds(next) < MIN_KEPT_SEC) return setTooShort(true);
    setTooShort(false);
    setCuts(next);
    setSelection({ start: null, end: null });
    // Just before the cut, so playing lets the join be heard.
    const made = cutAt(next, range.start);
    if (made) seek(made.start > 0 ? Math.max(0, made.start - 2) : made.end);
  };
  const restore = (range: TimeRange) => {
    setTooShort(false);
    setCuts((all) => all.filter((c) => c !== range));
  };

  const cancel = async () => {
    if (changed && !(await confirm({ title: t("trim.cancelTitle"), body: t("trim.cancelBody"), confirmLabel: t("trim.cancelConfirm"), danger: true }))) return;
    onCancel();
  };

  const apply = () => {
    if (selected) setUndecided(true);
    else onApply(cuts);
  };

  const here = cutAt(cuts, pos) ? null : pos;
  const loading = !peaks && !noPeaks;
  return (
    <section className="trim" aria-label={t("trim.title")}>
      <audio
        ref={audio}
        src={url}
        preload="auto"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onSeeked={draw}
        // Also while this page is out of sight, when nothing is drawn.
        onTimeUpdate={skipCut}
      />
      <p className="trim-hint">{t(window.matchMedia("(pointer: coarse)").matches ? "trim.hintTouch" : "trim.hint")}</p>

      <div className="trim-bar">
        <button type="button" className="btn btn-sm btn-ink" onClick={togglePlay} disabled={applying}>
          {playing ? <Pause /> : <Play />} {t(playing ? "trim.pause" : "trim.play")}
        </button>
        <span className="trim-pos">
          <strong>{cutClock(pos)}</strong> / {clock(durationSec)}
        </span>
        <span className="trim-zoom">
          <button type="button" className="icon-btn" onClick={() => zoomTo(zoom / 2)} disabled={zoom <= 1} aria-label={t("trim.zoomOut")} title={t("trim.zoomOut")}>
            <ZoomOut />
          </button>
          <button type="button" className="icon-btn" onClick={() => zoomTo(zoom * 2)} disabled={zoom >= maxZoom} aria-label={t("trim.zoomIn")} title={t("trim.zoomIn")}>
            <ZoomIn />
          </button>
        </span>
      </div>

      <div
        ref={scroller}
        className="trim-wave"
        role="slider"
        tabIndex={0}
        aria-label={t("trim.position")}
        aria-valuemin={0}
        aria-valuemax={Math.round(durationSec)}
        aria-valuenow={Math.round(pos)}
        aria-valuetext={clock(pos)}
        onScroll={draw}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={onClick}
        onKeyDown={onWaveKey}
      >
        <div className="trim-wave-content" style={{ width: content || "100%" }}>
          <canvas ref={canvas} style={{ width: width || "100%" }} />
        </div>
      </div>
      {(loading || noPeaks || (peaks && peaks.done < 1)) && (
        <p className="trim-note" role="status">
          {noPeaks ? t("trim.noWave") : t("trim.drawing", { pct: Math.floor((peaks?.done ?? 0) * 100) })}
        </p>
      )}

      <div className="trim-select" role="group" aria-label={t("trim.range")}>
        <TimeField
          label={t("trim.from")}
          value={selection.start}
          max={durationSec}
          onChange={setStart}
          onHere={() => setStart(pos)}
          hereLabel={t("trim.fromHere")}
          hereIcon={<ArrowLeftToLine />}
        />
        <TimeField
          label={t("trim.to")}
          value={selection.end}
          max={durationSec}
          onChange={setEnd}
          onHere={() => setEnd(pos)}
          hereLabel={t("trim.toHere")}
          hereIcon={<ArrowRightToLine />}
        />
        <button type="button" className="btn btn-sm" onClick={() => selected && cut(selected)} disabled={!selected || applying}>
          <Scissors /> {selected ? t("trim.cutLength", { length: cutClock(selected.end - selected.start) }) : t("trim.cut")}
        </button>
        {(selection.start !== null || selection.end !== null) && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSelection({ start: null, end: null })} disabled={applying}>
            {t("trim.clear")}
          </button>
        )}
      </div>
      <div className="trim-quick">
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => here !== null && cut({ start: 0, end: here })} disabled={here === null || here < MIN_CUT_SEC || applying}>
          {t("trim.cutBefore")}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => here !== null && cut({ start: here, end: durationSec })}
          disabled={here === null || durationSec - here < MIN_CUT_SEC || applying}
        >
          {t("trim.cutAfter")}
        </button>
      </div>
      {tooShort && (
        <p className="trim-note warn" role="alert">
          {t("trim.tooShort")}
        </p>
      )}

      {cuts.length > 0 && (
        <ul className="trim-cuts" aria-label={t("trim.cuts")}>
          {cuts.map((c) => (
            <li key={`${c.start}-${c.end}`}>
              <span>
                {cutClock(c.start)} – {cutClock(c.end)}
              </span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => restore(c)} disabled={applying} aria-label={t("trim.restoreRange", { from: cutClock(c.start), to: cutClock(c.end) })}>
                <RotateCcw /> {t("trim.restore")}
              </button>
            </li>
          ))}
        </ul>
      )}

      {(undecided || error) && (
        <p className="trim-note warn" role="alert">
          {t(undecided ? "trim.undecided" : error!)}
        </p>
      )}
      <div className="trim-foot">
        <span className="trim-result" aria-live="polite">
          {cuts.length ? t("trim.result", { kept: clock(kept), cut: clock(durationSec - kept) }) : t("trim.resultNone", { kept: clock(kept) })}
        </span>
        <span className="trim-actions">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void cancel()} disabled={applying}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={apply} disabled={!dirty || applying}>
            {applying && <span className="spinner" />} {t(applying ? "trim.applying" : "trim.apply")}
          </button>
        </span>
      </div>
    </section>
  );
}
