import { describe, expect, test } from "bun:test";
import { ChangeDetector, SIG_H, SIG_N, SIG_W, repeatedSlides, type Decision, type Region } from "./slideDetector";

/**
 * Frames like a shared Google Meet tab, drawn at signature size: the
 * meeting's dark background, someone's camera, a clock, and the slide either
 * alone (presenting) or inside the Google Slides editor (toolbar, thumbnails,
 * notes). Text is drawn as rows of short strokes, which is what text looks
 * like at this size: each letter a little different in height and ink, so
 * other words differ letter by letter, as real text does.
 */

type Img = Uint8Array;

let seed = 1;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

function fill(img: Img, x: number, y: number, w: number, h: number, v: number) {
  for (let yy = Math.max(0, y); yy < Math.min(SIG_H, y + h); yy++) for (let xx = Math.max(0, x); xx < Math.min(SIG_W, x + w); xx++) img[yy * SIG_W + xx] = v;
}

/** A letter's look, from what it is (`salt`) and where: 0..3. */
const glyph = (salt: number, i: number) => (((salt * 7919 + i * 104729) ^ (salt >> 3)) >>> 0) % 4;

/**
 * A line of text: words of the given lengths (in letters), letters `size` points wide with a gap.
 * `salt` picks the letters: the same salt draws the same line.
 */
function text(img: Img, x: number, y: number, words: number[], v: number, size = 2, salt = 0) {
  let cx = x;
  let k = 0;
  for (const len of words) {
    for (let i = 0; i < len; i++, k++) {
      const g = glyph(salt, k);
      // Short letters ("a", "e") sit lower; tall ones reach up; some are fainter strokes.
      const top = g === 0 ? 1 : 0;
      const h = size + 1 - top + (g === 3 ? 1 : 0);
      const ink = g === 2 ? Math.round(v * 0.7 + (v > 128 ? 0 : 60)) : v;
      fill(img, cx, y + top, size, h, ink);
      cx += size + 1;
    }
    cx += size + 2;
  }
}

interface SlideSpec {
  title: number[];
  lines: number[][];
  /** Slide background (default: dark blue, like the screenshot). */
  bg?: number;
  /** Which letters its text is made of (other slides, other letters). */
  salt?: number;
}

interface FrameSpec {
  slide: SlideSpec;
  /** The slide inside the Google Slides editor (else presenting: the slide alone). */
  editor?: boolean;
  /** Which thumbnail is highlighted in the editor. */
  thumb?: number;
  /** Time, for the camera and the clock; no camera when absent. */
  cam?: number;
  clock?: number;
  /** A playing video inside the slide (changes every frame). */
  video?: number;
  /** Mouse pointer position. */
  pointer?: [number, number];
}

/** Where the slide is drawn, in each layout. */
export const SLIDE_EDITOR = { x: 70, y: 40, w: 180, h: 102 };
export const SLIDE_PRESENT = { x: 30, y: 14, w: 230, h: 130 };

function slideInto(img: Img, s: SlideSpec, box: { x: number; y: number; w: number; h: number }) {
  const bg = s.bg ?? 40;
  const ink = bg > 128 ? 20 : 235;
  fill(img, box.x, box.y, box.w, box.h, bg);
  // Text about as large, against the slide, as a slide's 20-point bullets.
  const scale = 3;
  const salt = s.salt ?? 0;
  text(img, box.x + 8, box.y + 8, s.title, ink, scale + 1, salt * 31 + 1);
  s.lines.forEach((words, i) => text(img, box.x + 12, box.y + 26 + i * (scale * 4 + 2), words, ink, scale, salt * 31 + 2 + i));
}

/** How blue each point is: the slide is navy, the meeting and the editor grey. */
function chromaOf(f: FrameSpec): Img {
  const c = new Uint8Array(SIG_N).fill(128);
  const box = f.editor ? SLIDE_EDITOR : SLIDE_PRESENT;
  if ((f.slide.bg ?? 40) < 128) fill(c, box.x, box.y, box.w, box.h, 190);
  return c;
}

function frame(f: FrameSpec): Img {
  const img = new Uint8Array(SIG_N).fill(22);
  if (f.editor) {
    // The editor: a white page with a toolbar, a column of thumbnails, the slide, notes below.
    fill(img, 6, 14, 262, 160, 246);
    text(img, 10, 17, [6, 4, 4, 6, 5, 6, 5, 4], 60, 1);
    text(img, 10, 23, [5, 3, 3, 8, 6, 6, 8], 90, 1);
    for (let k = 0; k < 6; k++) {
      const ty = 34 + k * 22;
      fill(img, 12, ty, 40, 20, k === f.thumb ? 120 : 200);
      fill(img, 14, ty + 2, 36, 16, 40);
      // A thumbnail's text is too small to make out at this size: a faint smudge, no sharp edges.
      text(img, 16, ty + 4, [4, 3, 5], 62, 1);
    }
    slideInto(img, f.slide, SLIDE_EDITOR);
    text(img, 72, 156, [5, 2, 3, 7, 5], 110, 1);
  } else {
    slideInto(img, f.slide, SLIDE_PRESENT);
  }
  if (f.video != null) {
    const box = f.editor ? SLIDE_EDITOR : SLIDE_PRESENT;
    for (let y = box.y + box.h - 40; y < box.y + box.h - 6; y++) for (let x = box.x + box.w - 70; x < box.x + box.w - 6; x++) img[y * SIG_W + x] = (x * 7 + y * 13 + f.video * 40) % 255;
  }
  if (f.cam != null) {
    // Someone's camera: a moving face over a moving background.
    fill(img, 272, 120, 44, 50, 70);
    const cx = 290 + Math.round(5 * Math.sin(f.cam * 1.7));
    const cy = 140 + Math.round(3 * Math.cos(f.cam * 2.3));
    fill(img, cx, cy, 12, 14, 180);
    for (let y = 120; y < 170; y += 2) img[y * SIG_W + 272 + Math.floor(rand() * 44)] = 150;
  }
  if (f.clock != null) text(img, 6, 4, [1, 1 + (f.clock % 3), 2], 230, 1);
  if (f.pointer) fill(img, f.pointer[0], f.pointer[1], 2, 3, 255);
  // Compression noise.
  for (let i = 0; i < SIG_N; i++) img[i] = Math.max(0, Math.min(255, img[i]! + Math.round((rand() - 0.5) * 8)));
  return img;
}

/** Ten different slides of one template: a title and bullets of different words. */
const SLIDES: SlideSpec[] = Array.from({ length: 10 }, (_, k) => ({
  salt: k + 1,
  title: [3 + (k % 4), 4 + ((k * 3) % 5), 5 + (k % 3)],
  lines: Array.from({ length: 3 + (k % 3) }, (_, j) => [2 + ((k + j) % 5), 4 + ((k * j) % 6), 3 + ((j * 7 + k) % 5), 5]),
}));

interface Step {
  /** Seconds this lasts (one sample a second). */
  secs: number;
  f: (t: number) => FrameSpec;
}

function run(steps: Step[]) {
  const d = new ChangeDetector();
  const out: { at: number; d: NonNullable<Decision> }[] = [];
  let t = 0;
  for (const s of steps) {
    for (let i = 0; i < s.secs; i++, t++) {
      const spec = s.f(t);
      const r = d.feed(frame(spec), t, chromaOf(spec));
      if (r) out.push({ at: t, d: r });
    }
  }
  const news = out.filter((o) => o.d.kind === "new").map((o) => (o.d as { at: number }).at);
  const updates = out.filter((o) => o.d.kind === "update").length;
  return { news, updates, region: d.contentRegion() };
}

const iou = (a: Region, b: Region) => {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const area = (r: Region) => (r.x1 - r.x0) * (r.y1 - r.y0);
  return inter / (area(a) + area(b) - inter);
};
const boxRegion = (b: { x: number; y: number; w: number; h: number }): Region => ({ x0: b.x / SIG_W, y0: b.y / SIG_H, x1: (b.x + b.w) / SIG_W, y1: (b.y + b.h) / SIG_H });

describe("slide changes in a Google Meet tab", () => {
  test("the Slides editor shared in Meet, with a camera: one picture per slide, at the right time", () => {
    seed = 1;
    const steps: Step[] = SLIDES.slice(0, 6).map((s, k) => ({ secs: 8, f: (t) => ({ slide: s, editor: true, thumb: k, cam: t, clock: Math.floor(t / 60) }) }));
    const r = run(steps);
    expect(r.news.length).toBe(6);
    // Each within two seconds of the change (0, 8, 16, ...).
    r.news.forEach((at, k) => expect(Math.abs(at - k * 8)).toBeLessThanOrEqual(2));
  });

  test("presenting (the slide alone), no camera, frames identical between changes", () => {
    seed = 2;
    const r = run(SLIDES.slice(0, 5).map((s) => ({ secs: 6, f: () => ({ slide: s }) })));
    expect(r.news.length).toBe(5);
  });

  test("a bullet appearing keeps the same slide (updated), not a new one", () => {
    seed = 3;
    const base = SLIDES[1]!;
    const r = run([
      { secs: 6, f: (t) => ({ slide: SLIDES[0]!, editor: true, thumb: 0, cam: t }) },
      { secs: 5, f: (t) => ({ slide: { ...base, lines: base.lines.slice(0, 1) }, editor: true, thumb: 1, cam: t }) },
      { secs: 5, f: (t) => ({ slide: { ...base, lines: base.lines.slice(0, 2) }, editor: true, thumb: 1, cam: t }) },
      { secs: 5, f: (t) => ({ slide: base, editor: true, thumb: 1, cam: t }) },
      { secs: 6, f: (t) => ({ slide: SLIDES[2]!, editor: true, thumb: 2, cam: t }) },
    ]);
    expect(r.news.length).toBe(3);
    expect(r.updates).toBeGreaterThanOrEqual(2);
  });

  test("going back to a slide shown before keeps no second copy", () => {
    seed = 4;
    const r = run([0, 1, 2, 0, 3].map((k) => ({ secs: 6, f: (t) => ({ slide: SLIDES[k]!, editor: true, thumb: k, cam: t }) })));
    expect(r.news.length).toBe(4);
  });

  test("a short slide after a busy one is still a new slide", () => {
    seed = 5;
    const thanks: SlideSpec = { title: [6], lines: [] };
    const r = run([
      { secs: 6, f: (t) => ({ slide: SLIDES[4]!, editor: true, thumb: 4, cam: t }) },
      { secs: 6, f: (t) => ({ slide: thanks, editor: true, thumb: 5, cam: t }) },
    ]);
    expect(r.news.length).toBe(2);
  });

  test("a slide of another colour is a new slide", () => {
    seed = 6;
    const r = run([
      { secs: 6, f: () => ({ slide: SLIDES[0]! }) },
      { secs: 6, f: () => ({ slide: { ...SLIDES[0]!, bg: 245 } }) },
    ]);
    expect(r.news.length).toBe(2);
  });

  test("a fade between slides is waited out", () => {
    seed = 7;
    const d = new ChangeDetector();
    const a = frame({ slide: SLIDES[0]! });
    const b = frame({ slide: SLIDES[1]! });
    const mid = a.map((v, i) => Math.round((v + b[i]!) / 2));
    const kinds = [a, a, a, a, a, mid, b, b, b, b].map((f, t) => d.feed(f, t)?.kind ?? null);
    expect(kinds.filter((k) => k === "new").length).toBe(2);
    // The fade itself is never kept.
    expect(kinds[5]).toBeNull();
  });

  test("a transition that stalls part way (a shared tab sending no frame for a while) keeps one picture", () => {
    seed = 11;
    const d = new ChangeDetector();
    const a = frame({ slide: SLIDES[0]! });
    const b = frame({ slide: SLIDES[1]! });
    const mid = a.map((v, i) => Math.round((v + b[i]!) / 2));
    const out = [a, a, a, a, mid, mid, mid, b, b, b, b, b].map((f, t) => d.feed(f, t));
    const news = out.filter((x) => x?.kind === "new");
    expect(news.length).toBe(2);
    // The half-way picture was replaced by the slide it led to, keeping when the change began.
    expect(out.some((x) => x?.kind === "update")).toBe(true);
  });

  test("a slide that arrives blurred and then sharpens (video quality catching up) is one slide", () => {
    seed = 12;
    const d = new ChangeDetector();
    const a = frame({ slide: SLIDES[0]! });
    const b = frame({ slide: SLIDES[1]! });
    const blur = new Uint8Array(SIG_N);
    for (let y = 0; y < SIG_H; y++)
      for (let x = 0; x < SIG_W; x++) {
        let sum = 0;
        let n = 0;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < SIG_H && xx >= 0 && xx < SIG_W) {
              sum += b[yy * SIG_W + xx]!;
              n++;
            }
          }
        blur[y * SIG_W + x] = Math.round(sum / n);
      }
    const out = [a, a, a, a, blur, blur, blur, b, b, b, b, b].map((f, t) => d.feed(f, t));
    expect(out.filter((x) => x?.kind === "new").length).toBe(2);
  });

  test("slides shown for a few seconds each are all kept", () => {
    seed = 13;
    const r = run(SLIDES.slice(0, 6).map((s) => ({ secs: 5, f: () => ({ slide: s }) })));
    expect(r.news.length).toBe(6);
  });

  test("a slide flicked past and straight back from leaves nothing behind", () => {
    seed = 14;
    const d = new ChangeDetector();
    const a = frame({ slide: SLIDES[0]! });
    const b = frame({ slide: SLIDES[1]! });
    const c = frame({ slide: SLIDES[2]! });
    const out = [a, a, a, a, b, b, b, a, a, a, a, c, c, c, c, c].map((f, t) => d.feed(f, t));
    expect(out.filter((x) => x?.kind === "new").length).toBe(3);
    expect(out.some((x) => x?.kind === "drop")).toBe(true);
    expect(d.count).toBe(2);
  });

  test("a clock ticking, a pointer moving and a camera do not count as slides", () => {
    seed = 8;
    const r = run([{ secs: 40, f: (t) => ({ slide: SLIDES[0]!, editor: true, thumb: 0, cam: t, clock: t, pointer: [100 + ((t * 13) % 120), 60 + ((t * 7) % 60)] as [number, number] }) }]);
    expect(r.news.length).toBe(1);
  });

  test("a video playing inside a slide keeps at most one extra picture", () => {
    seed = 9;
    const r = run([
      { secs: 6, f: () => ({ slide: SLIDES[0]! }) },
      { secs: 20, f: (t) => ({ slide: SLIDES[1]!, video: t }) },
      { secs: 6, f: () => ({ slide: SLIDES[2]! }) },
    ]);
    expect(r.news.length).toBeGreaterThanOrEqual(3);
    expect(r.news.length).toBeLessThanOrEqual(4);
  });

  test("black frames (a screen share starting) are skipped", () => {
    seed = 10;
    const d = new ChangeDetector();
    expect(d.feed(new Uint8Array(SIG_N), 0)).toBeNull();
    expect(d.feed(new Uint8Array(SIG_N), 1)).toBeNull();
    // The first slide is kept once it has held still for two samples, dated from when it appeared.
    expect(d.feed(frame({ slide: SLIDES[0]! }), 2)).toBeNull();
    expect(d.feed(frame({ slide: SLIDES[0]! }), 3)).toBeNull();
    expect(d.feed(frame({ slide: SLIDES[0]! }), 4)).toEqual({ kind: "new", at: 2 });
  });

  test("where the slide is: found from where it changed, in the editor and presenting", () => {
    seed = 11;
    const inEditor = run(SLIDES.slice(0, 6).map((s, k) => ({ secs: 6, f: (t) => ({ slide: s, editor: true, thumb: k, cam: t }) }))).region;
    expect(inEditor).not.toBeNull();
    expect(iou(inEditor!, boxRegion(SLIDE_EDITOR))).toBeGreaterThan(0.75);
    const presenting = run(SLIDES.slice(0, 6).map((s) => ({ secs: 6, f: () => ({ slide: s }) }))).region;
    // A navy slide on the meeting's near-black: found by its colour.
    expect(presenting).not.toBeNull();
    expect(iou(presenting!, boxRegion(SLIDE_PRESENT))).toBeGreaterThan(0.75);
  });

  test("no slide changes yet: no area to cut to", () => {
    seed = 12;
    expect(run([{ secs: 10, f: (t) => ({ slide: SLIDES[0]!, editor: true, thumb: 0, cam: t }) }]).region).toBeNull();
  });
});

/**
 * A Zoom meeting window recorded as a tab, like the one whose 200 pictures of
 * some 20 slides showed the problem: a strip of camera tiles along the top, a
 * shared slide below it. People on camera move for a moment and then hold
 * still; the speaking indicator moves from tile to tile; someone joins and an
 * avatar becomes a camera; the meeting's toolbar and banners show over the
 * slide while the pointer is over the window.
 */
interface ZoomSpec {
  /** The shared slide (none: the speaker's camera fills the window). */
  slide?: SlideSpec;
  /** Seconds since the start: who moves and who speaks follow from it. */
  t: number;
  /** Tiles showing a camera (the others an avatar). */
  cams?: number;
  /** The toolbar along the bottom and a banner at the top, over the slide. */
  toolbar?: boolean;
}

const ZOOM_SLIDE = { x: 70, y: 46, w: 180, h: 118 };
const TILES = 5;

/** Where a person in a tile is at `t`: they move for two seconds in every seven (more often for some), then hold still. */
function pose(person: number, t: number): number {
  const period = 5 + person * 2;
  const phase = (t + person * 3) % period;
  const bursts = Math.floor((t + person * 3) / period);
  const moving = phase < 2;
  // Where it was left after the last burst, and some movement during one.
  const rest = (bursts * 7 + person * 5) % 9;
  return moving ? rest + Math.round(3 * Math.sin(t * 5.1 + person)) : rest;
}

function zoomFrame(z: ZoomSpec): Img {
  const img = new Uint8Array(SIG_N).fill(18);
  const cams = z.cams ?? TILES;
  // Who is speaking changes every few seconds: a bright border on their tile.
  const speaker = Math.floor(z.t / 6) % TILES;
  for (let k = 0; k < TILES; k++) {
    const x = 40 + k * 50;
    fill(img, x, 6, 46, 30, 52);
    if (k < cams) {
      // A person: head and shoulders over a background with a poster on it.
      text(img, x + 4, 8, [5, 4], 120, 1, 900 + k);
      const p = pose(k, z.t);
      fill(img, x + 14 + p, 14, 12, 12, 170 + k * 8);
      fill(img, x + 8 + p, 27, 24, 9, 95 + k * 6);
    } else {
      // An avatar: a disc with initials.
      fill(img, x + 17, 13, 12, 12, 140);
      text(img, x + 20, 17, [2], 30, 1, 700 + k);
    }
    // The name under the tile.
    text(img, x + 2, 38, [4, 3], 150, 1, 800 + k);
    if (k === speaker) {
      fill(img, x - 1, 5, 48, 1, 200);
      fill(img, x - 1, 36, 48, 1, 200);
      fill(img, x - 1, 5, 1, 32, 200);
      fill(img, x + 46, 5, 1, 32, 200);
    }
  }
  if (z.slide) {
    slideInto(img, z.slide, ZOOM_SLIDE);
  } else {
    // The speaker's camera fills the window: a person who moves now and then, a wall with a logo.
    fill(img, 40, 46, 240, 130, 70);
    text(img, 80, 60, [3, 6, 5], 110, 4, 990);
    const p = pose(1, z.t) * 2;
    fill(img, 140 + p, 90, 40, 46, 175);
    fill(img, 120 + p, 136, 80, 40, 100);
  }
  if (z.toolbar) {
    // The meeting's toolbar over the bottom of the window, and a banner over the top of the slide.
    fill(img, 0, 162, SIG_W, 18, 34);
    for (let k = 0; k < 9; k++) {
      fill(img, 40 + k * 28, 165, 8, 7, 200);
      text(img, 36 + k * 28, 174, [4], 170, 1, 600 + k);
    }
    fill(img, 110, 46, 100, 8, 60);
    text(img, 114, 48, [6, 3, 7], 230, 1, 500);
  }
  for (let i = 0; i < SIG_N; i++) img[i] = Math.max(0, Math.min(255, img[i]! + Math.round((rand() - 0.5) * 8)));
  return img;
}

/** Feed a Zoom window twice a second (as a recorded tab is looked at) from `from` to `to` seconds. */
function runZoom(spec: (t: number) => Omit<ZoomSpec, "t">, secs: number) {
  const d = new ChangeDetector();
  const news: number[] = [];
  for (let i = 0; i < secs * 2; i++) {
    const t = i / 2;
    const r = d.feed(zoomFrame({ ...spec(t), t }), t);
    if (r?.kind === "new") news.push(r.at);
  }
  return { news, count: d.count };
}

describe("slide changes in a Zoom window (cameras along the top)", () => {
  test("people moving now and then, the speaker changing and someone joining keep one picture per slide", () => {
    seed = 21;
    // Six slides of 40 seconds; the fifth person joins (avatar to camera) during the third.
    const r = runZoom((t) => ({ slide: SLIDES[Math.floor(t / 40)]!, cams: t < 95 ? 4 : 5 }), 240);
    expect(r.news.length).toBe(6);
    r.news.forEach((at, k) => expect(Math.abs(at - k * 40)).toBeLessThanOrEqual(2));
  });

  test("the meeting's toolbar and a banner showing over the slide for a while are not another slide", () => {
    seed = 22;
    // The pointer rests over the window from 10 to 22 seconds, and again from 40 to 45.
    const r = runZoom((t) => ({ slide: SLIDES[0]!, toolbar: (t >= 10 && t < 22) || (t >= 40 && t < 45) }), 60);
    expect(r.news.length).toBe(1);
    expect(r.count).toBe(1);
  });

  test("a speaker's camera filling the window, moving now and then, is kept once", () => {
    seed = 23;
    const r = runZoom(() => ({}), 90);
    expect(r.news.length).toBe(1);
  });

  test("after a stretch on camera, the next slide is kept as usual", () => {
    seed = 24;
    const r = runZoom((t) => (t < 30 ? { slide: SLIDES[2]! } : t < 90 ? {} : { slide: SLIDES[3]! }), 130);
    expect(r.news.length).toBe(3);
    expect(Math.abs(r.news[2]! - 90)).toBeLessThanOrEqual(2);
  });
});

describe("repeats among slides already saved", () => {
  test("the same slide with the cameras, the speaker or a toolbar changed is a repeat; another slide is not", () => {
    seed = 31;
    const pics = [
      zoomFrame({ slide: SLIDES[0]!, t: 1 }),
      zoomFrame({ slide: SLIDES[0]!, t: 13 }), // cameras moved, another speaker
      zoomFrame({ slide: SLIDES[0]!, t: 20, toolbar: true }),
      zoomFrame({ slide: SLIDES[0]!, t: 27 }), // the toolbar gone again
      zoomFrame({ slide: SLIDES[1]!, t: 33 }),
      zoomFrame({ slide: SLIDES[1]!, t: 44, cams: 4 }), // someone's camera off
      zoomFrame({ slide: SLIDES[2]!, t: 50 }),
    ];
    const repeats = repeatedSlides(pics);
    // The toolbar picture may be kept or not; the others are decided.
    expect(repeats).toContain(1);
    expect(repeats).toContain(3);
    expect(repeats).toContain(5);
    expect(repeats).not.toContain(0);
    expect(repeats).not.toContain(4);
    expect(repeats).not.toContain(6);
  });

  test("a picture that could not be read is kept, and the next is not compared with it", () => {
    seed = 32;
    const a = zoomFrame({ slide: SLIDES[0]!, t: 1 });
    expect(repeatedSlides([a, null, zoomFrame({ slide: SLIDES[0]!, t: 13 })])).toEqual([]);
  });
});

describe("cutting to the slide", () => {
  test("without colour, a navy slide on the near-black meeting has no clear border: no cut", () => {
    seed = 13;
    const d = new ChangeDetector();
    let t = 0;
    for (const s of SLIDES.slice(0, 5)) for (let i = 0; i < 6; i++, t++) d.feed(frame({ slide: s }), t);
    expect(d.contentRegion()).toBeNull();
  });
});

test("it says which kept slide is on screen, also when an earlier one comes back", () => {
  const d = new ChangeDetector();
  const shown: (number | null)[] = [];
  for (let t = 0; t < 30; t++) {
    const slide = t < 10 || t >= 20 ? SLIDES[0]! : SLIDES[1]!;
    d.feed(frame({ slide }), t);
    shown.push(d.showing);
  }
  expect([shown[9], shown[19], shown[29]]).toEqual([0, 1, 0]);
  // While it is changing nothing is claimed, above all not the slide that is gone.
  expect([shown[10], shown[20]]).toEqual([null, null]);
});
