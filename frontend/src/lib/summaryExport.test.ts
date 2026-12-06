import { describe, expect, test } from "bun:test";
import type { MeetingDetail, Summary } from "../api/types";
import { summaryMarkdown, type SummaryExport } from "./summaryExport";

// summaryMarkdown links back to the meeting; outside a browser there is no page address.
(globalThis as { window?: unknown }).window ??= { location: { origin: "https://minutes.example" } };

const seg = (id: number, start: number, speaker: string | null, text: string) => ({ id, start, end: start + 3, speaker, text });
const meeting = {
  id: "m1",
  title: "週會",
  occurredAt: Date.UTC(2026, 11, 1, 2),
  createdAt: Date.UTC(2026, 11, 1, 2),
  durationSec: 60,
  speakers: [
    { key: "SPEAKER_00", name: "王小明", color: 0 },
    { key: "SPEAKER_01", name: "陳美玲", color: 1 },
  ],
  segments: [seg(1, 0, "SPEAKER_00", "大家好。"), seg(2, 4, "SPEAKER_00", "先看進度。"), seg(3, 9, "SPEAKER_01", "測試完成了。"), seg(4, 14, null, "（掌聲）")],
  slides: [],
} as unknown as MeetingDetail;
const summary = { id: "s1", content: "## 決議\n王小明負責部署 [00:00:09]", createdAt: 0, finishedAt: 0 } as unknown as Summary;
const x = (more: Partial<SummaryExport>): SummaryExport => ({
  meeting,
  summary,
  version: 1,
  templateLabel: "會議紀錄",
  withTranscript: true,
  speakerNames: true,
  locale: "zh-TW",
  transcriptHeading: "逐字稿",
  ...more,
});

describe("a summary exported as Markdown", () => {
  test("says who spoke unless asked not to", () => {
    const named = summaryMarkdown(x({}));
    expect(named).toContain('speakers: ["王小明", "陳美玲"]');
    expect(named).toContain("**[00:00:00] 王小明：**大家好。先看進度。");
    expect(named).toContain("**[00:00:09] 陳美玲：**測試完成了。");
    // A line nobody is credited with has always had only its time.
    expect(named).toContain("**[00:00:14]：**（掌聲）");
  });

  test("without names: the details and the transcript leave them out, the summary's text stays", () => {
    const bare = summaryMarkdown(x({ speakerNames: false }));
    expect(bare).not.toContain("speakers:");
    expect(bare).not.toContain("陳美玲");
    // A change of speaker still starts a new paragraph.
    expect(bare).toContain("**[00:00:00]** 大家好。先看進度。\n\n**[00:00:09]** 測試完成了。\n\n**[00:00:14]** （掌聲）");
    // What the model wrote is not rewritten.
    expect(bare).toContain("王小明負責部署");
    // The rest of the details are still there.
    expect(bare).toContain('title: "週會"');
    expect(bare).toContain("summary_version: 1");
  });

  test("the summary alone lists the speakers only when asked to name them", () => {
    expect(summaryMarkdown(x({ withTranscript: false }))).toContain("speakers:");
    const bare = summaryMarkdown(x({ withTranscript: false, speakerNames: false }));
    expect(bare).not.toContain("speakers:");
    expect(bare).not.toContain("逐字稿");
  });
});
