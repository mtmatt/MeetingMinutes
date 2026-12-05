/**
 * Telling someone who is on another tab (usually the meeting itself) that a
 * recording source dropped out: the recording page is out of sight while it
 * records, so its on-page alert alone goes unnoticed.
 *
 * - The tab's title says "recording" and, when something is wrong, what is.
 * - A new dropout while the page is out of sight brings up a system
 *   notification (if allowed; asked for when recording starts) and plays a
 *   short chime.
 */
import { useEffect, useRef } from "react";
import { useI18n } from "../i18n";
import type { SourceKind } from "../lib/recorder";
import type { RecordingController } from "../lib/useRecording";
import { revealSource, sourceAlert } from "./Recorder";

/** Two soft notes, played in this page only (never mixed into the recording). */
function chime() {
  try {
    const ctx = new AudioContext();
    const at = ctx.currentTime;
    [880, 660].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, at + i * 0.18);
      gain.gain.linearRampToValueAtTime(0.15, at + i * 0.18 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, at + i * 0.18 + 0.3);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at + i * 0.18);
      osc.stop(at + i * 0.18 + 0.32);
    });
    setTimeout(() => void ctx.close().catch(() => undefined), 1000);
  } catch {
    /* no audio output: the title and notification still say it */
  }
}

function notify(title: string, body: string, kind: SourceKind): Notification | null {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return null;
  try {
    const n = new Notification(title, { body, tag: "mm-recording-source", requireInteraction: true });
    n.onclick = () => {
      window.focus();
      revealSource(kind);
      n.close();
    };
    return n;
  } catch {
    /* some browsers only allow notifications from a service worker */
    return null;
  }
}

export function useRecordingAlerts(rec: RecordingController) {
  const { t } = useI18n();
  const live = rec.phase === "recording" || rec.phase === "paused";
  const alert = live ? sourceAlert(rec.health, t) : null;

  // The title the page had before recording, put back when it ends.
  const original = useRef<string | null>(null);
  const titlePrefix = alert ? `⚠ ${alert.text}` : live ? `● ${t(rec.phase === "paused" ? "recorder.paused" : "recorder.recording")}` : null;
  useEffect(() => {
    if (titlePrefix === null) {
      if (original.current !== null) document.title = original.current;
      original.current = null;
      return;
    }
    original.current ??= document.title;
    document.title = `${titlePrefix} · ${original.current}`;
  }, [titlePrefix]);
  useEffect(
    () => () => {
      if (original.current !== null) document.title = original.current;
    },
    [],
  );

  // One notification per dropout; a source that comes back and drops again is notified again.
  const notified = useRef(new Set<SourceKind>());
  // The notification on screen, closed once nothing it is about is still wrong.
  const shown = useRef<Notification | null>(null);
  const interrupted = live ? rec.health.interrupted : [];
  // A string, so the effect runs when the set of dropped sources changes, not on every render.
  const key = interrupted.join(",");
  useEffect(() => {
    for (const k of notified.current) if (!interrupted.includes(k)) notified.current.delete(k);
    if (interrupted.length === 0) {
      shown.current?.close();
      shown.current = null;
    }
    const fresh = interrupted.filter((k) => !notified.current.has(k));
    if (fresh.length === 0) return;
    fresh.forEach((k) => notified.current.add(k));
    if (!document.hidden || !alert) return;
    shown.current?.close();
    shown.current = notify(alert.text, t("recorder.notifyBody"), fresh[0]!);
    chime();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a change in which sources dropped out matters
  }, [key]);
  useEffect(() => () => shown.current?.close(), []);
}
