import { describe, expect, test } from "bun:test";
import { hintsAfterCuts } from "./cuts";
import { keepRangesToCuts } from "./highlightExport";
import { parseLabelTimestamp, tokenizeMath } from "../components/RichMarkdown";

describe("highlight reel & interactive artifact helpers", () => {
  test("keepRangesToCuts computes complement cuts cleanly", () => {
    const cuts = keepRangesToCuts(
      [
        { startSec: 10, endSec: 25 },
        { startSec: 50, endSec: 70 },
      ],
      100,
    );
    expect(cuts).toEqual([
      { start: 0, end: 10 },
      { start: 25, end: 50 },
      { start: 70, end: 105 },
    ]);
  });

  test("parseLabelTimestamp parses [hh:mm:ss] and [mm:ss] inside Mermaid node labels", () => {
    expect(parseLabelTimestamp("Auth Gateway [00:04:15]")).toBe(255);
    expect(parseLabelTimestamp("Deploy v2 [1:02:05]")).toBe(3725);
    expect(parseLabelTimestamp("Quick note [05:30]")).toBe(330);
    expect(parseLabelTimestamp("Plain box without time")).toBeNull();
    expect(parseLabelTimestamp("Invalid [99:99]")).toBeNull();
  });

  test("hintsAfterCuts drops hints inside cuts and shifts later hints (H7)", () => {
    const hints = [
      { at: 5, name: "Alice" },
      { at: 20, name: "Dropped" },
      { at: 50, name: "Bob" },
    ];
    const out = hintsAfterCuts(hints, [{ start: 10, end: 40 }]);
    expect(out).toEqual([
      { at: 5, name: "Alice" },
      { at: 20, name: "Bob" },
    ]);
  });

  test("tokenizeMath leaves currency strings untouched while rendering LaTeX math (H9)", () => {
    for (const currency of [
      "預算從$100萬增加到$200萬",
      "報價 US$100、US$200",
      "區間 $5-$10 每月",
      "Between $50 and $60 total",
    ]) {
      const tokens = tokenizeMath(currency);
      expect(tokens.every((t) => t.kind === "text")).toBe(true);
      expect(tokens.map((t) => t.value).join("")).toBe(currency);
    }

    const inline = tokenizeMath("公式 $E = mc^2$ 很重要");
    expect(inline).toEqual([
      { kind: "text", value: "公式 " },
      { kind: "inline", value: "E = mc^2" },
      { kind: "text", value: " 很重要" },
    ]);

    const display = tokenizeMath("推導如下：\n$$\\frac{1}{\\sqrt{d_k}}$$");
    expect(display).toEqual([
      { kind: "text", value: "推導如下：\n" },
      { kind: "display", value: "\\frac{1}{\\sqrt{d_k}}" },
    ]);
  });
});
