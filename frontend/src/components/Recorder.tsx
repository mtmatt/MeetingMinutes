import { AlertTriangle, Headphones, Hourglass, Mic, MonitorSpeaker, RotateCcw, Trash2, UserCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n, type TKey } from "../i18n";
import { clock, dateTime } from "../lib/format";
import { listMicrophones, recorderSupport, type RecordSource, type SourceKind, type SourceState } from "../lib/recorder";
import { deleteRecording, listRecordings, loadRecording, loadSlides, type RecordingMeta } from "../lib/recordingStore";
import { SilentTabOption, useSilentTabChoice } from "./SilentTabOption";
import { SlideOption, useSlidesChoice } from "./SlideOption";
import { SlideStrip } from "./SlideStrip";
import { finishSlides } from "../lib/slides";
import { fileForRecording, type RecordedFile, type RecordingController, type SourceHealth } from "../lib/useRecording";
import { useAuth } from "../lib/auth";
import { useConfirm } from "./Modal";

/** Live input level, drawn without re-rendering React on every frame. */
function Meter({ read, silentHint }: { read: () => number | null; silentHint?: string }) {
  const fillRef = useRef<HTMLSpanElement>(null);
  const [silentFor, setSilentFor] = useState(0);
  // The page re-renders every 250 ms (clock); keep the animation loop and its
  // silence counter alive across renders by reading through a ref.
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    let raf = 0;
    let smoothed = 0;
    let lastLoud = performance.now();
    let lastReport = 0;
    const tick = (now: number) => {
      const v = readRef.current() ?? 0;
      // Peak hold with a slow fall, so bursty input reads as a steady level.
      smoothed = Math.max(v, smoothed * 0.965);
      if (fillRef.current) fillRef.current.style.transform = `scaleX(${smoothed})`;
      if (v > 0.25) lastLoud = now;
      if (now - lastReport > 1000) {
        lastReport = now;
        setSilentFor(Math.floor((now - lastLoud) / 1000));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <>
      <span className="meter-track">
        <span className="meter-fill" ref={fillRef} />
      </span>
      {silentHint && silentFor >= 20 && <span className="meter-hint">{silentHint}</span>}
    </>
  );
}

/** "Mic only", "Meeting audio only", "No audio source", or null when every source is recording. */
export function sourceScope(h: SourceHealth, t: (k: TKey) => string): string | null {
  if (h.complete) return null;
  if (h.capturing.length === 0) return t("recorder.scopeNone");
  if (h.capturing.length === 1 && h.expected.length > 1) return t(h.capturing[0] === "mic" ? "recorder.scopeMicOnly" : "recorder.scopeMeetingOnly");
  return null;
}

/** An unexpected dropout that needs attention (warn), or a source gone quiet (soft). */
export function sourceAlert(h: SourceHealth, t: (k: TKey) => string): { text: string; kind: "warn" | "soft"; target: SourceKind } | null {
  const [first] = h.interrupted;
  if (first) {
    if (h.interrupted.length > 1) return { text: t("recorder.alertAllEnded"), kind: "warn", target: first };
    return { text: t(first === "meeting" ? "recorder.alertMeetingEnded" : "recorder.alertMicEnded"), kind: "warn", target: first };
  }
  const [quiet] = h.silent;
  if (quiet) return { text: t(quiet === "meeting" ? "recorder.alertMeetingSilent" : "recorder.alertMicSilent"), kind: "soft", target: quiet };
  return null;
}

/** Bring a source's row into view and put focus on its first action. */
export function revealSource(kind: SourceKind) {
  const row = document.getElementById(`source-row-${kind}`);
  if (!row) return;
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
}

const STATUS_KEY: Record<SourceState["status"], TKey> = {
  live: "recorder.connected",
  muted: "recorder.muted",
  ended: "recorder.disconnected",
};

/** One input: name, connection state, level, and what to do if it dropped out. */
function SourceRow({
  kind,
  state,
  rec,
  canDrop,
  paused,
  dropped,
}: {
  kind: SourceKind;
  state: SourceState | undefined;
  rec: RecordingController;
  canDrop: boolean;
  paused: boolean;
  dropped: boolean;
}) {
  const { t } = useI18n();
  const status = state?.status ?? "live";
  const waiting = rec.awaiting === kind;
  if (dropped) {
    // Left out on purpose: say so, and offer to bring it back.
    return (
      <div className="source-row off" id={`source-row-${kind}`}>
        <span className="source-row-name">
          {kind === "meeting" ? <MonitorSpeaker /> : <Mic />}
          {kind === "meeting" ? t("recorder.meterMeeting") : t("recorder.meterMic")}
        </span>
        <span className="source-row-status">
          <span className="pill">{t("recorder.notUsed")}</span>
          <span className="source-row-detail">{kind === "meeting" ? t("recorder.droppedMeeting") : t("recorder.droppedMic")}</span>
        </span>
        <div className="source-row-actions">
          {waiting ? (
            <span className="rec-waiting-inline">
              <Hourglass /> {kind === "meeting" ? t("recorder.awaitShareShort") : t("recorder.awaitMicShort")}
            </span>
          ) : (
            <button type="button" className="btn btn-sm" onClick={() => void rec.reconnect(kind)}>
              {kind === "meeting" ? t("recorder.addMeetingBack") : t("recorder.addMicBack")}
            </button>
          )}
        </div>
      </div>
    );
  }
  const icon = kind === "meeting" ? <MonitorSpeaker /> : <Mic />;
  const name = kind === "meeting" ? t("recorder.meterMeeting") : t("recorder.meterMic");
  const detail = kind === "meeting" ? t("recorder.meetingSourceLabel") : state?.label || t("recorder.micDefault");
  const playback = kind === "meeting" && status !== "ended" ? rec.tabPlayback : null;
  const read = kind === "meeting" ? () => rec.levels().meeting : () => rec.levels().mic;
  return (
    <div className={`source-row ${status}`} id={`source-row-${kind}`}>
      <span className="source-row-name">
        {icon}
        {name}
      </span>
      <span className="source-row-status">
        <span className={`pill ${status === "live" ? "ok" : status === "muted" ? "warn" : "danger"}`}>
          <span className="dot" />
          {t(STATUS_KEY[status])}
        </span>
        <span className="source-row-detail">{detail}</span>
      </span>
      {status !== "ended" ? (
        <Meter read={read} silentHint={kind === "meeting" && !paused ? t("recorder.meetingSilent") : undefined} />
      ) : (
        <div className="source-row-ended">
          <p>{kind === "meeting" ? t("recorder.meetingEnded") : t("recorder.micEnded")}</p>
          {waiting ? (
            <p className="rec-waiting-inline">
              <Hourglass /> {kind === "meeting" ? t("recorder.awaitShare") : t("recorder.awaitMic")}
            </p>
          ) : (
          <div className="source-row-actions">
            <button type="button" className="btn btn-sm btn-ink" onClick={() => void rec.reconnect(kind)}>
              {kind === "meeting" ? t("recorder.reselectTab") : t("recorder.reconnectMic")}
            </button>
            {canDrop && (
              <button type="button" className="btn btn-sm" onClick={() => rec.dropSource(kind)}>
                {kind === "meeting" ? t("recorder.continueMicOnly") : t("recorder.continueWithoutMic")}
              </button>
            )}
          </div>
          )}
        </div>
      )}
      {playback && (
        <div className="source-row-sound">
          <label className="switch">
            <input type="checkbox" checked={playback.silent} disabled={waiting} onChange={(e) => void rec.setSilentTab(e.target.checked)} />
            <span className="switch-track" />
            <span className="switch-label">{t("recorder.silentTabNow")}</span>
          </label>
          {waiting ? (
            <span className="rec-waiting-inline">
              <Hourglass /> {t("recorder.awaitShareShort")}
            </span>
          ) : (
            <span className="field-hint">{t(playback.silent ? "recorder.silentTabOn" : playback.needsShare ? "recorder.silentTabNeedsShare" : "recorder.silentTabOff")}</span>
          )}
        </div>
      )}
    </div>
  );
}

/** Value of the "no microphone" choice in the microphone menu. */
const NO_MIC = "none";

export function Recorder({ rec, onRecorded }: { rec: RecordingController; onRecorded: (r: RecordedFile) => Promise<void> }) {
  const { t, locale } = useI18n();
  const { user } = useAuth();
  const confirm = useConfirm();
  const support = useRef(recorderSupport()).current;
  const [speakerDraft, setSpeakerDraft] = useState("");
  const recentSpeakerNames = Array.from(new Set(rec.speakerHints.map((h) => h.name))).slice(0, 8);
  const [source, setSource] = useState<RecordSource>(support.meeting ? "meeting" : "mic");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState<string>("");
  // "No microphone" exists only for meeting recordings; a microphone recording always needs one.
  const noMic = source === "meeting" && micId === NO_MIC;
  const [pending, setPending] = useState<RecordingMeta[]>([]);
  const [captureSlides, setCaptureSlides] = useSlidesChoice();
  const [silentTab, setSilentTab] = useSilentTabChoice();

  const refreshMics = useCallback(async () => {
    setMics(await listMicrophones().catch(() => []));
  }, []);

  useEffect(() => {
    void refreshMics();
    void listRecordings(user?.id ?? "")
      .then(setPending)
      .catch(() => setPending([]));
    navigator.mediaDevices?.addEventListener?.("devicechange", refreshMics);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", refreshMics);
  }, [refreshMics, user?.id]);

  // Device names become available once microphone permission is granted.
  useEffect(() => {
    if (rec.phase === "recording") void refreshMics();
  }, [rec.phase, refreshMics]);

  const [restoring, setRestoring] = useState(false);
  const restore = async (m: RecordingMeta) => {
    setRestoring(true);
    try {
      await open(m);
    } finally {
      setRestoring(false);
    }
  };
  const open = async (m: RecordingMeta) => {
    const blob = await loadRecording(m.id);
    if (!blob) {
      await deleteRecording(m.id);
      setPending((p) => p.filter((x) => x.id !== m.id));
      return;
    }
    // Stored as they were taken: cut to the slide and made compact, as a finished recording's are.
    const slides = await finishSlides(await loadSlides(m.id).catch(() => []), m.slideRegion ?? null);
    await onRecorded({ file: await fileForRecording(blob, m), recordingId: m.id, startedAt: m.startedAt, source: m.source, durationMs: m.durationMs, slides, cuts: m.cuts, uploads: m.uploads });
  };

  const dropPending = async (m: RecordingMeta) => {
    if (!(await confirm({ title: t("recorder.discardTitle"), body: t("recorder.discardBody"), confirmLabel: t("recorder.discard"), danger: true }))) return;
    await deleteRecording(m.id);
    setPending((p) => p.filter((x) => x.id !== m.id));
  };

  const discard = async () => {
    if (!(await confirm({ title: t("recorder.discardTitle"), body: t("recorder.discardBody"), confirmLabel: t("recorder.discard"), danger: true }))) return;
    await rec.discard();
  };

  if (rec.phase === "recording" || rec.phase === "paused" || rec.phase === "finishing") {
    const paused = rec.phase === "paused";
    const h = rec.health;
    const shown = h.expected.filter((k) => rec.sources[k] || h.dropped.includes(k));
    const allEnded = h.capturing.length === 0 && h.interrupted.length > 0;
    const scope = sourceScope(h, t);
    let saveLine: ReactNode;
    if (rec.saveFailed) {
      saveLine = (
        <div className="callout warn" role="alert">
          <AlertTriangle />
          <div>{t("recorder.saveFailed")}</div>
        </div>
      );
    } else {
      saveLine = (
        <p className="rec-saved">
          {rec.savedMs != null ? t("recorder.savedUpTo", { t: clock(rec.savedMs / 1000, true) }) : t("recorder.savingLocally")}
        </p>
      );
    }
    return (
      <div className="recorder live" aria-live="polite">
        <div className="recorder-top">
          <span className={`rec-status ${paused ? "paused" : ""}`}>
            <span className="rec-dot" />
            {rec.phase === "finishing" ? t("recorder.finishing") : paused ? t("recorder.paused") : t("recorder.recording")}
            {scope && <span className="rec-scope">{scope}</span>}
          </span>
        </div>
        <div className="rec-clock">{clock(rec.elapsedMs / 1000, true)}</div>
        <div className="source-rows">
          {shown.map((k) => (
            <SourceRow
              key={k}
              kind={k}
              state={rec.sources[k]}
              rec={rec}
              paused={paused}
              dropped={h.dropped.includes(k)}
              canDrop={h.capturing.length + h.interrupted.length > 1}
            />
          ))}
        </div>
        {rec.reconnectError && (
          <div className="callout danger" role="alert">
            <AlertTriangle />
            <div>{t(rec.reconnectError)}</div>
          </div>
        )}
        {allEnded && (
          <div className="callout warn" role="alert">
            <AlertTriangle />
            <div>{t("recorder.allEnded")}</div>
          </div>
        )}
        {rec.slides && (
          <div className="rec-slides" aria-live="polite">
            <p className="rec-slides-head">
              <strong>{t("slides.recordingCount", { n: rec.slides.length })}</strong>
              <span className="faint">{rec.slides.length ? t("slides.recordingRemoveHint") : t("slides.recordingWaiting")}</span>
            </p>
            <SlideStrip slides={rec.slides} onRemove={rec.removeSlide} live />
          </div>
        )}
        <div className="rec-speaker-tagger">
          <div className="rec-speaker-tagger-head">
            <UserCheck style={{ width: 15, height: 15 }} />
            <strong>{t("flywheel.liveSpeakerTitle")}</strong>
            <span className="faint">{t("flywheel.liveSpeakerHint", { n: rec.speakerHints.length })}</span>
          </div>
          <div className="rec-speaker-tagger-row">
            <input
              className="input"
              value={speakerDraft}
              maxLength={60}
              placeholder={t("flywheel.liveSpeakerPlaceholder")}
              onChange={(e) => setSpeakerDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (speakerDraft.trim()) {
                    rec.tagSpeaker(speakerDraft);
                    setSpeakerDraft("");
                  }
                }
              }}
            />
            <button
              type="button"
              className="btn btn-sm btn-ink"
              disabled={!speakerDraft.trim()}
              onClick={() => {
                rec.tagSpeaker(speakerDraft);
                setSpeakerDraft("");
              }}
            >
              {t("flywheel.tagNow")}
            </button>
          </div>
          {recentSpeakerNames.length > 0 && (
            <div className="rec-speaker-chips">
              {recentSpeakerNames.map((n) => (
                <button key={n} type="button" className="btn btn-sm" onClick={() => rec.tagSpeaker(n)}>
                  {n}
                </button>
              ))}
            </div>
          )}
        </div>
        {saveLine}
        <div className="rec-card-foot">
          <button type="button" className="btn btn-sm btn-ghost btn-danger" onClick={discard} disabled={rec.phase === "finishing"}>
            <Trash2 /> {t("recorder.discard")}
          </button>
          <span className="faint">{t("recorder.controlsBelow")}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="recorder">
      {pending.length > 0 && (
        <div className="rec-recover">
          <RotateCcw />
          <div className="rec-recover-main">
            <strong>{t("recorder.recoverTitle")}</strong>
            <span className="faint">{t("recorder.recoverScope")}</span>
            {pending.map((m) => (
              <div key={m.id} className="rec-recover-item">
                <span>
                  {t("recorder.recoverItem", { when: dateTime(m.startedAt, locale), length: clock(m.durationMs / 1000) })}
                  {!!m.cuts?.length && <span className="faint"> · {t("trim.edited")}</span>}
                  {!m.finished && <span className="faint"> · {t("recorder.interrupted")}</span>}
                </span>
                <span className="rec-recover-actions">
                  <button type="button" className="btn btn-sm btn-ink" onClick={() => void restore(m)} disabled={restoring}>
                    {t("recorder.useRecording")}
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => dropPending(m)} disabled={restoring}>
                    {t("recorder.discard")}
                  </button>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {!support.secure ? (
        <div className="callout warn">
          <AlertTriangle />
          <div>{t("recorder.errInsecure")}</div>
        </div>
      ) : (
        <>
          <div className="source-grid" role="radiogroup" aria-label={t("recorder.sourceLabel")}>
            <button
              type="button"
              role="radio"
              aria-checked={source === "meeting"}
              className="source-option"
              disabled={!support.meeting}
              onClick={() => setSource("meeting")}
            >
              <MonitorSpeaker />
              <span className="source-option-name">{t("recorder.sourceMeeting")}</span>
              <span className="source-option-desc">{support.meeting ? t("recorder.sourceMeetingDesc") : t("recorder.meetingUnsupported")}</span>
            </button>
            <button type="button" role="radio" aria-checked={source === "mic"} className="source-option" onClick={() => setSource("mic")}>
              <Mic />
              <span className="source-option-name">{t("recorder.sourceMic")}</span>
              <span className="source-option-desc">{t("recorder.sourceMicDesc")}</span>
            </button>
          </div>

          {source === "meeting" && (
            <div className="rec-howto">
              <p className="rec-audio-only">{t(captureSlides ? "slides.audioAndSlides" : "recorder.audioOnly")}</p>
              <ol className="rec-steps">
                <li>{t("recorder.step1")}</li>
                <li>{t("recorder.step2")}</li>
                {/* Headphones only matter when a microphone could pick up the speakers. */}
                {!noMic && !silentTab && (
                  <li>
                    <Headphones /> {t("recorder.step3")}
                  </li>
                )}
              </ol>
              {noMic && <p className="rec-nomic-note">{t("recorder.noMicNote")}</p>}
              <SilentTabOption checked={silentTab} onChange={setSilentTab} />
              <SlideOption kind="record" checked={captureSlides} onChange={setCaptureSlides} />
            </div>
          )}

          <div className="field">
            <label htmlFor="mic">{t("recorder.micLabel")}</label>
            <select
              id="mic"
              className="select rec-mic"
              value={micId === NO_MIC && source !== "meeting" ? "" : micId}
              onChange={(e) => setMicId(e.target.value)}
            >
              <option value="">{t("recorder.micDefault")}</option>
              {mics
                .filter((m) => m.deviceId && m.deviceId !== "default")
                .map((m, i) => (
                  <option key={m.deviceId} value={m.deviceId}>
                    {m.label || t("recorder.micN", { n: i + 1 })}
                  </option>
                ))}
              {source === "meeting" && <option value={NO_MIC}>{t("recorder.micNone")}</option>}
            </select>
          </div>

          {rec.error && (
            <div className="callout danger" role="alert">
              <AlertTriangle />
              <div>{t(rec.error)}</div>
            </div>
          )}

          {rec.phase === "starting" && rec.awaiting && (
            <div className="rec-waiting" role="status" aria-live="polite">
              <Hourglass />
              <div>
                <strong>{rec.awaiting === "meeting" ? t("recorder.awaitShareTitle") : t("recorder.awaitMicTitle")}</strong>
                <p>{rec.awaiting === "meeting" ? t("recorder.awaitShare") : t("recorder.awaitMic")}</p>
                {rec.awaiting === "meeting" && <p className="faint">{t("recorder.awaitCancelNote")}</p>}
              </div>
            </div>
          )}

          <div className="rec-start">
            <button type="button" className="btn btn-primary btn-lg" onClick={() => void rec.start(source, micId && micId !== NO_MIC ? micId : undefined, !noMic, captureSlides, silentTab)} disabled={rec.phase === "starting" || restoring}>
              {rec.phase === "starting" ? <span className="spinner" /> : <span className="rec-dot static" />}
              {rec.error ? t("recorder.tryAgain") : source === "meeting" ? t("recorder.startMeeting") : t("recorder.startMic")}
            </button>
            <p className="faint">{t("recorder.consent")}</p>
          </div>
        </>
      )}
    </div>
  );
}
