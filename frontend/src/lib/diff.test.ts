import { describe, expect, test } from "bun:test";
import { charDiff } from "./diff";

const render = (parts: ReturnType<typeof charDiff>) => parts.map((p) => (p.kind === "same" ? p.text : p.kind === "del" ? `[-${p.text}]` : `[+${p.text}]`)).join("");

describe("charDiff", () => {
  test("a misheard word becomes one change", () => {
    expect(render(charDiff("上週完成了等入流程的改版", "上週完成了登入流程的改版"))).toBe("上週完成了[-等][+登]入流程的改版");
  });

  test("two characters with one matching between them read as one change", () => {
    expect(render(charDiff("列成鳳嫌項目", "列成風險項目"))).toBe("列成[-鳳嫌][+風險]項目");
    expect(render(charDiff("abXcYd", "abPcQd"))).toBe("ab[-XcY][+PcQ]d");
  });

  test("Chinese heard for English", () => {
    expect(render(charDiff("我們用派安諾特來分人", "我們用 pyannote 來分人"))).toBe("我們用[-派安諾特][+ pyannote ]來分人");
  });

  test("both versions can be rebuilt from the parts", () => {
    const cases: [string, string][] = [
      ["", "新增"],
      ["刪掉", ""],
      ["相同", "相同"],
      ["the cat sat on the mat", "a cat sat on a hat"],
      ["😀表情a", "😀表情b"],
    ];
    for (const [a, b] of cases) {
      const parts = charDiff(a, b);
      expect(parts.filter((p) => p.kind !== "ins").map((p) => p.text).join("")).toBe(a);
      expect(parts.filter((p) => p.kind !== "del").map((p) => p.text).join("")).toBe(b);
    }
  });

  test("very long sentences are shown as replaced", () => {
    const a = "甲".repeat(800);
    const b = "乙".repeat(800);
    expect(charDiff(a, b)).toEqual([
      { kind: "del", text: a },
      { kind: "ins", text: b },
    ]);
  });
});
