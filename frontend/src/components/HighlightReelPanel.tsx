import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Clapperboard,
  Download,
  Film,
  Music,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, mediaUrl } from "../api/client";
import type { HighlightClip, HighlightReel, MeetingDetail } from "../api/types";
import { useI18n } from "../i18n";
import { downloadBlob } from "../lib/download";
import { clock } from "../lib/format";
import { exportHighlightAudio, exportHighlightVideo } from "../lib/highlightExport";
import { usePlayer } from "../lib/player";
import { safeFileName } from "../lib/summaryExport";
import { slideUrl } from "./MeetingSlides";
import { Modal } from "./Modal";
import { useToast } from "./Toast";

export function HighlightReelModal({ meeting, onClose }: { meeting: MeetingDetail; onClose: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const { seek, playing: mainPlaying, toggle: toggleMain } = usePlayer();
  const pauseMain = () => {
    if (mainPlaying) toggleMain();
  };
  const reels = meeting.highlightReels ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(reels[0]?.id ?? null);
  const current: HighlightReel | null = useMemo(
    () => reels.find((r) => r.id === selectedId) ?? reels[0] ?? null,
    [reels, selectedId],
  );
  const [targetSec, setTargetSec] = useState(120);
  const [generating, setGenerating] = useState(false);

  // Editable clip list & enabled flags for the active reel
  const [clips, setClips] = useState<HighlightClip[]>(current?.clips ?? []);
  const [enabled, setEnabled] = useState<boolean[]>(() => (current?.clips ?? []).map(() => true));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setClips(current?.clips ?? []);
    setEnabled((current?.clips ?? []).map(() => true));
    setDirty(false);
    setPlaying(false);
    setActiveIdx(0);
  }, [current?.id, current?.status, current?.finishedAt]);

  // Seamless clip-by-clip audio player
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const activeClips = useMemo(() => clips.filter((_, i) => enabled[i] !== false), [clips, enabled]);
  useEffect(() => {
    if (activeClips.length === 0) {
      setActiveIdx(0);
      if (playing) {
        audioRef.current?.pause();
        setPlaying(false);
      }
    } else if (activeIdx >= activeClips.length) {
      setActiveIdx(activeClips.length - 1);
    }
  }, [activeClips.length, activeIdx, playing]);
  const activeClip = activeClips[activeIdx] ?? activeClips[0] ?? null;
  const totalSec = useMemo(
    () => activeClips.reduce((s, c) => s + Math.max(0, c.endSec - c.startSec), 0),
    [activeClips],
  );
  const mediaGone = !!meeting.media.deletedAt;

  const playClipAt = (index: number) => {
    const audio = audioRef.current;
    const target = activeClips[index];
    if (!audio || !target || mediaGone) return;
    pauseMain();
    setActiveIdx(index);
    audio.currentTime = target.startSec;
    void audio.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
  };

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || !activeClips.length || mediaGone) return;
    if (playing) {
      audio.pause();
      setPlaying(false);
    } else {
      const cur = activeClips[activeIdx] ?? activeClips[0]!;
      pauseMain();
      if (audio.currentTime < cur.startSec || audio.currentTime >= cur.endSec - 0.15) {
        audio.currentTime = cur.startSec;
      }
      void audio.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    }
  };

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const onTime = () => {
      const cur = activeClips[activeIdx];
      if (!cur) return;
      if (audio.currentTime >= cur.endSec) {
        if (activeIdx + 1 < activeClips.length) {
          const next = activeClips[activeIdx + 1]!;
          setActiveIdx(activeIdx + 1);
          audio.currentTime = next.startSec;
        } else {
          audio.pause();
          setPlaying(false);
          setActiveIdx(0);
        }
      }
    };
    audio.addEventListener("timeupdate", onTime);
    return () => audio.removeEventListener("timeupdate", onTime);
  }, [activeClips, activeIdx]);

  const generate = async () => {
    setGenerating(true);
    try {
      const { reel } = await api.createHighlightReel(meeting.id, targetSec);
      setSelectedId(reel.id);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
    } catch (e) {
      toast.error(e);
    } finally {
      setGenerating(false);
    }
  };

  const saveClips = async () => {
    if (!current) return;
    setSaving(true);
    try {
      const kept = clips.filter((_, i) => enabled[i] !== false).map((c, idx) => ({ ...c, idx }));
      await api.updateHighlightReel(meeting.id, current.id, kept);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      setDirty(false);
      toast.show(t("common.saved"));
    } catch (e) {
      toast.error(e);
    } finally {
      setSaving(false);
    }
  };

  const removeReel = async (id: string) => {
    try {
      await api.deleteHighlightReel(meeting.id, id);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
      if (selectedId === id) setSelectedId(null);
    } catch (e) {
      toast.error(e);
    }
  };

  const moveClip = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= clips.length) return;
    const next = [...clips];
    [next[i], next[j]] = [next[j]!, next[i]!];
    const nextEn = [...enabled];
    [nextEn[i], nextEn[j]] = [nextEn[j]!, nextEn[i]!];
    setClips(next);
    setEnabled(nextEn);
    setDirty(true);
  };

  // Export state
  const [exporting, setExporting] = useState<{ kind: "audio" | "video"; pct: number } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => exportAbortRef.current?.abort(), []);

  const downloadAudio = async () => {
    if (!activeClips.length || mediaGone) return;
    setExporting({ kind: "audio", pct: 0.05 });
    try {
      const { blob, ext } = await exportHighlightAudio(meeting, activeClips, (pct) => setExporting({ kind: "audio", pct }));
      downloadBlob(`${safeFileName(meeting.title)}-highlights.${ext}`, blob);
      toast.show(t("highlights.audioExported"));
    } catch (e) {
      toast.error(e);
    } finally {
      setExporting(null);
    }
  };

  const downloadVideo = async () => {
    if (!activeClips.length || mediaGone) return;
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;
    setExporting({ kind: "video", pct: 0.02 });
    try {
      const { blob, ext } = await exportHighlightVideo(
        meeting,
        activeClips,
        (pct) => setExporting({ kind: "video", pct }),
        ctrl.signal,
      );
      downloadBlob(`${safeFileName(meeting.title)}-highlights.${ext}`, blob);
      toast.show(t("highlights.videoExported"));
    } catch (e) {
      if (!ctrl.signal.aborted) toast.error(e);
    } finally {
      setExporting(null);
    }
  };

  const busy = current?.status === "queued" || current?.status === "running";

  return (
    <Modal wide title={t("highlights.title")} onClose={onClose}>
      <div className="hl-shell">
        <div className="hl-toolbar">
          <div className="hl-dur-picks" role="group" aria-label={t("highlights.targetLength")}>
            {[60, 120, 180].map((sec) => (
              <button
                key={sec}
                type="button"
                className={`btn btn-sm ${targetSec === sec ? "btn-ink" : "btn-ghost"}`}
                onClick={() => setTargetSec(sec)}
              >
                {t("highlights.seconds", { n: sec })}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={generate} disabled={generating || busy}>
            {generating || busy ? <span className="spinner" /> : <Sparkles />}
            {reels.length ? t("highlights.regenerate") : t("highlights.generate")}
          </button>
          {current && !busy && (
            <button type="button" className="icon-btn sm" onClick={() => removeReel(current.id)} title={t("common.delete")} aria-label={t("common.delete")}>
              <Trash2 />
            </button>
          )}
        </div>

        {busy && (
          <div className="callout" role="status">
            <span className="spinner" />
            <div>{t("highlights.generating")}</div>
          </div>
        )}

        {!current && !busy && (
          <div className="empty" style={{ padding: "36px 16px" }}>
            <Clapperboard style={{ width: 32, height: 32, opacity: 0.5, marginBottom: 8 }} />
            <h3>{t("highlights.emptyTitle")}</h3>
            <p className="muted">{t("highlights.emptyBody")}</p>
          </div>
        )}

        {current?.status === "failed" && (
          <div className="callout danger">
            <div>{current.error || t("common.error")}</div>
          </div>
        )}

        {current?.status === "done" && (
          <>
            {!mediaGone && <audio ref={audioRef} src={mediaUrl.audio(meeting.id)} preload="metadata" />}

            {/* Visual Stage */}
            {activeClip && (
              <div className="hl-stage">
                <div className="hl-stage-head">
                  <span className="hl-stage-badge mono">
                    {activeIdx + 1}/{activeClips.length} · {clock(activeClip.startSec)}–{clock(activeClip.endSec)}
                  </span>
                  <span className="hl-stage-label">{activeClip.label}</span>
                  <span className="hl-stage-total mono">{t("highlights.totalLength", { t: clock(totalSec) })}</span>
                </div>
                {activeClip.slideId ? (
                  <div className="hl-stage-slide">
                    <img src={slideUrl(meeting.id, activeClip.slideId)} alt={activeClip.label} />
                  </div>
                ) : null}
                <div className="hl-stage-caption">
                  {activeClip.speaker && <span className="hl-stage-speaker">{activeClip.speaker}</span>}
                  <p className="hl-stage-quote">{activeClip.quote}</p>
                  {activeClip.reason && <p className="hl-stage-reason muted">{activeClip.reason}</p>}
                </div>
                <div className="hl-stage-controls">
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={mediaGone || activeIdx <= 0}
                    onClick={() => playClipAt(Math.max(0, activeIdx - 1))}
                    aria-label={t("highlights.prev")}
                  >
                    <SkipBack />
                  </button>
                  <button type="button" className="btn btn-primary" disabled={mediaGone} onClick={togglePlay}>
                    {playing ? <Pause /> : <Play />} {playing ? t("highlights.pause") : t("highlights.playReel")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={mediaGone || activeIdx + 1 >= activeClips.length}
                    onClick={() => playClipAt(Math.min(activeClips.length - 1, activeIdx + 1))}
                    aria-label={t("highlights.next")}
                  >
                    <SkipForward />
                  </button>
                  <div className="hl-export-group">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={mediaGone || !activeClips.length || !!exporting}
                      onClick={downloadAudio}
                    >
                      {exporting?.kind === "audio" ? <span className="spinner" /> : <Music />}
                      {exporting?.kind === "audio"
                        ? `${Math.round(exporting.pct * 100)}%`
                        : t("highlights.downloadAudio")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ink"
                      disabled={mediaGone || !activeClips.length || !!exporting}
                      onClick={downloadVideo}
                    >
                      {exporting?.kind === "video" ? <span className="spinner" /> : <Film />}
                      {exporting?.kind === "video"
                        ? `${Math.round(exporting.pct * 100)}%`
                        : t("highlights.downloadVideo")}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Editable Clip List */}
            <div className="hl-clips-head">
              <h4>{t("highlights.clipsHeading", { n: activeClips.length })}</h4>
              {dirty && (
                <button type="button" className="btn btn-sm btn-ink" onClick={saveClips} disabled={saving}>
                  {saving ? <span className="spinner" /> : <Check />} {t("common.save")}
                </button>
              )}
            </div>
            <ul className="hl-clip-list">
              {clips.map((c, idx) => {
                const isOn = enabled[idx] !== false;
                const activePos = activeClips.indexOf(c);
                const isPlayingThis = activePos >= 0 && activePos === activeIdx;
                return (
                  <li key={`${c.startSec}-${idx}`} className={`hl-clip-row ${isOn ? "" : "is-off"} ${isPlayingThis ? "is-active" : ""}`}>
                    <input
                      type="checkbox"
                      checked={isOn}
                      onChange={(e) => {
                        const next = [...enabled];
                        next[idx] = e.target.checked;
                        setEnabled(next);
                        setDirty(true);
                      }}
                      aria-label={c.label}
                    />
                    <div className="hl-clip-body">
                      <div className="hl-clip-meta">
                        <button
                          type="button"
                          className="ts-link mono"
                          onClick={() => {
                            if (activePos >= 0 && !mediaGone) playClipAt(activePos);
                            else {
                              seek(c.startSec, true);
                              onClose();
                            }
                          }}
                        >
                          {clock(c.startSec)}–{clock(c.endSec)}
                        </button>
                        <strong>{c.label}</strong>
                        {c.speaker && <span className="pill">{c.speaker}</span>}
                      </div>
                      <p className="hl-clip-quote">{c.quote}</p>
                    </div>
                    <div className="hl-clip-order">
                      <button type="button" className="icon-btn sm" disabled={idx === 0} onClick={() => moveClip(idx, -1)} aria-label="Move up">
                        <ArrowUp />
                      </button>
                      <button type="button" className="icon-btn sm" disabled={idx === clips.length - 1} onClick={() => moveClip(idx, 1)} aria-label="Move down">
                        <ArrowDown />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {mediaGone && <p className="field-hint">{t("highlights.mediaGoneNote")}</p>}
          </>
        )}
      </div>
    </Modal>
  );
}
