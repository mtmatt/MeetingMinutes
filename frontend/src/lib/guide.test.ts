import { describe, expect, test } from "bun:test";
import type { GuideState } from "../api/types";
import { guideAfter, guideProgress, type GuideFacts } from "./guide";

const fresh: GuideState = { done: false, seen: [] };
const meeting = (id: string, status: "ready" | "processing", summary?: "done" | "running") => ({
  id,
  title: id,
  status,
  latestSummary: summary ? { id: `s-${id}`, status: summary, createdAt: 0 } : null,
});
const free: GuideFacts = { prepaid: false, available: null, meetings: [] };

describe("the first-use guide's steps", () => {
  test("an account that does not pay starts at adding a recording; one that pays, at a plan", () => {
    const a = guideProgress(fresh, free);
    expect(a.steps.map((s) => s.id)).toEqual(["add", "transcript", "summary", "export"]);
    expect(a.current).toBe("add");
    const b = guideProgress(fresh, { prepaid: true, available: 0, meetings: [] });
    expect(b.steps.map((s) => s.id)).toEqual(["plan", "add", "transcript", "summary", "export"]);
    expect(b.current).toBe("plan");
    // With a plan (or a recording made before it ran out) there is nothing to buy.
    expect(guideProgress(fresh, { prepaid: true, available: 60_000, meetings: [] }).current).toBe("add");
    expect(guideProgress(fresh, { prepaid: true, available: 0, meetings: [meeting("m", "processing")] }).current).toBe("transcript");
    // Not known yet counts as nothing, so the step shows rather than flashing past.
    expect(guideProgress(fresh, { prepaid: true, available: null, meetings: [] }).current).toBe("plan");
  });

  test("what the account holds moves it on; reading and exporting need the person's word", () => {
    const facts = { ...free, meetings: [meeting("new", "processing"), meeting("old", "ready", "done")] };
    const p = guideProgress(fresh, facts);
    expect(p.current).toBe("transcript");
    // The step is about a recording that has a transcript, not merely the newest.
    expect(p.meeting?.id).toBe("old");
    // A summary already written (asked for with the upload) is not asked for again.
    const read = guideAfter(fresh, facts, "transcript");
    expect(read).toEqual({ done: false, seen: ["transcript"] });
    expect(guideProgress(read, facts).current).toBe("export");
    expect(guideAfter(read, facts, "export")).toEqual({ done: true, seen: ["transcript", "export"] });
  });

  test("a summary being written is not one yet, and a step can be skipped", () => {
    const facts = { ...free, meetings: [meeting("m", "ready", "running")] };
    const read: GuideState = { done: false, seen: ["transcript"] };
    expect(guideProgress(read, facts).current).toBe("summary");
    const skipped = guideAfter(read, facts, "summary");
    expect(skipped).toEqual({ done: false, seen: ["transcript", "summary"] });
    expect(guideProgress(skipped, facts).current).toBe("export");
  });

  test("with no recording there is none to point at", () => {
    expect(guideProgress(fresh, free).meeting).toBeNull();
    expect(guideProgress(fresh, { ...free, meetings: [meeting("only", "processing")] }).meeting?.id).toBe("only");
  });
});
