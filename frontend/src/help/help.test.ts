import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { en } from "../i18n/en";
import { zhTW } from "../i18n/zh-TW";
import { GUIDE_STEPS } from "../lib/guide";
import { fillHelp, headingAnchor, helpKeys, helpShots, parseHelp } from "./parse";
import shots from "./shots.json";

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
const TEXT = { "zh-TW": read("zh-TW.md"), en: read("en.md") };
const DICT = { "zh-TW": zhTW, en } as Record<string, unknown>;
const lookup = (dict: unknown, key: string) => key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], dict);
const PICTURES = join(import.meta.dir, "..", "..", "public", "help-shots");

describe("reading the help text", () => {
  test("sections, their anchors, their parts and who they are for", () => {
    const s = parseHelp(["intro, ignored", "## One {#one}", "a", "### Part {#part}", "b", "### No anchor", "## Two {#two}", "<!-- only: prepaid -->", "", "c"].join("\n"));
    expect(s.map((x) => [x.id, x.title, x.only])).toEqual([
      ["one", "One", null],
      ["two", "Two", "prepaid"],
    ]);
    expect(s[0]!.parts).toEqual([{ id: "part", title: "Part" }]);
    expect(s[0]!.body).toBe("a\n### Part {#part}\nb\n### No anchor");
    expect(s[1]!.body).toBe("c");
    expect(headingAnchor("Part {#part}")).toEqual(["Part", "part"]);
    expect(headingAnchor("No anchor")).toEqual(["No anchor", null]);
  });

  test("{{keys}} become the app's own words", () => {
    expect(fillHelp("press “{{a.b}}”, then {{c}}", (k) => k.toUpperCase())).toBe("press “A.B”, then C");
    expect(helpKeys("{{a.b}} {{builtin.builtin-minutes.name}} {not} {{c}}")).toEqual(["a.b", "builtin.builtin-minutes.name", "c"]);
    expect(helpShots("![x](one.webp) text ![](two-b.webp) ![no](http://e/x.png)")).toEqual(["one", "two-b"]);
  });
});

describe("the help text", () => {
  for (const [locale, text] of Object.entries(TEXT)) {
    test(`${locale}: every button it names is one the app has`, () => {
      const keys = helpKeys(text);
      expect(keys.length).toBeGreaterThan(40);
      const missing = keys.filter((k) => typeof lookup(DICT[locale], k) !== "string");
      expect(missing).toEqual([]);
      // A label that takes a value ("{n} speakers") would show its braces.
      expect(keys.filter((k) => /\{[a-z]+\}/i.test(lookup(DICT[locale], k) as string))).toEqual([]);
    });

    test(`${locale}: every picture it shows has been taken, with a description`, () => {
      const names = helpShots(text);
      expect(names.length).toBeGreaterThan(15);
      expect(names.filter((n) => !existsSync(join(PICTURES, locale, `${n}.webp`)))).toEqual([]);
      const sizes = (shots as Record<string, Record<string, number[]>>)[locale] ?? {};
      expect(names.filter((n) => sizes[n]?.length !== 2)).toEqual([]);
      expect([...text.matchAll(/!\[([^\]]*)\]\(/g)].filter((m) => m[1]!.trim().length < 12)).toEqual([]);
    });

    test(`${locale}: links inside the page lead to a part of it`, () => {
      const sections = parseHelp(text);
      const anchors = new Set(sections.flatMap((s) => [s.id, ...s.parts.map((p) => p.id)]));
      const links = [...text.matchAll(/\]\(#([a-z0-9-]+)\)/g)].map((m) => m[1]!);
      expect(links.filter((l) => !anchors.has(l))).toEqual([]);
      // Every anchor once.
      expect(anchors.size).toBe(sections.reduce((n, s) => n + 1 + s.parts.length, 0));
    });
  }

  test("both languages have the same sections, parts and pictures, in the same order", () => {
    const shape = (text: string) => parseHelp(text).map((s) => [s.id, s.only, s.parts.map((p) => p.id), helpShots(s.body)]);
    expect(shape(TEXT.en)).toEqual(shape(TEXT["zh-TW"]));
  });

  test("the first-use guide's links (/help#step) have somewhere to land", () => {
    const ids = parseHelp(TEXT.en).map((s) => s.id);
    // Each step's own part, and "status" for a recording still being transcribed (components/Guide.tsx).
    for (const id of [...GUIDE_STEPS, "status"]) expect(ids).toContain(id);
  });

  test("no picture is left that the text does not show", () => {
    for (const [locale, text] of Object.entries(TEXT)) {
      const shown = new Set(helpShots(text));
      const sizes = (shots as Record<string, Record<string, number[]>>)[locale] ?? {};
      expect(Object.keys(sizes).filter((n) => !shown.has(n))).toEqual([]);
    }
  });
});
