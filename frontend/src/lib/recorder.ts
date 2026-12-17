/**
 * In-browser meeting recorder.
 *
 * "meeting" mode records an online meeting running in another browser tab
 * (Google Meet, Teams, Zoom web, ...): the tab's audio carries everyone else,
 * but a meeting tab never plays your own voice back, so the microphone is
 * captured too and both are mixed into one track with Web Audio.
 * "mic" mode records only the microphone (an in-room meeting).
 *
 * Only audio is recorded. Chrome requires a video track for tab sharing; it is
 * requested at 1 fps and never recorded or stored. With "slides" on, the same
 * track is watched in the browser and a picture is kept each time it changes
 * a lot (a new slide); only those pictures are stored, never the video.
 *
 * With "silent" on, the shared tab is muted on this computer while it is
 * recorded (Chrome's suppressLocalAudioPlayback): its sound still reaches the
 * recording, the speakers stay quiet, and every other tab keeps playing. The
 * browser settles that when the tab is shared and it cannot be changed after
 * (applyConstraints reports success and changes nothing), so to let the sound
 * be heard again mid-recording this page plays the captured sound itself.
 *
 * Either source can drop out mid-recording (sharing stopped, headset
 * unplugged). The mix keeps running, so the recording continues with whatever
 * is still connected, and a source can be reconnected into the same recording.
 */
import { appendChunk, deleteRecording, deleteStoredSlide, saveMeta, saveSlide, type RecordingMeta } from "./recordingStore";
import { ScreenWatcher, SlideCollector, type CapturedSlide } from "./slides";

export type RecordSource = "mic" | "meeting";
export type SourceKind = "meeting" | "mic";
export type SourceStatus = "live" | "muted" | "ended";

export interface SourceState {
  status: SourceStatus;
  /** Device name for microphones; empty when the browser does not expose one. */
  label: string;
}

export class RecorderError extends Error {
  constructor(
    readonly code: "insecure" | "unsupported" | "mic-denied" | "mic-missing" | "share-cancelled" | "share-needs-click" | "no-tab-audio" | "failed",
    message: string,
  ) {
    super(message);
  }
}

export interface RecorderSupport {
  secure: boolean;
  mic: boolean;
  /** Tab audio capture: Chromium-based desktop browsers only. */
  meeting: boolean;
}

export function recorderSupport(): RecorderSupport {
  const secure = window.isSecureContext;
  const md = navigator.mediaDevices;
  const hasRecorder = typeof window.MediaRecorder !== "undefined";
  const mic = secure && !!md?.getUserMedia && hasRecorder;
  const ua = navigator.userAgent;
  const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[]; mobile?: boolean } }).userAgentData;
  // Tab audio capture is implemented by Chromium (Chrome, Edge, Brave, Arc...).
  const uaChromium = /Chrome\/|Chromium\/|Edg\//.test(ua) && !/Firefox\//.test(ua);
  const chromium = brands?.brands ? brands.brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/.test(b.brand)) : uaChromium;
  const mobile = brands?.mobile ?? /Android|iPhone|iPad/.test(ua);
  const meeting = mic && !!md?.getDisplayMedia && chromium && !mobile && !/Firefox\//.test(ua);
  return { secure, mic, meeting };
}

function pickMimeType(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((c) => MediaRecorder.isTypeSupported(c)) ?? "";
}

export function extensionFor(mimeType: string): string {
  if (mimeType.startsWith("audio/mp4")) return "m4a";
  if (mimeType.startsWith("audio/ogg")) return "ogg";
  return "weba";
}

/** Whether the browser can mute a shared tab locally while still capturing its sound. */
export function silentTabSupported(): boolean {
  const supported = navigator.mediaDevices?.getSupportedConstraints?.() as (MediaTrackSupportedConstraints & { suppressLocalAudioPlayback?: boolean }) | undefined;
  return !!supported?.suppressLocalAudioPlayback;
}

export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === "audioinput" && d.deviceId !== "communications");
}

function rms(analyser: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
  // Map RMS to a 0..1 meter with a rough dB curve (-60 dB .. 0 dB).
  const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

async function captureTab(slides = false, silent = false): Promise<MediaStream> {
  let tab: MediaStream;
  try {
    tab = await navigator.mediaDevices.getDisplayMedia({
      // Slides need a picture sharp enough to read; otherwise a token one.
      video: slides
        ? { displaySurface: "browser", frameRate: { ideal: 1, max: 2 }, width: { ideal: 1920 }, height: { ideal: 1080 } }
        : { displaySurface: "browser", frameRate: 1, width: 320 },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: silent } as MediaTrackConstraints,
      preferCurrentTab: false,
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
      systemAudio: "include",
      monitorTypeSurfaces: "exclude",
    } as DisplayMediaStreamOptions);
  } catch (e) {
    // A browser may only open the share dialog shortly after a click, and the
    // prompts before it (microphone, notifications) can take longer than that.
    // Nothing was cancelled: another click, with those answered, opens it.
    const expired = (e as DOMException)?.name === "InvalidStateError";
    throw new RecorderError(expired ? "share-needs-click" : "share-cancelled", String(e));
  }
  if (tab.getAudioTracks().length === 0) {
    tab.getTracks().forEach((t) => t.stop());
    throw new RecorderError("no-tab-audio", "The shared surface has no audio.");
  }
  return tab;
}

async function captureMic(deviceId?: string): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        // Cancels the meeting audio coming back out of the speakers into the mic.
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (e) {
    const name = (e as DOMException)?.name;
    throw new RecorderError(name === "NotFoundError" || name === "OverconstrainedError" ? "mic-missing" : "mic-denied", String(e));
  }
}

/**
 * Whether the browser really keeps this shared tab quiet here. Only then may
 * this page play it: a tab still playing by itself would be heard twice, and a
 * shared window's sound could include this page's own.
 */
function keptQuiet(tab: MediaStream): boolean {
  const audio = tab.getAudioTracks()[0]?.getSettings() as (MediaTrackSettings & { suppressLocalAudioPlayback?: boolean }) | undefined;
  return !!audio?.suppressLocalAudioPlayback && tab.getVideoTracks()[0]?.getSettings().displaySurface === "browser";
}

export interface RecorderCallbacks {
  /** A chunk was durably written; `meta.durationMs` is the recorded time now safe on disk. */
  onSaved?: (meta: RecordingMeta) => void;
  /** Writing to browser storage failed (quota, private mode...). Recording continues in memory. */
  onSaveError?: (error: unknown) => void;
  onSourceChange?: (kind: SourceKind, state: SourceState) => void;
  /** The browser is about to ask for this permission (share dialog / microphone prompt). */
  onAwaitPermission?: (what: SourceKind) => void;
  /** The slides picked from the shared tab so far (slides on). */
  onSlides?: (slides: CapturedSlide[]) => void;
}

interface Input {
  stream: MediaStream;
  gain: GainNode;
  analyser: AnalyserNode;
  /** A tab the browser keeps quiet here: plays its sound from this page when turned up. */
  monitor?: GainNode;
}

/** Whether the shared tab plays on this computer. `needsShare`: changing that takes choosing the tab again. */
export interface TabPlayback {
  silent: boolean;
  needsShare: boolean;
}

interface StartOptions extends RecorderCallbacks {
  source: RecordSource;
  micDeviceId?: string;
  /** Meeting recordings only: false records the shared tab alone, without asking for the microphone. */
  withMic?: boolean;
  /** Signed-in account; stored with the recording so only this account can restore it. */
  ownerId?: string;
  /** Meeting recordings only: also keep a picture of the shared tab each time it changes a lot (a new slide). */
  slides?: boolean;
  /** Meeting recordings only: mute the shared tab on this computer while recording it. */
  silentTab?: boolean;
}

export class MeetingRecorder {
  meta!: RecordingMeta;
  source!: RecordSource;
  private silentTab = false;
  private ctx!: AudioContext;
  private dest!: MediaStreamAudioDestinationNode;
  private recorder!: MediaRecorder;
  private inputs: Partial<Record<SourceKind, Input>> = {};
  private buf = new Float32Array(1024);
  private segmentStart = 0;
  private accumulated = 0;
  private saving: Promise<void> = Promise.resolve();
  private stopped: Promise<void> | null = null;
  /** Every chunk also stays in memory, so stopping never depends on browser storage. */
  private chunks: Blob[] = [];
  private cb: RecorderCallbacks = {};
  private collector: SlideCollector | null = null;
  private watcher: ScreenWatcher | null = null;
  /** The stored picture of each slide, by slot, so an updated picture replaces it. */
  private storedSlides = new Map<string, string>();

  static async start(opts: StartOptions): Promise<MeetingRecorder> {
    const r = new MeetingRecorder();
    await r.init(opts);
    return r;
  }

  private async init(opts: StartOptions) {
    const support = recorderSupport();
    if (!support.secure) throw new RecorderError("insecure", "Recording needs HTTPS.");
    if (!support.mic) throw new RecorderError("unsupported", "This browser cannot record audio.");
    if (opts.source === "meeting" && !support.meeting) throw new RecorderError("unsupported", "This browser cannot capture tab audio.");
    this.cb = opts;
    this.source = opts.source;
    this.silentTab = opts.source === "meeting" && !!opts.silentTab;

    // Only a meeting tab can be recorded without a microphone.
    const withMic = opts.source === "mic" || opts.withMic !== false;
    const slides = opts.source === "meeting" && !!opts.slides;
    // The microphone first: sharing a tab switches Chrome to that tab, and a
    // missing or blocked microphone must be reported while this page is still
    // the one in front.
    let mic: MediaStream | null = null;
    if (withMic) {
      opts.onAwaitPermission?.("mic");
      mic = await captureMic(opts.micDeviceId);
    }
    let tab: MediaStream | null = null;
    if (opts.source === "meeting") {
      try {
        opts.onAwaitPermission?.("meeting");
        tab = await captureTab(slides, this.silentTab);
      } catch (e) {
        mic?.getTracks().forEach((t) => t.stop());
        throw e;
      }
    }

    try {
      await this.begin(opts, mic, tab, slides);
    } catch (e) {
      this.abandon(mic, tab);
      throw e;
    }
  }

  /** Mix the captured streams and start recording them. */
  private async begin(opts: StartOptions, mic: MediaStream | null, tab: MediaStream | null, slides: boolean) {
    this.ctx = new AudioContext();
    this.dest = this.ctx.createMediaStreamDestination();
    // A silent constant source keeps the mix producing audio even if every input drops out.
    const keepAlive = this.ctx.createConstantSource();
    keepAlive.offset.value = 0;
    keepAlive.connect(this.dest);
    keepAlive.start();
    if (tab) this.attach("meeting", tab);
    if (mic) this.attach("mic", mic);

    // Ask the browser not to evict our storage under pressure (best effort).
    void navigator.storage?.persist?.().catch(() => false);

    const mimeType = pickMimeType();
    this.recorder = new MediaRecorder(this.dest.stream, { mimeType: mimeType || undefined, audioBitsPerSecond: 64_000 });
    this.meta = {
      id: crypto.randomUUID(),
      startedAt: Date.now(),
      ownerId: opts.ownerId,
      mimeType: this.recorder.mimeType || mimeType || "audio/webm",
      source: opts.source,
      bytes: 0,
      durationMs: 0,
      finished: false,
      slides,
    };
    await saveMeta(this.meta).catch((e) => this.cb.onSaveError?.(e));
    this.recorder.ondataavailable = (e) => {
      if (!e.data || e.data.size === 0) return;
      this.chunks.push(e.data);
      this.meta = { ...this.meta, bytes: this.meta.bytes + e.data.size, durationMs: this.elapsedMs() };
      const meta = this.meta;
      // Serialise writes so chunks stay in order; a failed write is reported but
      // does not break the chain for later chunks.
      this.saving = this.saving
        .then(() => appendChunk(meta, e.data))
        .then(
          () => this.cb.onSaved?.(meta),
          (err) => this.cb.onSaveError?.(err),
        );
    };
    this.recorder.start(5000);
    this.segmentStart = performance.now();
    if (slides && tab) this.watchSlides(tab);
  }

  /**
   * Starting failed after the streams were captured. Nothing else would stop
   * them: the tab would stay shared (and muted here, with "silent" on) and the
   * microphone open, with no recording on the page to end.
   */
  private abandon(mic: MediaStream | null, tab: MediaStream | null) {
    for (const stream of [mic, tab]) stream?.getTracks().forEach((t) => t.stop());
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      if (this.recorder.state !== "inactive") this.recorder.stop();
    }
    this.release();
    // Not left behind as a recording to restore.
    if (this.meta) void deleteRecording(this.meta.id).catch(() => undefined);
  }

  /** Keep a picture of the shared tab each time it shows a new slide, timed on the recording's clock. */
  private watchSlides(tab: MediaStream) {
    const track = tab.getVideoTracks()[0];
    if (!track) return;
    if (!this.collector) {
      this.collector = new SlideCollector(
        (list) => this.cb.onSlides?.(list),
        // A slide only flicked past: its stored copy goes too, so a restored recording does not bring it back.
        (gone) => {
          const stored = this.storedSlides.get(gone.slot);
          this.storedSlides.delete(gone.slot);
          if (stored) void deleteStoredSlide(stored).catch(() => undefined);
        },
      );
      this.watcher = new ScreenWatcher(
        this.collector,
        // Paused: nothing is recorded, so nothing is looked at.
        () => (this.recorder.state === "recording" ? this.elapsedMs() / 1000 : null),
        (slide) => {
          const replaces = this.storedSlides.get(slide.slot);
          this.storedSlides.set(slide.slot, slide.key);
          void saveSlide(this.meta.id, slide, replaces).catch((e) => this.cb.onSaveError?.(e));
          // Where the slide is on screen, kept with the recording: a recording restored later is cut the same way.
          const region = this.collector?.region() ?? undefined;
          if (JSON.stringify(region) !== JSON.stringify(this.meta.slideRegion)) {
            this.meta = { ...this.meta, slideRegion: region };
            void saveMeta(this.meta).catch(() => undefined);
          }
        },
      );
    }
    this.watcher!.watch(track);
  }

  /** The slides picked so far. */
  slides(): CapturedSlide[] {
    return this.collector?.slides() ?? [];
  }

  /** Leave a slide out (now, and when its picture would be updated later). */
  removeSlide(slot: string) {
    this.collector?.remove(slot);
    const stored = this.storedSlides.get(slot);
    if (stored) void deleteStoredSlide(stored).catch(() => undefined);
  }

  /** Route a stream into the mix and watch it for dropouts. */
  private attach(kind: SourceKind, stream: MediaStream) {
    const old = this.inputs[kind];
    if (old) {
      old.gain.disconnect();
      old.monitor?.disconnect();
      old.stream.getTracks().forEach((t) => t.stop());
    }
    const audio = new MediaStream(stream.getAudioTracks());
    const src = this.ctx.createMediaStreamSource(audio);
    const gain = this.ctx.createGain();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(gain);
    gain.connect(this.dest);
    src.connect(analyser);
    let monitor: GainNode | undefined;
    if (kind === "meeting" && keptQuiet(stream)) {
      monitor = this.ctx.createGain();
      monitor.gain.value = this.silentTab ? 0 : 1;
      src.connect(monitor).connect(this.ctx.destination);
    }
    this.inputs[kind] = { stream, gain, analyser, monitor };

    const track = stream.getAudioTracks()[0]!;
    const label = kind === "mic" ? track.label : "";
    const report = (status: SourceStatus) => {
      if (this.inputs[kind]?.stream === stream) this.cb.onSourceChange?.(kind, { status, label });
    };
    track.addEventListener("ended", () => report("ended"));
    track.addEventListener("mute", () => report("muted"));
    track.addEventListener("unmute", () => report("live"));
    // For tab sharing, "Stop sharing" ends the video track first.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => report("ended"));
    report(track.readyState === "ended" ? "ended" : track.muted ? "muted" : "live");
  }

  /** Null while no tab is shared, or where the browser cannot keep a tab quiet. */
  tabPlayback(): TabPlayback | null {
    const tab = this.inputs.meeting;
    if (!tab || !silentTabSupported()) return null;
    return { silent: !!tab.monitor && this.silentTab, needsShare: !tab.monitor };
  }

  /**
   * Play the shared tab on this computer, or not, while it goes on being
   * recorded. A tab that was shared playing normally has to be shared once more
   * before it can be kept quiet (opens the share dialog); from then on it
   * switches at once, both ways.
   */
  async setSilentTab(silent: boolean): Promise<void> {
    const tab = this.inputs.meeting;
    if (!tab) return;
    if (!tab.monitor) {
      if (silent) await this.reconnectMeeting(true);
      return;
    }
    this.silentTab = silent;
    // A few hundredths of a second, so it does not click.
    tab.monitor.gain.setTargetAtTime(silent ? 0 : 1, this.ctx.currentTime, 0.02);
  }

  /** Pick a (new) meeting tab and add it to the running recording. */
  async reconnectMeeting(silent = this.silentTab): Promise<void> {
    // Once a tab is kept quiet here, so is the next one, even while this page plays it: it can then still be switched.
    const tab = await captureTab(!!this.meta.slides, silent || !!this.inputs.meeting?.monitor);
    // Stopped while the share dialog was open: nothing would ever end this share.
    if (this.recorder.state === "inactive") return tab.getTracks().forEach((t) => t.stop());
    this.silentTab = silent;
    this.attach("meeting", tab);
    this.source = "meeting";
    if (this.meta.slides) this.watchSlides(tab);
  }

  async reconnectMic(deviceId?: string): Promise<void> {
    const mic = await captureMic(deviceId);
    if (this.recorder.state === "inactive") return mic.getTracks().forEach((t) => t.stop());
    this.attach("mic", mic);
  }

  /** Stop listening to a source that has dropped out, and continue without it. */
  drop(kind: SourceKind) {
    const input = this.inputs[kind];
    if (!input) return;
    input.gain.disconnect();
    input.monitor?.disconnect();
    input.stream.getTracks().forEach((t) => t.stop());
    delete this.inputs[kind];
  }

  hasSource(kind: SourceKind): boolean {
    return !!this.inputs[kind];
  }

  elapsedMs(): number {
    const running = this.recorder?.state === "recording" ? performance.now() - this.segmentStart : 0;
    return this.accumulated + running;
  }

  get state(): RecordingState {
    return this.recorder.state;
  }

  levels(): { mic: number | null; meeting: number | null } {
    return {
      mic: this.inputs.mic ? rms(this.inputs.mic.analyser, this.buf) : null,
      meeting: this.inputs.meeting ? rms(this.inputs.meeting.analyser, this.buf) : null,
    };
  }

  pause() {
    if (this.recorder.state !== "recording") return;
    this.accumulated += performance.now() - this.segmentStart;
    this.recorder.pause();
  }

  resume() {
    if (this.recorder.state !== "paused") return;
    this.segmentStart = performance.now();
    this.recorder.resume();
  }

  /** Stop, flush the final chunk and release every device. Returns the full recording, and its slides. */
  async stop(): Promise<{ meta: RecordingMeta; blob: Blob; slides: CapturedSlide[] }> {
    this.stopped ??= new Promise<void>((resolve) => {
      if (this.recorder.state === "recording") this.accumulated += performance.now() - this.segmentStart;
      if (this.recorder.state === "inactive") return resolve();
      this.recorder.addEventListener("stop", () => resolve(), { once: true });
      this.recorder.stop();
    });
    await this.stopped;
    await this.saving;
    this.release();
    this.meta = { ...this.meta, durationMs: this.accumulated, finished: true };
    await saveMeta(this.meta).catch((e) => this.cb.onSaveError?.(e));
    // How long each was on screen is known now: a restored recording can then be cut with its slides.
    for (const s of this.collector?.slides() ?? []) {
      if (this.storedSlides.get(s.slot) === s.key) await saveSlide(this.meta.id, s).catch((e) => this.cb.onSaveError?.(e));
    }
    // Cut to the slide and made compact, now that where it is on screen is known.
    const slides = this.collector ? await this.collector.finish() : [];
    return { meta: this.meta, blob: new Blob(this.chunks, { type: this.meta.mimeType.split(";")[0] }), slides };
  }

  private release() {
    this.watcher?.stop();
    this.collector?.dispose();
    for (const kind of Object.keys(this.inputs) as SourceKind[]) this.drop(kind);
    void this.ctx?.close().catch(() => undefined);
  }
}
