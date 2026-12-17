import { describe, expect, test } from "bun:test";
import { afterCuts, cutAt, cutClock, cutSeconds, normalizeCuts, parseCutClock, sameCuts, slidesAfterCuts } from "./cuts";

describe("cuts", () => {
  test("are ordered, kept inside the recording, and joined when they meet", () => {
    expect(
      normalizeCuts(
        [
          { start: 50, end: 70 },
          { start: -5, end: 10 },
          { start: 8, end: 20 },
          { start: 20.05, end: 22 },
          { start: 95, end: 200 },
          { start: 30, end: 30.01 },
        ],
        100,
      ),
    ).toEqual([
      { start: 0, end: 22 },
      { start: 50, end: 70 },
      { start: 95, end: 100 },
    ]);
  });

  test("do not change the list they are made from", () => {
    const given = [{ start: 0, end: 5 }, { start: 4, end: 9 }];
    normalizeCuts(given, 100);
    expect(given).toEqual([{ start: 0, end: 5 }, { start: 4, end: 9 }]);
  });

  const cuts = [
    { start: 0, end: 10 },
    { start: 50, end: 70 },
  ];

  test("move what follows them earlier", () => {
    expect(cutSeconds(cuts)).toBe(30);
    expect(afterCuts(cuts, 5)).toBe(0);
    expect(afterCuts(cuts, 10)).toBe(0);
    expect(afterCuts(cuts, 40)).toBe(30);
    expect(afterCuts(cuts, 60)).toBe(40);
    expect(afterCuts(cuts, 100)).toBe(70);
  });

  test("hold a moment from their start up to their end", () => {
    expect(cutAt(cuts, 50)).toEqual({ start: 50, end: 70 });
    expect(cutAt(cuts, 69.9)).toEqual({ start: 50, end: 70 });
    expect(cutAt(cuts, 70)).toBeUndefined();
    expect(cutAt(cuts, 49.9)).toBeUndefined();
  });

  test("are compared by value", () => {
    expect(sameCuts(cuts, cuts.map((c) => ({ ...c })))).toBe(true);
    expect(sameCuts(cuts, cuts.slice(1))).toBe(false);
    expect(sameCuts([{ start: 0, end: 1 }], [{ start: 0, end: 2 }])).toBe(false);
  });
});

describe("slides of a shortened recording", () => {
  const slide = (n: string, at: number, ...seen: [number, number][]) => ({ n, at, seen: seen.map(([start, end]) => ({ start, end })) });
  const left = (cuts: { start: number; end: number }[], ...slides: ReturnType<typeof slide>[]) => slidesAfterCuts(slides, cuts).map((s) => [s.n, s.at]);

  test("move with the sound", () => {
    expect(left([{ start: 50, end: 70 }], slide("a", 0, [1, 40]), slide("b", 40, [41, 90]), slide("c", 90, [91, 99]))).toEqual([
      ["a", 0],
      ["b", 40],
      ["c", 70],
    ]);
  });

  test("go when they were only up during a cut, even if an earlier slide came back after", () => {
    expect(left([{ start: 38, end: 60 }], slide("a", 0, [1, 39], [56, 100]), slide("secret", 40, [41, 55]))).toEqual([["a", 0]]);
  });

  test("go when their picture was changed during a cut and not up after it", () => {
    expect(left([{ start: 50, end: 70 }], slide("added to at 60", 40, [60, 68]))).toEqual([]);
    expect(left([{ start: 50, end: 70 }], slide("still up at 80", 40, [60, 80]))).toEqual([["still up at 80", 40]]);
  });

  test("the one still up when a trimmed beginning ends opens the recording", () => {
    expect(left([{ start: 0, end: 10 }], slide("a", 2, [3, 5]), slide("b", 6, [7, 29]), slide("c", 30, [31, 90]))).toEqual([
      ["b", 0],
      ["c", 20],
    ]);
  });

  test("one first up in a cut starts where it is next seen", () => {
    expect(left([{ start: 10, end: 20 }], slide("a", 12, [13, 15], [50, 60]), slide("b", 22, [23, 49]))).toEqual([
      ["b", 12],
      ["a", 40],
    ]);
  });

  test("go when it is not known when they were up", () => {
    expect(slidesAfterCuts([{ at: 5 }], [{ start: 50, end: 70 }])).toEqual([]);
  });
});

describe("times typed by hand", () => {
  test("are written to a tenth of a second", () => {
    expect([0, 5.04, 59.97, 3723.4].map(cutClock)).toEqual(["0:00.0", "0:05.0", "1:00.0", "1:02:03.4"]);
  });
  test("are read back, in full or as seconds", () => {
    expect(["1:02:03.4", "62:03", "75", " 0:05. ", "1：30"].map(parseCutClock)).toEqual([3723.4, 3723, 75, 5, 90]);
    expect(["", "abc", "1:2:3:4", "-5", "1:", "1.5:00"].map(parseCutClock)).toEqual([null, null, null, null, null, null]);
  });
});
