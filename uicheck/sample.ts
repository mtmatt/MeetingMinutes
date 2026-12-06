/**
 * The sample site the help pictures and the help video are taken from: the UI
 * check's server with its tidy data, and the app's own translations for the
 * labels a script clicks.
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Browser } from "playwright";
import { en } from "../frontend/src/i18n/en";
import { zhTW } from "../frontend/src/i18n/zh-TW";
import type { ServerInfo } from "./screens";

export const ROOT = resolve(import.meta.dir, "..");
export const LOCALES = ["zh-TW", "en"] as const;
export type Locale = (typeof LOCALES)[number];

/** The name the sample server keeps a language's accounts under. */
export const accountKey = (locale: Locale) => locale.toLowerCase().replace(/[^a-z]/g, "");

/** The text of a translation key in a language; a renamed key fails loudly. */
export const text = (locale: Locale) => (key: string) => {
  const dict = (locale === "en" ? en : zhTW) as unknown as Record<string, unknown>;
  const v = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], dict);
  if (typeof v !== "string") throw new Error(`no translation ${key}`);
  return v;
};

/** Three slide pictures, drawn in the browser, for the meetings' slides. `name` (the script's) goes into the temporary folder's name. */
export async function makeSlides(browser: Browser, name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `mm-${name}-slides-`));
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

export async function startServer(slides: string): Promise<{ info: ServerInfo; stop: () => void }> {
  const port = 9200 + Math.floor(Math.random() * 400);
  const child = spawn("bun", [join(import.meta.dir, "server.ts"), String(port), slides], {
    cwd: ROOT,
    env: { ...process.env, UICHECK_SAMPLE: "tidy", UICHECK_VARIANTS: JSON.stringify(LOCALES.map(accountKey)) },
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
