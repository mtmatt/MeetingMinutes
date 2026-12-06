import type { GuideState, GuideStep, MeetingSummary } from "../api/types";

/**
 * The first-use guide: a new account is walked through its first recording,
 * from adding it to exporting the minutes. Whether a step is behind someone is
 * told from what their account holds wherever that is possible (a plan, a
 * recording, a summary), so the guide never asks for something already done;
 * the steps that leave no trace (reading the transcript, exporting) are gone
 * past with a button. The state is kept with the account (users.guide).
 */
export const GUIDE_STEPS: readonly GuideStep[] = ["plan", "add", "transcript", "summary", "export"];

export interface GuideFacts {
  /** The account pays with a plan. */
  prepaid: boolean;
  /** What its plans have left (thousandths); null when it does not pay, or is not known yet. */
  available: number | null;
  /** The account's recordings, newest first. */
  meetings: Pick<MeetingSummary, "id" | "title" | "status" | "latestSummary">[];
}

export interface GuideProgress {
  /** The steps this account has, in order (buying a plan only for those who pay). */
  steps: { id: GuideStep; done: boolean }[];
  /** The first step not yet done; null when all are. */
  current: GuideStep | null;
  /** The recording the current step is about: one with a transcript when there is one, else the newest. */
  meeting: GuideFacts["meetings"][number] | null;
}

export function guideProgress(state: GuideState, facts: GuideFacts): GuideProgress {
  const seen = (id: GuideStep) => state.seen.includes(id);
  const has = facts.meetings.length > 0;
  const done: Record<GuideStep, boolean> = {
    plan: seen("plan") || has || (facts.available ?? 0) > 0,
    add: seen("add") || has,
    transcript: seen("transcript"),
    summary: seen("summary") || facts.meetings.some((m) => m.latestSummary?.status === "done"),
    export: seen("export"),
  };
  const steps = GUIDE_STEPS.filter((id) => id !== "plan" || facts.prepaid).map((id) => ({ id, done: done[id] }));
  const current = steps.find((s) => !s.done)?.id ?? null;
  const meeting = facts.meetings.find((m) => m.status === "ready") ?? facts.meetings[0] ?? null;
  return { steps, current, meeting };
}

/** The state after going past `step` (with a button, or by skipping it): over once it was the last one left. */
export function guideAfter(state: GuideState, facts: GuideFacts, step: GuideStep): GuideState {
  const seen = GUIDE_STEPS.filter((id) => id === step || state.seen.includes(id));
  return { seen, done: guideProgress({ done: false, seen }, facts).current == null };
}
