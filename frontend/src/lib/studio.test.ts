import { describe, expect, test } from "bun:test";
import { keepRangesToCuts } from "./highlightExport";
import { parseLabelTimestamp } from "../components/RichMarkdown";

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
});
