import { describe, expect, test } from "bun:test";
import { amountText } from "./format";

describe("amounts of a plan as recording time", () => {
  test("in the reader's units, rounded down so a balance is never overstated", () => {
    // One unit a minute: 412.4 units are 6 hours 52 minutes of recording.
    expect(amountText(412_400, 1, "zh-TW")).toBe("6 小時 52 分");
    expect(amountText(412_400, 1, "en")).toBe("6 h 52 min");
    expect(amountText(360_000, 1, "zh-TW")).toBe("6 小時");
    expect(amountText(21_000, 1, "zh-TW")).toBe("21 分鐘");
    expect(amountText(4_190, 1, "zh-TW")).toBe("4.1 分鐘");
    expect(amountText(600, 1, "zh-TW")).toBe("36 秒");
    expect(amountText(0, 1, "zh-TW")).toBe("0 分鐘");
    // Two units a minute halve the time.
    expect(amountText(120_000, 2, "zh-TW")).toBe("1 小時");
  });

  test("signed for the plan history", () => {
    expect(amountText(500_000, 1, "zh-TW", true)).toBe("+8 小時 20 分");
    expect(amountText(-3_000, 1, "zh-TW", true)).toBe("−3 分鐘");
    expect(amountText(-3_000, 1, "zh-TW")).toBe("−3 分鐘");
  });

  test("units when transcription is free (no time to convert to)", () => {
    expect(amountText(21_000, 0, "zh-TW")).toBe("21 額度");
  });
});
