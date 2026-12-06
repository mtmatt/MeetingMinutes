/**
 * The help page is written as Markdown, one file per language (zh-TW.md, en.md),
 * with three additions:
 *
 *   ## Title {#id}        a section (and "### Title {#id}" inside one): the id is the
 *                         page's anchor, the same in every language, so links from the
 *                         app (/help#summary) work whatever language the reader has.
 *   {{upload.submit}}     the text of a translation key: a button named in the help
 *                         is the button's own label, so renaming one renames it here.
 *   ![what it shows](library.webp)
 *                         a picture of the app, made by `bun run helpshots` into
 *                         frontend/public/help-shots/<language>/.
 *
 * A section's first line may be "<!-- only: prepaid -->": it is then for accounts
 * that pay with a plan (and for visitors), not for those that never pay.
 */
export interface HelpSection {
  id: string;
  title: string;
  /** Markdown, without the heading. */
  body: string;
  /** Sub-headings that have an anchor (links in the text and from the app lead to them). */
  parts: { id: string; title: string }[];
  only: "prepaid" | null;
}

const HEADING = /^(#{2,3}) (.+?) \{#([a-z][a-z0-9-]*)\}\s*$/;

export function parseHelp(markdown: string): HelpSection[] {
  const sections: HelpSection[] = [];
  let lines: string[] = [];
  const close = () => {
    const s = sections[sections.length - 1];
    if (!s) return;
    const only = /^\s*<!-- only: prepaid -->\s*$/m.test(lines.slice(0, 3).join("\n")) ? "prepaid" : null;
    s.only = only;
    s.body = lines.filter((l) => !/^\s*<!-- only: prepaid -->\s*$/.test(l)).join("\n").trim();
  };
  for (const line of markdown.split("\n")) {
    const h = HEADING.exec(line);
    if (h && h[1] === "##") {
      close();
      sections.push({ id: h[3]!, title: h[2]!, body: "", parts: [], only: null });
      lines = [];
      continue;
    }
    if (h) sections[sections.length - 1]?.parts.push({ id: h[3]!, title: h[2]! });
    lines.push(line);
  }
  close();
  return sections;
}

/** The translation keys a text names as {{key}}. */
export function helpKeys(markdown: string): string[] {
  return [...markdown.matchAll(/\{\{([A-Za-z0-9_.-]+)\}\}/g)].map((m) => m[1]!);
}

/** The pictures a text shows, by file name without its extension. */
export function helpShots(markdown: string): string[] {
  return [...markdown.matchAll(/!\[[^\]]*\]\(([a-z0-9-]+)\.webp\)/g)].map((m) => m[1]!);
}

/** `{{key}}` replaced by what `text` gives for the key. */
export function fillHelp(markdown: string, text: (key: string) => string): string {
  return markdown.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (_, key: string) => text(key));
}

/** A heading's text and anchor: "Title {#id}" is ["Title", "id"]; without an anchor, [text, null]. */
export function headingAnchor(text: string): [string, string | null] {
  const m = /^(.+?) \{#([a-z][a-z0-9-]*)\}\s*$/.exec(text);
  return m ? [m[1]!, m[2]!] : [text, null];
}
