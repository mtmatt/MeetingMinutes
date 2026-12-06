/**
 * The pictures in the help page (/help): the app itself, opened with the UI
 * check's sample data and photographed, once in each language.
 *
 *   bun run build && bun run helpshots           # every picture
 *   bun run helpshots --only summary              # those whose name contains "summary"
 *
 * Writes frontend/public/help-shots/<language>/<name>.webp and the pictures' sizes to
 * frontend/src/help/shots.json. The help text (frontend/src/help/*.md) names a
 * picture as ![what it shows](<name>.webp); a test checks that each one named
 * exists. Run it again after a change to the pages shown, and look at the
 * result: a picture is only right if a person has looked at it.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { en } from "../frontend/src/i18n/en";
import { zhTW } from "../frontend/src/i18n/zh-TW";
import type { Account, ServerInfo } from "./screens";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "frontend", "public", "help-shots");
const SIZES = join(ROOT, "frontend", "src", "help", "shots.json");
const LOCALES = ["zh-TW", "en"] as const;
type Locale = (typeof LOCALES)[number];
/** Pictures are taken at twice the size they are shown, and no wider than this (the reading column, twice). */
const MAX_WIDTH = 1520;

type Box = { x: number; y: number; width: number; height: number };
interface Shot {
  name: string;
  as?: "member" | "newcomer" | "learner";
  path: (a: Account) => string;
  /** The window; 1180 × 820 unless given. */
  window?: [number, number];
  /** Wait for this, then do `act` (open a menu, type a search). */
  ready: string;
  act?: (page: Page, t: (key: string) => string) => Promise<void>;
  /** What to keep: these elements together (the first of each), with `pad` around them. */
  keep: string[];
  pad?: number;
  /** No taller than this (from the top of what is kept). */
  maxHeight?: number;
  /** Taken out of the picture: the player fixed to the foot of the window, when it would lie over what is shown. */
  hide?: string[];
}

const text = (locale: Locale) => (key: string) => {
  const dict = (locale === "en" ? en : zhTW) as unknown as Record<string, unknown>;
  const v = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], dict);
  if (typeof v !== "string") throw new Error(`no translation ${key}`);
  return v;
};

const meeting = (a: Account) => `/m/${a.meetings.ready}`;
/** The meeting page's player, fixed to the foot of the window. */
const PLAYER = ".player";
const summaryTab = async (page: Page) => {
  const tabs = page.locator(".meeting-tabs [role=tab]");
  if (await tabs.first().isVisible()) await tabs.nth(1).click();
  await page.locator(".summary-panel").waitFor();
};

const SHOTS: Shot[] = [
  // The first-use guide, as a newcomer sees it.
  { name: "guide", as: "newcomer", path: () => "/", ready: ".guide-card", keep: [".masthead", ".guide-card"], pad: 0 },
  { name: "guide-meeting", as: "learner", path: (a) => `/m/${a.learnerMeetings.ready}`, ready: ".guide-strip", hide: [PLAYER], keep: [".guide-strip", ".meeting-head", ".legend"], pad: 16 },

  // Adding a recording.
  {
    name: "add-menu",
    path: () => "/",
    ready: ".ledger",
    act: async (page) => {
      await page.locator(".masthead-new").click();
      await page.locator("[role=menu]").waitFor();
    },
    keep: [".masthead-actions", "[role=menu]"],
    pad: 16,
  },
  { name: "upload", path: () => "/new", ready: ".upload-form", keep: [".upload .page-head", ".upload-form .form-step >> nth=0", ".upload-form .form-step >> nth=1"], pad: 24 },
  { name: "upload-summary", path: () => "/new", ready: ".upload-form", keep: [".upload-form .form-step >> nth=2"], pad: 16, maxHeight: 620 },
  {
    name: "upload-settings",
    path: () => "/new",
    ready: ".upload-form",
    act: async (page) => {
      await page.locator(".advanced-toggle").click();
      await page.locator(".advanced-body").waitFor();
    },
    keep: [".upload-form .advanced"],
    pad: 16,
  },
  {
    name: "record",
    path: () => "/new?mode=record",
    ready: ".upload-form",
    keep: [".upload-form .form-step >> nth=0"],
    pad: 16,
  },

  // The library.
  { name: "library", path: () => "/", ready: ".ledger", keep: [".masthead", ".library"], pad: 0, maxHeight: 760 },
  {
    name: "search",
    path: () => "/",
    ready: ".ledger",
    act: async (page) => {
      await page.locator("main input").first().fill("預算");
      await page.locator(".ledger-preview mark").first().waitFor();
    },
    keep: [".library-head", ".ledger-row >> nth=0"],
    pad: 16,
  },
  { name: "processing", path: (a) => `/m/${a.meetings.processing}`, ready: ".pipeline", keep: [".meeting-head", ".pipeline"], pad: 16 },

  // A meeting.
  { name: "meeting", path: meeting, window: [1280, 860], ready: ".transcript", keep: [".masthead", ".meeting"], pad: 0, maxHeight: 860 },
  {
    name: "speaker-rename",
    path: meeting,
    ready: ".legend",
    act: async (page) => {
      await page.locator(".legend-name").first().click();
      await page.locator(".legend input").first().waitFor();
    },
    hide: [PLAYER],
    keep: [".legend"],
    pad: 16,
  },
  { name: "transcript", path: meeting, ready: ".transcript", hide: [PLAYER], keep: [".transcript"], pad: 12, maxHeight: 620 },
  {
    name: "refine",
    path: meeting,
    ready: ".refine-note",
    act: async (page, t) => {
      await page.locator(".refine-note button", { hasText: t("refine.review") }).click();
      await page.locator(".seg.reviewing .refine-accept").first().waitFor();
      await page.evaluate(() => window.scrollTo(0, 0));
    },
    // The note and the sentences it is about, without the speakers and tools between them.
    hide: [PLAYER, ".legend", ".transcript-tools"],
    keep: [".refine-note", ".transcript-body"],
    pad: 12,
    maxHeight: 600,
  },
  { name: "summary", path: meeting, window: [1180, 1400], ready: ".summary-panel", act: summaryTab, hide: [PLAYER], keep: [".summary-panel"], pad: 16, maxHeight: 860 },
  {
    name: "summary-composer",
    path: meeting,
    ready: ".summary-panel",
    act: async (page) => {
      await summaryTab(page);
      await page.locator(".summary-actions > button").last().click();
      await page.locator("[role=dialog]").waitFor();
    },
    window: [1180, 1500],
    keep: ["[role=dialog]"],
    pad: 0,
    maxHeight: 760,
  },
  {
    name: "export",
    path: meeting,
    ready: ".meeting-actions",
    act: async (page, t) => {
      await page.locator(".meeting-actions button", { hasText: t("meeting.export") }).click();
      await page.locator("[role=menu]").waitFor();
    },
    window: [1180, 1200],
    keep: [".meeting-actions", "[role=menu]"],
    pad: 12,
  },
  {
    name: "meeting-menu",
    path: meeting,
    ready: ".meeting-actions",
    act: async (page) => {
      await page.locator(".meeting-actions .menu-anchor button").last().click();
      await page.locator("[role=menu]").waitFor();
    },
    keep: [".meeting-actions", "[role=menu]"],
    pad: 16,
  },

  // Lists kept between meetings.
  { name: "templates", path: () => "/templates", ready: "main", keep: ["main.page"], pad: 0, maxHeight: 640 },
  { name: "glossaries", path: () => "/glossaries", ready: "main", keep: ["main.page"], pad: 0, maxHeight: 600 },
  { name: "voices", path: () => "/voices", ready: "main", keep: ["main.page"], pad: 0, maxHeight: 760 },

  // The account.
  { name: "billing", path: () => "/billing", ready: "main", keep: ["main.page"], pad: 0, maxHeight: 590 },
  { name: "usage", path: () => "/usage", ready: "main", keep: ["main.page"], pad: 0, maxHeight: 700 },
  { name: "settings", path: () => "/settings", ready: "main", keep: ["main.page"], pad: 0, maxHeight: 760 },
  {
    name: "account-menu",
    path: () => "/",
    ready: ".ledger",
    act: async (page) => {
      await page.locator("header .menu-anchor button").last().click();
      await page.locator("[role=menu]").waitFor();
    },
    keep: [".masthead-actions", "[role=menu]"],
    pad: 16,
  },
];

// ------------------------------------------------------------------ options

const only: string[] = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--only") only.push(args[++i] ?? "");
  else {
    console.error(`unknown option: ${args[i]}`);
    process.exit(2);
  }
}
const shots = only.length ? SHOTS.filter((s) => only.some((o) => s.name.includes(o))) : SHOTS;
if (!shots.length) {
  console.error(`No such picture. There are: ${SHOTS.map((s) => s.name).join(", ")}.`);
  process.exit(2);
}
if (!existsSync(join(ROOT, "frontend", "dist", "index.html"))) {
  console.error("Build the web interface first: bun run build");
  process.exit(2);
}

// ------------------------------------------------------------------ the sample site

/** Three slide pictures, drawn in the browser, for the meetings' slides. */
async function makeSlides(browser: Browser): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "mm-helpshots-slides-"));
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const slides = [
    ["#1b3a6b", "#fff", "產品週會", "2026 年 11 月 · 第 48 週"],
    ["#f4f1ea", "#1b1b1b", "時程與里程碑", "整合測試 12/3 · 上線 12/10 · 回顧 12/17"],
    ["#0f5132", "#fff", "預算與風險", "雲端 GPU 費用另列 · 手機播放器版面"],
  ];
  for (const [i, [bg, fg, title, sub]] of slides.entries()) {
    await page.setContent(
      `<body style="margin:0;width:1280px;height:720px;background:${bg};color:${fg};font-family:sans-serif;display:grid;place-content:center;text-align:center">
       <h1 style="font-size:88px;margin:0">${title}</h1><p style="font-size:36px;opacity:.8">${sub}</p></body>`,
    );
    await page.screenshot({ path: join(dir, `slide-${i}.jpg`), type: "jpeg", quality: 70 });
  }
  await page.close();
  return dir;
}

async function startServer(slides: string): Promise<{ info: ServerInfo; stop: () => void }> {
  const port = 9200 + Math.floor(Math.random() * 400);
  const child = spawn("bun", [join(import.meta.dir, "server.ts"), String(port), slides], {
    cwd: ROOT,
    env: { ...process.env, UICHECK_SAMPLE: "tidy", UICHECK_VARIANTS: JSON.stringify(LOCALES.map((l) => l.toLowerCase().replace(/[^a-z]/g, ""))) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const info = await new Promise<ServerInfo>((ok, fail) => {
    let buf = "";
    // Only while it starts: a server that never says it is ready is stopped, not left behind.
    const late = setTimeout(() => {
      child.kill();
      fail(new Error("the sample server did not start within 60 s"));
    }, 60_000);
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const line = buf.split("\n").find((l) => l.startsWith('{"ready"'));
      if (!line) return;
      clearTimeout(late);
      ok(JSON.parse(line) as ServerInfo);
    });
    child.on("exit", (code) => {
      clearTimeout(late);
      fail(new Error(`the sample server stopped (${code})`));
    });
  });
  child.stdout.on("data", () => {});
  return { info, stop: () => child.kill() };
}

// ------------------------------------------------------------------ pictures

const STILL = `*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important;
  transition-duration: 0s !important; transition-delay: 0s !important; caret-color: transparent !important; }`;

/** A PNG as WebP no wider than MAX_WIDTH, encoded by the browser (nothing else to install). */
async function toWebp(page: Page, png: Buffer): Promise<{ data: Buffer; width: number; height: number }> {
  const out = await page.evaluate(
    async ({ b64, max }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const scale = Math.min(1, max / img.naturalWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext("2d")!;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return { url: canvas.toDataURL("image/webp", 0.86), width: canvas.width, height: canvas.height };
    },
    { b64: png.toString("base64"), max: MAX_WIDTH },
  );
  return { data: Buffer.from(out.url.split(",")[1]!, "base64"), width: out.width, height: out.height };
}

async function take(browser: Browser, encoder: Page, base: string, info: ServerInfo, locale: Locale, shot: Shot) {
  const [width, height] = shot.window ?? [1180, 820];
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    colorScheme: "light",
    locale: locale === "en" ? "en-US" : "zh-TW",
    timezoneId: "Asia/Taipei",
  });
  try {
    await ctx.addInitScript((css: string) => {
      document.addEventListener("DOMContentLoaded", () => {
        const s = document.createElement("style");
        s.textContent = css;
        document.head.appendChild(s);
      });
    }, STILL);
    const account = info.accounts[locale.toLowerCase().replace(/[^a-z]/g, "")]!;
    const H = { "content-type": "application/json", "x-mm-client": "1" };
    const login = await ctx.request.post(base + "/api/auth/login", { headers: H, data: { username: account[shot.as ?? "member"], password: info.password } });
    if (!login.ok()) throw new Error(`sign-in failed: ${login.status()}`);
    await ctx.request.patch(base + "/api/me", { headers: H, data: { newUi: true, theme: "light", locale } });
    const page = await ctx.newPage();
    await page.goto(base + shot.path(account), { waitUntil: "domcontentloaded" });
    await page.locator(shot.ready).first().waitFor({ timeout: 15_000 });
    if (shot.hide) await page.addStyleTag({ content: `${shot.hide.join(", ")} { display: none !important; }` });
    if (shot.act) await shot.act(page, text(locale));
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(250);

    // What is kept, as one box. The window grows until it holds all of it, so nothing has to be
    // scrolled to (a scrolled page would have its fixed header and bars across the picture).
    const pad = shot.pad ?? 0;
    const measure = async () => {
      const boxes: Box[] = [];
      for (const sel of shot.keep) {
        const box = await page.locator(sel).first().boundingBox({ timeout: 5000 });
        if (!box) throw new Error(`nothing matches ${sel}`);
        boxes.push(box);
      }
      const x0 = Math.max(0, Math.min(...boxes.map((b) => b.x)) - pad);
      const y0 = Math.max(0, Math.min(...boxes.map((b) => b.y)) - pad);
      const x1 = Math.min(width, Math.max(...boxes.map((b) => b.x + b.width)) + pad);
      let y1 = Math.max(...boxes.map((b) => b.y + b.height)) + pad;
      if (shot.maxHeight) y1 = Math.min(y1, y0 + shot.maxHeight);
      return { x0, y0, x1, y1 };
    };
    let box = await measure();
    // Room below as well: a bar fixed to the foot of the window must not lie over what is kept.
    if (box.y1 > height - 160) {
      await page.setViewportSize({ width, height: Math.ceil(box.y1) + 200 });
      await page.waitForTimeout(250);
      box = await measure();
    }
    const png = await page.screenshot({ clip: { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 } });
    return await toWebp(encoder, png);
  } finally {
    await ctx.close();
  }
}

// ------------------------------------------------------------------ run

const browser = await chromium.launch();
const slides = await makeSlides(browser);
const server = await startServer(slides).catch(async (err) => {
  await browser.close();
  rmSync(slides, { recursive: true, force: true });
  throw err;
});
const sizes: Record<string, Record<string, [number, number]>> = existsSync(SIZES) ? JSON.parse(readFileSync(SIZES, "utf8")) : {};
let failed = 0;
try {
  const base = `http://127.0.0.1:${server.info.port}`;
  const encoder = await browser.newPage();
  for (const locale of LOCALES) {
    mkdirSync(join(OUT, locale), { recursive: true });
    sizes[locale] ??= {};
    for (const shot of shots) {
      try {
        const { data, width, height } = await take(browser, encoder, base, server.info, locale, shot);
        writeFileSync(join(OUT, locale, `${shot.name}.webp`), data);
        sizes[locale]![shot.name] = [width, height];
        console.log(`${locale}/${shot.name}.webp  ${width}×${height}  ${(data.byteLength / 1024).toFixed(0)} KB`);
      } catch (err) {
        failed++;
        console.error(`${locale}/${shot.name}: ${(err as Error).message.split("\n")[0]}`);
      }
    }
  }
} finally {
  server.stop();
  await browser.close();
  rmSync(slides, { recursive: true, force: true });
}
// Sorted, so the file only changes where a picture did.
const sorted = Object.fromEntries(Object.keys(sizes).sort().map((l) => [l, Object.fromEntries(Object.entries(sizes[l]!).sort(([a], [b]) => a.localeCompare(b)))]));
writeFileSync(SIZES, JSON.stringify(sorted, null, 2) + "\n");
process.exit(failed ? 1 : 0);
