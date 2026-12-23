import fixWebmDuration from "fix-webm-duration";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TKey } from "../i18n";
import { MeetingRecorder, RecorderError, extensionFor, type RecordSource, type SourceKind, type SourceState, type TabPlayback } from "./recorder";
import { useAuth } from "./auth";
import { deleteRecording, type RecordingMeta, type RecordingUpload } from "./recordingStore";
import type { TimeRange } from "./cuts";
import type { CapturedSlide } from "./slides";
import type { SpeakerHint } from "../api/types";

/**
 * Ask once for notifications, so a source dropping out can be reported while
 * this page is out of sight. Called from the click that starts a recording.
 *
 * Never waited for: a prompt that is left unanswered (or that the browser
 * shows only as an icon) stays pending for good, and recording must not hang
 * on something optional.
 */
function askToNotify() {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return;
  try {
    // Older Safari returns nothing and takes a callback instead.
    void Promise.resolve(Notification.requestPermission()).catch(() => undefined);
  } catch {
    /* not allowed here: the tab title and the chime still tell of a dropout */
  }
}

export type RecordingPhase = "idle" | "starting" | "recording" | "paused" | "finishing";

/** Which inputs the recording is actually getting, compared with what it was started with. */
export interface SourceHealth {
  /** Sources the recording was started with. */
  expected: SourceKind[];
  /** Connected (live or temporarily silent) and in the mix. */
  capturing: SourceKind[];
  /** Dropped out unexpectedly and not yet dealt with. */
  interrupted: SourceKind[];
  /** The person chose to continue without these. */
  dropped: SourceKind[];
  /** Connected but delivering no signal. */
  silent: SourceKind[];
  /** Everything it was started with is being recorded. */
  complete: boolean;
}

export interface RecordedFile {
  file: File;
  recordingId: string;
  startedAt: number;
  source: RecordSource;
  durationMs: number;
  /** Slides picked from the shared tab (empty when that was off). */
  slides: CapturedSlide[];
  /** On-screen / live-tagged speaker hints captured during recording. */
  speakerHints?: SpeakerHint[];
  /** Parts the person cut out of it. A recording just restored still has them in `file`. */
  cuts?: TimeRange[];
  /** A restored recording's earlier uploads that were not seen to finish. */
  uploads?: RecordingUpload[];
}

export const RECORDER_ERRORS: Record<RecorderError["code"], TKey> = {
  insecure: "recorder.errInsecure",
  unsupported: "recorder.errUnsupported",
  "mic-denied": "recorder.errMicDenied",
  "mic-missing": "recorder.errMicMissing",
  "share-cancelled": "recorder.errShareCancelled",
  "share-needs-click": "recorder.errShareNeedsClick",
  "no-tab-audio": "recorder.errNoTabAudio",
  failed: "recorder.errFailed",
};

/**
 * The recording as a file to preview, upload or download. Chrome's MediaRecorder
 * writes WebM without a duration, so players show no length (and some cannot
 * seek); the known duration is written into the header here.
 */
export async function fileForRecording(blob: Blob, meta: RecordingMeta): Promise<File> {
  const d = new Date(meta.startedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
  let data = blob;
  if (meta.mimeType.includes("webm") && meta.durationMs > 0) {
    // Returns the original blob unchanged if the header cannot be parsed.
    data = await fixWebmDuration(blob, meta.durationMs, { logger: false }).catch(() => blob);
  }
  return new File([data], `recording ${stamp}.${extensionFor(meta.mimeType)}`, { type: blob.type, lastModified: meta.startedAt });
}

/**
 * Recording state shared by the recorder card and the page's bottom bar, so
 * pause / stop stay reachable wherever the page is scrolled.
 */
export function useRecording() {
  const rec = useRef<MeetingRecorder | null>(null);
  const { user } = useAuth();
  const ownerRef = useRef<string | undefined>(user?.id);
  ownerRef.current = user?.id;
  const [phase, setPhase] = useState<RecordingPhase>("idle");
  const [source, setSource] = useState<RecordSource>("meeting");
  const [elapsedMs, setElapsedMs] = useState(0);
  /** Recorded time durably written to browser storage. */
  const [savedMs, setSavedMs] = useState<number | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [sources, setSources] = useState<Partial<Record<SourceKind, SourceState>>>({});
  const [error, setError] = useState<TKey | null>(null);
  /** Error from trying to reconnect a source mid-recording. */
  const [reconnectError, setReconnectError] = useState<TKey | null>(null);
  /** Sources the person chose to continue without. */
  const [dropped, setDropped] = useState<SourceKind[]>([]);
  /** A browser permission prompt (share dialog, microphone) is open. */
  const [awaiting, setAwaiting] = useState<SourceKind | null>(null);
  /** Slides picked from the shared tab so far (null: not picking slides). */
  const [slides, setSlides] = useState<CapturedSlide[] | null>(null);
  /** Live-tagged or detected active speaker hints during this recording. */
  const [speakerHints, setSpeakerHints] = useState<SpeakerHint[]>([]);
  const hintsRef = useRef<SpeakerHint[]>([]);
  hintsRef.current = speakerHints;
  /** Whether the shared tab plays on this computer (null: not something that can be chosen now). */
  const [tabPlayback, setTabPlayback] = useState<TabPlayback | null>(null);

  const active = phase === "recording" || phase === "paused" || phase === "finishing" || phase === "starting";

  useEffect(() => {
    if (phase !== "recording" && phase !== "paused") return;
    const id = setInterval(() => setElapsedMs(rec.current?.elapsedMs() ?? 0), 250);
    return () => clearInterval(id);
  }, [phase]);

  // Stop capturing if the page goes away mid-recording; saved chunks remain restorable.
  useEffect(() => () => void rec.current?.stop().catch(() => undefined), []);

  /**
   * `withMic: false` (meeting recordings) leaves the microphone out; it can be added later.
   * `captureSlides` (meeting recordings): also keep a picture of the shared tab at each new slide.
   * `silentTab` (meeting recordings): mute the shared tab on this computer while it is recorded.
   */
  const start = useCallback(async (src: RecordSource, micDeviceId?: string, withMic = true, captureSlides = false, silentTab = false) => {
    setError(null);
    setReconnectError(null);
    setSaveFailed(false);
    setSavedMs(null);
    setSources({});
    setDropped([]);
    setSpeakerHints([]);
    setSource(src);
    const slidesOn = src === "meeting" && captureSlides;
    setSlides(slidesOn ? [] : null);
    setPhase("starting");
    askToNotify();
    try {
      rec.current = await MeetingRecorder.start({
        source: src,
        micDeviceId,
        withMic,
        ownerId: ownerRef.current,
        slides: slidesOn,
        silentTab: src === "meeting" && silentTab,
        onSlides: (list) => setSlides([...list]),
        onSaved: (m) => {
          setSavedMs(m.durationMs);
          setSaveFailed(false);
        },
        onSaveError: () => setSaveFailed(true),
        onSourceChange: (kind, state) => {
          setSources((s) => ({ ...s, [kind]: state }));
          setTabPlayback(rec.current?.tabPlayback() ?? null);
        },
        onAwaitPermission: setAwaiting,
      });
      setAwaiting(null);
      setTabPlayback(rec.current.tabPlayback());
      // Left out on purpose: shown as a choice ("not used"), not as a dropout.
      if (src === "meeting" && !withMic) setDropped(["mic"]);
      setElapsedMs(0);
      setPhase("recording");
    } catch (e) {
      rec.current = null;
      setAwaiting(null);
      setSlides(null);
      setPhase("idle");
      setError(e instanceof RecorderError ? RECORDER_ERRORS[e.code] : "recorder.errFailed");
    }
  }, []);

  const pause = useCallback(() => {
    rec.current?.pause();
    setPhase("paused");
  }, []);

  const resume = useCallback(() => {
    rec.current?.resume();
    setPhase("recording");
  }, []);

  /** Stop and return the finished recording (always complete, from memory). */
  const finish = useCallback(async (): Promise<RecordedFile | null> => {
    const r = rec.current;
    if (!r) return null;
    setPhase("finishing");
    try {
      const { meta, blob, slides: picked } = await r.stop();
      rec.current = null;
      setPhase("idle");
      setSlides(null);
      if (blob.size === 0) {
        setError("recorder.errEmpty");
        await deleteRecording(meta.id).catch(() => undefined);
        return null;
      }
      const pickedHints = [...hintsRef.current];
      setSpeakerHints([]);
      return {
        file: await fileForRecording(blob, meta),
        recordingId: meta.id,
        startedAt: meta.startedAt,
        source: meta.source,
        durationMs: meta.durationMs,
        slides: picked,
        speakerHints: pickedHints,
      };
    } catch {
      rec.current = null;
      setPhase("idle");
      setError("recorder.errFailed");
      return null;
    }
  }, []);

  const discard = useCallback(async () => {
    const r = rec.current;
    rec.current = null;
    setPhase("idle");
    setSlides(null);
    if (r) {
      const { meta } = await r.stop();
      await deleteRecording(meta.id).catch(() => undefined);
    }
  }, []);

  const reconnect = useCallback(async (kind: SourceKind, micDeviceId?: string) => {
    const r = rec.current;
    if (!r) return;
    setReconnectError(null);
    setAwaiting(kind);
    try {
      if (kind === "meeting") await r.reconnectMeeting();
      else await r.reconnectMic(micDeviceId);
      // Back in the mix: no longer a source the person chose to go without.
      setDropped((d) => d.filter((k) => k !== kind));
    } catch (e) {
      setReconnectError(e instanceof RecorderError ? RECORDER_ERRORS[e.code] : "recorder.errFailed");
    } finally {
      setAwaiting(null);
    }
  }, []);

  /** Play the shared tab on this computer, or not, from now on. The recording is the same either way. */
  const setSilentTab = useCallback(async (silent: boolean) => {
    const r = rec.current;
    if (!r) return;
    setReconnectError(null);
    if (silent && r.tabPlayback()?.needsShare) setAwaiting("meeting");
    try {
      await r.setSilentTab(silent);
    } catch (e) {
      // The tab shared so far is still being recorded: nothing was cancelled but the change.
      const code = e instanceof RecorderError ? e.code : "failed";
      if (code !== "share-cancelled") setReconnectError(code === "no-tab-audio" ? "recorder.silentTabNoAudio" : RECORDER_ERRORS[code]);
    } finally {
      // Not for a recording that ended (and perhaps another that began) while the dialog was open.
      if (rec.current === r) {
        setAwaiting(null);
        setTabPlayback(r.tabPlayback());
      }
    }
  }, []);

  /** Continue without a source that dropped out (e.g. only the microphone). */
  const dropSource = useCallback((kind: SourceKind) => {
    rec.current?.drop(kind);
    setSources((s) => {
      const next = { ...s };
      delete next[kind];
      return next;
    });
    setDropped((d) => (d.includes(kind) ? d : [...d, kind]));
  }, []);

  const expected: SourceKind[] = source === "meeting" ? ["meeting", "mic"] : ["mic"];
  const health: SourceHealth = {
    expected,
    capturing: expected.filter((k) => sources[k] && sources[k]!.status !== "ended"),
    interrupted: expected.filter((k) => sources[k]?.status === "ended"),
    dropped: expected.filter((k) => dropped.includes(k)),
    silent: expected.filter((k) => sources[k]?.status === "muted"),
    complete: expected.every((k) => sources[k] && sources[k]!.status !== "ended"),
  };

  const levels = useCallback(() => rec.current?.levels() ?? { mic: null, meeting: null }, []);

  /** Leave out a slide picked during the recording. */
  const removeSlide = useCallback((slot: string) => rec.current?.removeSlide(slot), []);

  /** Stamp who is speaking right now (for automatic diarization alignment + voiceprint enrollment). */
  const tagSpeaker = useCallback((name: string) => {
    const clean = name.trim().slice(0, 60);
    if (!clean || !rec.current) return;
    const at = Math.round((rec.current.elapsedMs() / 1000) * 10) / 10;
    setSpeakerHints((prev) => [...prev, { at, name: clean, confidence: 1 }]);
  }, []);

  return {
    phase,
    active,
    source,
    elapsedMs,
    savedMs,
    saveFailed,
    sources,
    health,
    awaiting,
    error,
    reconnectError,
    setError,
    start,
    pause,
    resume,
    finish,
    discard,
    reconnect,
    dropSource,
    levels,
    slides,
    removeSlide,
    speakerHints,
    tagSpeaker,
    tabPlayback,
    setSilentTab,
  };
}

export type RecordingController = ReturnType<typeof useRecording>;
