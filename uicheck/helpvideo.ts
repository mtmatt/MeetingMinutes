/**
 * A short screen video, made the way the help page's pictures are: how to leave
 * the speakers out of what a meeting exports. The app itself, opened with the UI
 * check's sample data and used the way a person would, once in each language.
 * The help page does not show it; it is a file to hand to people.
 *
 *   bun run build && bun run helpvideo            # both languages
 *   bun run helpvideo --lang zh-TW                # one
 *   bun run helpvideo --out some/folder
 *
 * Writes <out>/<language>/export-speakers.mp4 (1920 × 1080, 60 frames a second,
 * no sound; uicheck/videos unless told otherwise, which is not kept in the
 * repository). Needs ffmpeg.
 *
 * How it is filmed. Nothing is recorded as it happens: the script draws one
 * frame, moves everything on by a sixtieth of a second, and draws the next.
 *  - The camera is the part of the window each frame is taken from. Moving in
 *    on a control is a smaller part taken at a larger scale, which the browser
 *    draws afresh, so text stays sharp however far in the camera is.
 *  - The pointer, the ring around what is being used and the captions are
 *    elements laid over the page. The pointer is the page's real mouse as
 *    well, so hovering and clicking do what they do for a person.
 *  - The app's own transitions (a menu opening, a switch sliding) are paused
 *    and moved on by the same sixtieth of a second, so they play at their
 *    true speed however long a frame takes to draw.
 *
 * The story is the list of steps in film(); the wording is in WORDS. Look at
 * the result after changing either: a video is only right if a person has
 * watched it.
 */
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { chromium, type Browser, type CDPSession, type Locator, type Page } from "playwright";
import { LOCALES, ROOT, accountKey, makeSlides, startServer, text, type Locale } from "./sample";
import type { ServerInfo } from "./screens";

/** The window, in CSS pixels, and the video: the window at one and a half times its size. */
const W = 1280;
const H = 720;
const SCALE = 1.5;
const FPS = 60;
const DT = 1000 / FPS;

// ------------------------------------------------------------------ options

let out = join(ROOT, "uicheck", "videos");
let locales: Locale[] = [...LOCALES];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") {
    const dir = args[++i];
    if (!dir) {
      console.error("--out takes a folder");
      process.exit(2);
    }
    out = resolve(dir);
  } else if (args[i] === "--lang") {
    const l = args[++i] as Locale;
    if (!LOCALES.includes(l)) {
      console.error(`--lang is one of: ${LOCALES.join(", ")}`);
      process.exit(2);
    }
    locales = [l];
  } else {
    console.error(`unknown option: ${args[i]}`);
    process.exit(2);
  }
}
if (!existsSync(join(ROOT, "frontend", "dist", "index.html"))) {
  console.error("Build the web interface first: bun run build");
  process.exit(2);
}
if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0) {
  console.error("ffmpeg is needed to make the video, and was not found.");
  process.exit(2);
}

// ------------------------------------------------------------------ what is laid over the page

/**
 * Runs in the page before each frame: puts the pointer, ring, captions and
 * cards where the frame's state says, and moves the page's own animations on
 * by `dt` milliseconds. Returns how far the page is really scrolled.
 *
 * The captions and cards belong to the screen, not the page: their layer is
 * placed on the camera's part of the window and shrunk by the camera's scale,
 * so they keep their size and place while the camera moves.
 *
 * What moves is placed with a transform, never with left and top: those are
 * drawn on whole CSS pixels, which is two or three pixels of the video when
 * the camera is in close, and a caption placed that way trembles as it moves.
 */
const OVERLAY = `window.__film = (s, dt) => {
  let root = document.getElementById("film-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "film-root";
    root.innerHTML = \`<style>
      #film-root { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; font-family: var(--font-sans); color: var(--ink); }
      #film-root * { box-sizing: border-box; }
      #film-ring { position: absolute; border-radius: 12px; box-shadow: 0 0 0 2px var(--accent), 0 0 0 7px rgba(200, 65, 43, 0.16); }
      .film-ripple { position: absolute; left: 0; top: 0; width: 58px; height: 58px; transform-origin: 0 0; border-radius: 50%; border: 2px solid var(--accent); background: rgba(200, 65, 43, 0.16); }
      #film-pointer { position: absolute; left: 0; top: 0; width: 26px; height: 26px; transform-origin: 5px 3px; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.4)); }
      #film-screen { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; transform-origin: 0 0; overflow: hidden; }
      .film-card { position: absolute; inset: 0; display: grid; place-items: center; }
      .film-card.paper { background: var(--bg); }
      .film-card.dim { background: rgba(28, 27, 24, 0.55); }
      .film-title { text-align: center; max-width: 980px; }
      .film-title .kicker { font-size: 17px; font-weight: 600; letter-spacing: 0.08em; color: var(--accent); margin-bottom: 22px; }
      .film-title h1 { font-family: var(--font-title); font-size: 54px; font-weight: 620; line-height: 1.2; margin: 0 0 20px; letter-spacing: 0; }
      .film-title p { font-size: 23px; line-height: 1.55; color: var(--ink-2); margin: 0; }
      .film-result { width: 1120px; background: var(--surface); border: 1px solid var(--rule); border-radius: 18px; box-shadow: 0 24px 70px rgba(0, 0, 0, 0.3); padding: 26px 28px 28px; margin-bottom: 70px; }
      .film-result .file { font-family: var(--font-mono); font-size: 16px; color: var(--ink-3); margin-bottom: 18px; }
      .film-result .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
      .film-result .col { border: 1px solid var(--rule); border-radius: 12px; padding: 16px 18px 18px; background: var(--bg); min-width: 0; }
      .film-result .col.now { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(200, 65, 43, 0.14); background: var(--surface); }
      .film-result .lab { font-size: 17px; font-weight: 600; color: var(--ink-3); margin-bottom: 12px; display: flex; gap: 8px; align-items: center; }
      .film-result .col.now .lab { color: var(--accent); }
      .film-result .line { font-size: 17px; line-height: 1.5; margin: 0 0 9px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .film-result .line:last-child { margin-bottom: 0; }
      .film-result .time { font-family: var(--font-mono); font-size: 15px; color: var(--ink-3); }
      .film-result .who { background: var(--accent-soft); color: var(--accent-hover); border-radius: 5px; padding: 1px 6px; font-weight: 600; }
      /* The caption's text has to sit on a whole pixel of the video, which is an even number of CSS pixels
         down this layer (the video is one and a half times the window). On a half pixel its letters are
         drawn a pixel up or down from frame to frame while the camera moves; hence 14 above and 12 below. */
      #film-caption { position: absolute; left: 0; right: 0; bottom: 34px; display: flex; justify-content: center; }
      #film-caption > span { display: inline-flex; align-items: center; gap: 14px; background: rgba(28, 27, 24, 0.94); color: #fffaf5; font-size: 23px; font-weight: 500;
        line-height: 32px; padding: 14px 26px 12px; border-radius: 16px; max-width: 1080px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28); }
      #film-caption .n { flex: none; width: 32px; height: 32px; border-radius: 50%; background: var(--accent); color: #fffaf5; font-size: 18px; font-weight: 700;
        display: grid; place-items: center; font-family: var(--font-sans); }
    </style>
    <div id="film-ring"></div>
    <div id="film-ripples"></div>
    <svg id="film-pointer" viewBox="0 0 26 26"><path d="M5 3 L5 20.5 L9.6 16.4 L12.7 23.4 L15.7 22.1 L12.6 15.2 L18.8 15.2 Z" fill="#161513" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>
    <div id="film-screen"><div id="film-cards"></div><div id="film-caption"><span></span></div></div>\`;
    document.body.appendChild(root);
  }
  const $ = (id) => root.querySelector("#" + id);
  if (s.scrollTo != null) window.scrollTo({ top: s.scrollTo, behavior: "instant" });
  if (s.inner) {
    const el = document.querySelector(s.inner.selector);
    if (el) el.scrollTop = s.inner.top;
  }

  const ring = $("film-ring");
  ring.style.opacity = s.ring.alpha;
  ring.style.left = s.ring.x + "px";
  ring.style.top = s.ring.y + "px";
  ring.style.width = s.ring.w + "px";
  ring.style.height = s.ring.h + "px";

  const ripples = $("film-ripples");
  while (ripples.children.length < s.ripples.length) ripples.appendChild(Object.assign(document.createElement("div"), { className: "film-ripple" }));
  while (ripples.children.length > s.ripples.length) ripples.lastChild.remove();
  s.ripples.forEach((r, i) => {
    const p = Math.min(1, r.age / 0.45);
    const radius = 5 + 24 * (1 - Math.pow(1 - p, 3));
    const el = ripples.children[i];
    el.style.transform = "translate(" + (r.x - radius) + "px, " + (r.y - radius) + "px) scale(" + radius / 29 + ")";
    el.style.opacity = 1 - p;
  });

  const pointer = $("film-pointer");
  pointer.style.opacity = s.pointer.alpha;
  pointer.style.transform = "translate(" + (s.pointer.x - 5) + "px, " + (s.pointer.y - 3) + "px) scale(" + s.pointer.size + ")";

  const screen = $("film-screen");
  screen.style.transform = "translate(" + s.view.left + "px, " + s.view.top + "px) scale(" + 1 / s.view.zoom + ")";

  const cards = $("film-cards");
  for (const [id, card] of Object.entries(s.cards)) {
    let el = cards.querySelector('[data-card="' + id + '"]');
    if (!el) {
      el = document.createElement("div");
      el.dataset.card = id;
      el.className = "film-card " + card.kind;
      el.innerHTML = card.html;
      cards.appendChild(el);
    }
    el.style.opacity = card.alpha;
    el.style.visibility = card.alpha > 0 ? "visible" : "hidden";
  }

  const caption = $("film-caption").firstElementChild;
  if (caption.dataset.html !== s.caption.html) {
    caption.dataset.html = s.caption.html;
    caption.innerHTML = s.caption.html;
  }
  caption.style.opacity = s.caption.alpha;
  caption.style.transform = "translateY(" + (1 - s.caption.alpha) * 10 + "px)";
  caption.style.visibility = s.caption.alpha > 0 && s.caption.html ? "visible" : "hidden";

  // The page's own animations, moved on by hand. One first seen here began during the frame before.
  const seen = (window.__filmSeen ??= new WeakSet());
  for (const a of document.getAnimations()) {
    const target = a.effect && a.effect.target;
    if (target && root.contains(target)) continue;
    const end = a.effect ? a.effect.getComputedTiming().endTime : Infinity;
    const now = seen.has(a) ? (Number(a.currentTime) || 0) + dt : dt;
    if (!seen.has(a)) {
      seen.add(a);
      a.pause();
    }
    if (Number.isFinite(end) && now >= end) a.finish();
    else a.currentTime = now;
  }
  return window.scrollY;
};`;

// ------------------------------------------------------------------ the film

type Box = { x: number; y: number; width: number; height: number };
/** Changes the frame's state: `p` runs from 0 to 1 over a move (eased), `sec` is the time since it began. */
type Tween = (p: number, sec: number) => void;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const easeInOut = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
const mix = (a: number, b: number, p: number) => a + (b - a) * p;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The box that holds both. */
const around = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};

/** One video being made: a page, where its camera and pointer are, and the encoder its frames go to. */
class Film {
  /** The camera: the point of the window at the middle of the picture, and how far in it is. */
  cam = { x: W / 2, y: H / 2, zoom: 1 };
  pointer = { x: W * 0.56, y: H * 0.62, alpha: 0, size: 1 };
  ring = { x: 0, y: 0, w: 0, h: 0, alpha: 0 };
  ripples: { x: number; y: number; age: number }[] = [];
  caption = { html: "", alpha: 0 };
  cards: Record<string, { kind: "paper" | "dim"; html: string; alpha: number }> = {};
  /** How far the page is scrolled; the page's own doing unless a scroll() is being played. */
  scrollY = 0;
  private scrollTo: number | null = null;
  private inner: { selector: string; top: number } | null = null;
  frames = 0;
  private mouse = { x: -1, y: -1 };
  private failed: Error | null = null;
  /** Settles when the encoder is gone, with its exit code; never rejects. Waited on wherever its pipe is. */
  private readonly closed: Promise<number | null>;

  private constructor(
    readonly page: Page,
    private readonly cdp: CDPSession,
    private readonly encoder: ChildProcessByStdio<Writable, null, Readable>,
  ) {
    this.closed = new Promise((ok) => {
      encoder.on("close", ok);
      // Could not be started at all: there is no "close" to wait for.
      encoder.on("error", (err) => {
        this.failed = err;
        ok(null);
      });
    });
    encoder.stdin.on("error", (err) => (this.failed ??= err));
  }

  static async start(page: Page, file: string): Promise<Film> {
    const cdp = await page.context().newCDPSession(page);
    // A frame can be a pixel or two larger than the video (see frame()); the encoder keeps the top left.
    const encoder = spawn(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "png", "-i", "-",
        "-vf", `crop=${W * SCALE}:${H * SCALE}:0:0,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`,
        "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-movflags", "+faststart", "-an", file,
      ],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    encoder.stderr.on("data", (d: Buffer) => process.stderr.write(d));
    return new Film(page, cdp, encoder);
  }

  /** The part of the window the camera shows, kept inside the window and on whole pixels of the video. */
  private view() {
    const zoom = this.cam.zoom;
    const w = W / zoom;
    const h = H / zoom;
    const snap = (v: number) => Math.round(v * SCALE * zoom) / (SCALE * zoom);
    return { left: snap(clamp(this.cam.x - w / 2, 0, W - w)), top: snap(clamp(this.cam.y - h / 2, 0, H - h)), w, h, zoom };
  }

  /** Draws one frame of the state as it is, and moves time on by a frame. */
  async frame() {
    if (this.failed) throw this.failed;
    if (this.pointer.x !== this.mouse.x || this.pointer.y !== this.mouse.y) {
      this.mouse = { x: this.pointer.x, y: this.pointer.y };
      await this.page.mouse.move(this.pointer.x, this.pointer.y);
    }
    const view = this.view();
    const state = { view, pointer: this.pointer, ring: this.ring, ripples: this.ripples, caption: this.caption, cards: this.cards, scrollTo: this.scrollTo, inner: this.inner };
    this.scrollTo = null;
    this.inner = null;
    const scrolled = await this.page.evaluate(([s, dt]) => (window as unknown as { __film: (s: unknown, dt: number) => number }).__film(s, dt as number), [state, DT] as const);
    // The size asked for is cut down to whole CSS pixels, so ask for the next whole one up: the
    // frame is then the camera's part at exactly the camera's scale, with a sliver to spare.
    const shot = await this.cdp.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
      clip: { x: view.left, y: view.top + scrolled, width: Math.ceil(view.w), height: Math.ceil(view.h), scale: SCALE * view.zoom },
    });
    // An encoder that has stopped never drains its pipe: waiting for that alone would wait for ever.
    if (!this.encoder.stdin.write(Buffer.from(shot.data, "base64"))) {
      const drained = new Promise<"drained">((ok) => this.encoder.stdin.once("drain", () => ok("drained")));
      if ((await Promise.race([drained, this.closed])) !== "drained") throw this.failed ?? new Error("ffmpeg stopped before the film was finished");
    }
    this.frames++;
    this.scrollY = scrolled;
    for (const r of this.ripples) r.age += DT / 1000;
    this.ripples = this.ripples.filter((r) => r.age < 0.45);
  }

  /** `sec` seconds of frames, with these changes spread over them. */
  async play(sec: number, ...tweens: Tween[]) {
    const n = Math.max(1, Math.round(sec * FPS));
    for (let i = 1; i <= n; i++) {
      for (const tween of tweens) tween(easeInOut(i / n), (i / n) * sec);
      await this.frame();
    }
  }

  // ---- changes to hand to play()

  /** Moves the camera so `box` fills the picture, no further in than `max`, leaving the foot of the picture to the caption. */
  look(box: Box | null, max = 2): Tween {
    const from = { ...this.cam };
    let to = { x: W / 2, y: H / 2, zoom: 1 };
    if (box) {
      const pad = 36;
      const zoom = clamp(Math.min(W / (box.width + pad * 2), (H * 0.74) / (box.height + pad * 2)), 1, max);
      const w = W / zoom;
      const h = H / zoom;
      to = { x: clamp(box.x + box.width / 2, w / 2, W - w / 2), y: clamp(box.y + box.height / 2 + h * 0.07, h / 2, H - h / 2), zoom };
    }
    // Zoom is felt as a ratio, so it is the ratio that moves evenly.
    return (p) => {
      this.cam.zoom = from.zoom * Math.pow(to.zoom / from.zoom, p);
      this.cam.x = mix(from.x, to.x, p);
      this.cam.y = mix(from.y, to.y, p);
    };
  }

  /** Moves the pointer to a point of the window. */
  point(to: { x: number; y: number }): Tween {
    const from = { x: this.pointer.x, y: this.pointer.y };
    const show = this.pointer.alpha;
    return (p, sec) => {
      this.pointer.x = mix(from.x, to.x, p);
      this.pointer.y = mix(from.y, to.y, p);
      this.pointer.alpha = Math.max(show, Math.min(1, sec / 0.2));
    };
  }

  /** Changes the caption: the old one leaves, then the new one arrives. `step` is the number shown before it. */
  say(textHtml: string, step?: number): Tween {
    const html = textHtml ? `${step ? `<b class="n">${step}</b>` : ""}<span>${textHtml}</span>` : "";
    const before = this.caption.alpha;
    const leave = before > 0 ? 0.16 : 0;
    return (_p, sec) => {
      if (sec < leave) this.caption.alpha = before * (1 - sec / leave);
      else {
        this.caption.html = html || this.caption.html;
        this.caption.alpha = html ? Math.min(1, (sec - leave) / 0.24) : 0;
      }
    };
  }

  /** Brings a ring around `box` in, or with null takes it away. */
  mark(box: Box | null): Tween {
    const from = this.ring.alpha;
    if (box) Object.assign(this.ring, { x: box.x - 6, y: box.y - 6, w: box.width + 12, h: box.height + 12 });
    return (p) => (this.ring.alpha = mix(from, box ? 1 : 0, p));
  }

  /** Shows or hides a card. */
  card(id: string, alpha: number): Tween {
    const from = this.cards[id]!.alpha;
    return (p) => (this.cards[id]!.alpha = mix(from, alpha, p));
  }

  scroll(to: number): Tween {
    const from = this.scrollY;
    return (p) => (this.scrollTo = mix(from, to, p));
  }

  /** Scrolls what `selector` names (a long menu) from where it is by `by` pixels. */
  scrollInside(selector: string, from: number, by: number): Tween {
    return (p) => (this.inner = { selector, top: from + by * p });
  }

  // ---- things done

  /** Presses the mouse where the pointer is: the pointer dips, a ripple spreads, the page gets a real click. */
  async click() {
    await this.play(0.07, (p) => (this.pointer.size = mix(1, 0.84, p)));
    await this.page.mouse.down();
    this.ripples.push({ x: this.pointer.x, y: this.pointer.y, age: 0 });
    await this.play(0.07);
    await this.page.mouse.up();
    await this.settle();
    await this.play(0.1, (p) => (this.pointer.size = mix(0.84, 1, p)));
  }

  /** Lets the page finish what a click began before the next frame is drawn: `ready` is there, and the page has drawn twice. */
  async settle(ready?: Locator) {
    if (ready) await ready.first().waitFor({ timeout: 15_000 });
    await this.page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await this.page.evaluate(() => new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok()))));
    this.scrollY = await this.page.evaluate(() => window.scrollY);
  }

  /** Where `target` is in the window now. */
  async box(target: Locator): Promise<Box> {
    const box = await target.first().boundingBox({ timeout: 10_000 });
    if (!box) throw new Error(`not on the page: ${target}`);
    return box;
  }

  /** The middle of `target`, or a point `at` of the way across and down it. */
  async middle(target: Locator, at: [number, number] = [0.5, 0.5]) {
    const b = await this.box(target);
    return { x: Math.round(b.x + b.width * at[0]), y: Math.round(b.y + b.height * at[1]) };
  }

  /** The scroll position that puts `target` `fromTop` pixels below the top of the window. */
  async scrollFor(target: Locator, fromTop: number) {
    const b = await this.box(target);
    const max = await this.page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    return clamp(Math.round(this.scrollY + b.y - fromTop), 0, max);
  }

  /** Ends the video file. Also after a failure, so what was filmed until then can be played. */
  async finish() {
    this.encoder.stdin.end();
    const code = await this.closed;
    if (this.failed) throw this.failed;
    if (code !== 0) throw new Error(`ffmpeg stopped (${code})`);
  }
}

// ------------------------------------------------------------------ the story

type Words = Record<
  "kicker" | "title" | "lead" | "add" | "settings" | "off" | "kept" | "library" | "export" | "menu" | "format" | "result" | "on" | "offLabel" | "endTitle" | "endLead",
  string
>;
/** What the video says, with the app's own labels put in so the two cannot drift apart. */
const WORDS: Record<Locale, (t: (key: string) => string) => Words> = {
  "zh-TW": (t) => ({
    kicker: `Minutes · ${t("help.nav")}`,
    title: "匯出時不標示發言者",
    lead: `兩個地方可以關：新增錄音的時候，或會議的「${t("meeting.export")}」選單`,
    add: `按右上角的「${t("nav.add")}」，選一種方式`,
    settings: `往下找到「${t("upload.step3")}」，按一下展開`,
    off: `關掉「${t("upload.exportSpeakers")}」`,
    kept: "帳號會記住：新增之後，下次、換一台裝置都沿用",
    library: `已經做好的會議：回「${t("nav.library")}」打開它`,
    export: `按右上角的「${t("meeting.export")}」`,
    menu: `第一項「${t("meeting.exportSpeakers")}」，按一下就關掉`,
    format: "接著照常選要下載的格式",
    result: "時間和內容都在，只是不再列出誰說的",
    on: `${t("meeting.exportSpeakers")}：${t("common.on")}`,
    offLabel: `${t("meeting.exportSpeakers")}：${t("common.off")}`,
    endTitle: "想改回來？同一個開關再按一次",
    endLead: `更多說明在右上角帳號選單的「${t("help.nav")}」`,
  }),
  en: (t) => ({
    kicker: `Minutes · ${t("help.nav")}`,
    title: "Export without speaker names",
    lead: `Two places to turn them off: when you add a recording, or in a meeting’s ${t("meeting.export")} menu`,
    add: `Click “${t("nav.add")}” at the top right and pick one`,
    settings: `Scroll down to “${t("upload.step3")}” and open it`,
    off: `Turn off “${t("upload.exportSpeakers")}”`,
    kept: "Your account remembers: once added, the next recording starts the same, on any device",
    library: `A meeting you already have: back to “${t("nav.library")}”, and open it`,
    export: `Click “${t("meeting.export")}” at the top right`,
    menu: `The first item, “${t("meeting.exportSpeakers")}”: one click turns it off`,
    format: "Then pick a format as usual",
    result: "The times and the words are all there. Who said them is not",
    on: `${t("meeting.exportSpeakers")}: ${t("common.on")}`,
    offLabel: `${t("meeting.exportSpeakers")}: ${t("common.off")}`,
    endTitle: "Want them back? Click the same switch again",
    endLead: `More in “${t("help.nav")}”, in the account menu at the top right`,
  }),
};

/** The first lines of a text export, as the lines of a result column; a speaker's name is marked. */
function exportLines(content: string, count: number): string {
  return content
    .split("\n")
    .filter(Boolean)
    .slice(0, count)
    .map((line) => {
      const m = /^\[(.+?)\] (?:([^:]{1,40}): )?(.*)$/.exec(line);
      if (!m) return `<p class="line">${esc(line)}</p>`;
      return `<p class="line"><span class="time">[${esc(m[1]!)}]</span> ${m[2] ? `<span class="who">${esc(m[2])}</span> ` : ""}${esc(m[3]!)}</p>`;
    })
    .join("");
}

/**
 * Films one language to `<name>.mp4`. It is written under another name until it is whole, so a run
 * that stops leaves the last good video alone; what it had filmed is kept as `<name>-stopped.mp4`,
 * with a picture of the page where it stopped.
 */
async function film(browser: Browser, base: string, info: ServerInfo, locale: Locale, name: string) {
  const part = `${name}.part.mp4`;
  const t = text(locale);
  const words = WORDS[locale](t);
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    // One: taking part of the window at a scale of its own resets any other.
    deviceScaleFactor: 1,
    colorScheme: "light",
    locale: locale === "en" ? "en-US" : "zh-TW",
    timezoneId: "Asia/Taipei",
  });
  let started: Film | null = null;
  try {
    await ctx.addInitScript({ content: OVERLAY });
    const account = info.accounts[accountKey(locale)]!;
    const headers = { "content-type": "application/json", "x-mm-client": "1" };
    const login = await ctx.request.post(base + "/api/auth/login", { headers, data: { username: account.member, password: info.password } });
    if (!login.ok()) throw new Error(`sign-in failed: ${login.status()}`);
    await ctx.request.patch(base + "/api/me", { headers, data: { newUi: true, theme: "light", locale } });
    const meetingId = account.meetings.ready;
    const withNames = await ctx.request.get(`${base}/api/meetings/${meetingId}/export?format=txt&speakers=1`);
    if (!withNames.ok()) throw new Error(`the transcript could not be exported: ${withNames.status()}`);
    const named = await withNames.text();

    const page = await ctx.newPage();
    await page.goto(base + "/", { waitUntil: "domcontentloaded" });
    await page.locator(".ledger").first().waitFor({ timeout: 15_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);

    const f = (started = await Film.start(page, part));
    const title = (heading: string, lead: string, kicker = "") =>
      `<div class="film-title">${kicker ? `<div class="kicker">${esc(kicker)}</div>` : ""}<h1>${esc(heading)}</h1><p>${esc(lead)}</p></div>`;
    f.cards.title = { kind: "paper", html: title(words.title, words.lead, words.kicker), alpha: 1 };

    // ---- the title
    await f.play(2.6);
    await f.play(0.5, f.card("title", 0));

    // ---- 1: when adding a recording
    const add = page.locator(".masthead-new");
    await f.play(1.0, f.say(esc(words.add), 1), f.point(await f.middle(add)), f.look(await f.box(add), 1.5));
    await f.click();
    const addMenu = page.locator("[role=menu]");
    await f.settle(addMenu);
    await f.play(0.5, f.look(await f.box(addMenu), 1.5));
    const upload = addMenu.locator('a[href="/new"]');
    await f.play(0.6, f.point(await f.middle(upload, [0.4, 0.5])));
    await f.play(0.3);
    await f.click();
    await f.settle(page.locator(".upload-form"));
    await f.play(0.8, f.look(null));

    const toggle = page.locator(".advanced-toggle");
    await f.play(1.1, f.say(esc(words.settings), 1), f.scroll(await f.scrollFor(toggle, 150)));
    await f.settle();
    await f.play(0.7, f.point(await f.middle(toggle, [0.12, 0.5])));
    await f.click();
    await f.settle(page.locator(".advanced-body"));
    const field = page.locator(".advanced-body .field", { has: page.locator("label.switch", { hasText: t("upload.exportSpeakers") }) });
    await f.play(0.8, f.scroll(await f.scrollFor(field, 300)));
    await f.settle();
    // In on the switch and its label; the line of explanation under them runs out of the picture.
    const fieldBox = await f.box(field);
    const near = { x: fieldBox.x - 12, y: fieldBox.y, width: 560, height: fieldBox.height };
    const trackAt = await f.middle(field.locator(".switch-track"));
    await f.play(1.0, f.say(esc(words.off), 1), f.look(near, 1.9), f.point(trackAt), f.mark(around(await f.box(field.locator(".switch-track")), await f.box(field.locator(".switch-label")))));
    await f.play(0.35);
    await f.click();
    if (await field.locator("input").isChecked()) throw new Error("the switch on the upload page did not turn off");
    // The pointer steps aside, so the switch is seen as it now is.
    await f.play(0.5, f.point({ x: trackAt.x + 46, y: trackAt.y + 50 }));
    await f.play(1.0);
    await f.play(2.8, f.say(esc(words.kept), 1));
    await f.play(0.8, f.look(null), f.mark(null));

    // ---- 2: a meeting that is already there
    const home = page.locator(".masthead-nav a").first();
    // Back at the top first: the app keeps a page's scroll position when it moves to the next.
    await f.play(0.9, f.say(esc(words.library), 2), f.scroll(0));
    await f.play(0.8, f.point(await f.middle(home)));
    await f.click();
    await f.settle(page.locator(".ledger"));
    const row = page.locator(`a.ledger-row[href="/m/${meetingId}"]`);
    await f.play(0.9, f.point(await f.middle(row, [0.3, 0.5])));
    await f.play(0.25);
    await f.click();
    await f.settle(page.locator(".transcript"));
    await f.play(0.5);

    const exportButton = page.locator(".meeting-actions [data-guide=export]");
    await f.play(1.0, f.say(esc(words.export), 2), f.point(await f.middle(exportButton)), f.look(await f.box(exportButton), 1.6));
    await f.play(0.2);
    await f.click();
    const menu = page.locator("[role=menu]");
    await f.settle(menu);
    const item = menu.locator(".menu-item-switch");
    const menuBox = await f.box(menu);
    const itemBox = await f.box(item);
    // The switch and the entries under it, as far as the picture holds them.
    const top = { x: menuBox.x, y: menuBox.y - 8, width: menuBox.width, height: Math.min(menuBox.height + 8, 330) };
    await f.play(0.7, f.look(top, 1.8));
    const switchAt = await f.middle(item.locator(".switch-track"));
    await f.play(0.9, f.say(esc(words.menu), 2), f.point(switchAt), f.mark(itemBox));
    await f.play(0.35);
    await f.click();
    if ((await item.getAttribute("aria-checked")) !== "false") throw new Error("the switch in the Export menu did not turn off");
    await f.play(0.5, f.point({ x: switchAt.x - 40, y: switchAt.y + 52 }));
    await f.play(1.5);
    await f.play(0.3, f.mark(null));

    // The transcript's formats are further down the menu than the window is tall: scroll it, as a person would.
    const txt = menu.locator('a.menu-item[href*="format=txt"]');
    const menuScroll = await menu.evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));
    const by = clamp((await f.box(txt)).y - (menuBox.y + 130), 0, menuScroll.max - menuScroll.top);
    const formats = { x: menuBox.x, y: menuBox.y + 20, width: menuBox.width, height: 300 };
    await f.play(1.1, f.say(esc(words.format), 2), f.scrollInside("[role=menu]", menuScroll.top, by), f.look(formats, 1.8));
    await f.play(0.7, f.point(await f.middle(txt, [0.3, 0.5])));
    await f.play(0.4);
    const download = page.waitForEvent("download", { timeout: 15_000 });
    // Should the click itself fail, nobody is left waiting for the download.
    download.catch(() => {});
    await f.click();
    const got = await download;
    const plain = readFileSync(await got.path(), "utf8");
    if (plain === named) throw new Error("the downloaded transcript still names the speakers");
    f.cards.result = {
      kind: "dim",
      html: `<div class="film-result"><div class="file">${esc(got.suggestedFilename())}</div><div class="cols">
        <div class="col"><div class="lab">${esc(words.on)}</div>${exportLines(named, 3)}</div>
        <div class="col now"><div class="lab">${esc(words.offLabel)}</div>${exportLines(plain, 3)}</div></div></div>`,
      alpha: 0,
    };
    await f.play(0.4);
    await f.play(0.5, f.card("result", 1), f.say(esc(words.result), 2), (p) => (f.pointer.alpha = 1 - p));
    await page.keyboard.press("Escape");
    f.cam = { x: W / 2, y: H / 2, zoom: 1 };
    await f.play(4.2);

    // ---- the end
    // Made last, so it lies over the cards before it.
    f.cards.end = { kind: "paper", html: title(words.endTitle, words.endLead), alpha: 0 };
    await f.play(0.5, f.card("end", 1), f.say(""));
    f.cards.result!.alpha = 0;
    await f.play(3.0);
    await f.finish();
    renameSync(part, `${name}.mp4`);
    for (const left of ["-stopped.mp4", "-stopped.png"]) rmSync(name + left, { force: true });
    return f.frames;
  } catch (err) {
    if (started) {
      await started.page.screenshot({ path: `${name}-stopped.png` }).catch(() => {});
      await started.finish().catch(() => {});
      if (existsSync(part)) renameSync(part, `${name}-stopped.mp4`);
    }
    throw err;
  } finally {
    await ctx.close();
  }
}

// ------------------------------------------------------------------ run

const browser = await chromium.launch();
const slides = await makeSlides(browser, "helpvideo");
const server = await startServer(slides).catch(async (err) => {
  await browser.close();
  rmSync(slides, { recursive: true, force: true });
  throw err;
});
let failed = 0;
try {
  const base = `http://127.0.0.1:${server.info.port}`;
  for (const locale of locales) {
    mkdirSync(join(out, locale), { recursive: true });
    const name = join(out, locale, "export-speakers");
    try {
      const began = Date.now();
      const frames = await film(browser, base, server.info, locale, name);
      console.log(`${name}.mp4  ${(frames / FPS).toFixed(1)} s  (${frames} frames, filmed in ${((Date.now() - began) / 1000).toFixed(0)} s)`);
    } catch (err) {
      failed++;
      console.error(`${locale}: ${(err as Error).message.split("\n").slice(0, 4).join(" | ")}`);
    }
  }
} finally {
  server.stop();
  await browser.close();
  rmSync(slides, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
