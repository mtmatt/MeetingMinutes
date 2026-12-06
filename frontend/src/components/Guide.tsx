import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, Mic, Upload, X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api } from "../api/client";
import type { GuideState, GuideStep } from "../api/types";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";
import { useBilling } from "../lib/billing";
import { guideAfter, guideProgress, type GuideFacts } from "../lib/guide";
import { PAGE_DATA_FRESH_MS } from "../lib/prefetch";
import { useToast } from "./Toast";

/** The pages the guide has something to say on. */
type Place = { page: "library" } | { page: "new" } | { page: "billing" } | { page: "meeting"; id: string } | null;

function placeOf(pathname: string): Place {
  if (pathname === "/") return { page: "library" };
  if (pathname === "/new") return { page: "new" };
  if (pathname === "/billing") return { page: "billing" };
  const m = /^\/m\/([^/]+)$/.exec(pathname);
  return m ? { page: "meeting", id: decodeURIComponent(m[1]!) } : null;
}

/**
 * The first-use guide, under the masthead: on the library, the steps to a
 * first set of minutes with the one to do next opened; on the pages where a
 * step is done, one line saying what to do here. What it points at on the
 * meeting page is outlined (elements marked data-guide="<step>", lit while
 * <html data-guide-step> names their step). Nothing is shown once the guide is
 * over, or to accounts that had recordings before it existed.
 */
export function Guide() {
  const { t } = useI18n();
  const { user, setUser } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const place = placeOf(useLocation().pathname);
  const state = user?.guide;
  const active = !!user && !!state && !state.done;
  const prepaid = user?.billing === "prepaid";
  const billing = useBilling(active && prepaid && !!place);
  // The library's own list (same key), so the two never disagree and it is fetched once.
  const list = useQuery({ queryKey: ["meetings", ""], queryFn: () => api.meetings(""), enabled: active && !!place, staleTime: PAGE_DATA_FRESH_MS });

  const known = active && !!list.data && (!prepaid || !!billing.data);
  const facts: GuideFacts = { prepaid, available: billing.data?.available ?? null, meetings: list.data?.meetings ?? [] };
  const progress = known ? guideProgress(state, facts) : null;
  const current = progress?.current ?? null;
  const here = place?.page === "meeting" ? (facts.meetings.find((m) => m.id === place.id) ?? null) : null;
  // On a meeting with a transcript, the step's target is outlined.
  const lit = known && here?.status === "ready" && (current === "transcript" || current === "summary" || current === "export") ? current : null;
  useEffect(() => {
    if (!lit) return;
    document.documentElement.dataset.guideStep = lit;
    return () => {
      delete document.documentElement.dataset.guideStep;
    };
  }, [lit]);

  if (!user || !state || !progress || !place) return null;

  const save = (next: GuideState) => {
    setUser({ ...user, guide: next });
    // Not saved (offline, signed out): the step comes back on the next visit.
    api.updateMe({ guide: next }).then(
      ({ user: u }) => setUser(u),
      () => undefined,
    );
  };
  const help = { label: t("guide.openHelp"), onClick: () => navigate("/help") };
  const close = () => {
    save({ ...state, done: true });
    toast.show(t("guide.closed"), help);
  };
  const pass = (step: GuideStep) => {
    const next = guideAfter(state, facts, step);
    save(next);
    if (next.done) toast.show(t("guide.finished"), help);
  };

  const stepNumber = progress.steps.findIndex((s) => s.id === current) + 1;
  const total = progress.steps.length;
  const about = progress.meeting;
  const openMeeting = about && (
    <Link to={`/m/${about.id}`} className="btn btn-primary btn-sm">
      {t("guide.open")}
    </Link>
  );

  // -------------------------------------------------------------- the library: every step
  if (place.page === "library") {
    if (!current) return null;
    let body: ReactNode = null;
    let actions: ReactNode = null;
    if (current === "plan") {
      body = t("guide.step.plan.body");
      actions = (
        <Link to="/billing" className="btn btn-primary btn-sm">
          {t("guide.step.plan.action")}
        </Link>
      );
    } else if (current === "add") {
      body = t("guide.step.add.body");
      actions = (
        <>
          <Link to="/new" className="btn btn-primary btn-sm">
            <Upload /> {t("nav.addUpload")}
          </Link>
          <Link to="/new?mode=record" className="btn btn-sm">
            <Mic /> {t("nav.addRecord")}
          </Link>
        </>
      );
    } else if (current === "transcript") {
      body = !about
        ? t("guide.step.transcript.none")
        : about.status === "ready"
          ? t("guide.step.transcript.ready", { title: about.title })
          : about.status === "queued" || about.status === "processing"
            ? t("guide.step.transcript.waiting", { title: about.title })
            : t("guide.step.transcript.none");
      actions = about?.status === "ready" && openMeeting;
    } else {
      body = t(`guide.step.${current}.body`, { summary: t("meeting.summary"), export: t("meeting.export") });
      actions = about?.status === "ready" && openMeeting;
    }
    return (
      <div className="guide-wrap">
        <section className="guide guide-card" aria-labelledby="guide-title">
          <header className="guide-head">
            <div>
              <h2 id="guide-title">{t("guide.title")}</h2>
              <p>{t("guide.lede")}</p>
            </div>
            <button type="button" className="btn btn-sm btn-ghost guide-close" onClick={close}>
              <X /> {t("guide.close")}
            </button>
          </header>
          <ol className="guide-steps">
            {progress.steps.map((s, i) => (
              <li key={s.id} className={s.done ? "is-done" : s.id === current ? "is-current" : undefined} aria-current={s.id === current ? "step" : undefined}>
                <span className="guide-mark" aria-hidden="true">
                  {s.done ? <Check /> : i + 1}
                </span>
                <div className="guide-step">
                  <h3>
                    {t(`guide.step.${s.id}.title`)}
                    {s.done && <span className="visually-hidden"> ({t("guide.doneMark")})</span>}
                  </h3>
                  {s.id === current && (
                    <>
                      <p>{body}</p>
                      {actions && <div className="guide-actions">{actions}</div>}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ol>
          <Link to="/help" className="guide-more">
            {t("guide.fullHelp")} <ArrowRight className="inline-icon" />
          </Link>
        </section>
      </div>
    );
  }

  // -------------------------------------------------------------- elsewhere: this page's part
  let text: string | null = null;
  let action: ReactNode = null;
  // The part of the help page that says more: the step's own, unless told otherwise.
  let anchor: string | null = current;
  if (place.page === "new" && current === "add") {
    text = t("guide.on.newAdd", { record: t("upload.modeRecord"), submit: t("upload.submit") });
  } else if (place.page === "new" && current === "plan") {
    text = t("guide.on.newPlan");
    action = (
      <Link to="/billing" className="btn btn-primary btn-sm">
        {t("guide.step.plan.action")}
      </Link>
    );
  } else if (place.page === "billing" && current === "plan") {
    text = t("guide.on.billingPlan");
  } else if (place.page === "meeting" && here && here.status !== "ready") {
    if (current === "transcript" && (here.status === "queued" || here.status === "processing")) {
      text = t("guide.on.meetingWaiting");
      anchor = "status";
    }
  } else if (place.page === "meeting" && here) {
    if (current === "transcript") {
      text = t("guide.on.meetingTranscript", { speakers: t("meeting.speakingTime") });
      action = (
        <button type="button" className="btn btn-primary btn-sm" onClick={() => pass("transcript")}>
          {t("guide.next")}
        </button>
      );
    } else if (current === "summary") {
      text = t("guide.on.meetingSummary", { summary: t("meeting.summary"), generate: t("summary.generate") });
      action = (
        <button type="button" className="btn btn-sm" onClick={() => pass("summary")}>
          {t("guide.skip")}
        </button>
      );
    } else if (current === "export") {
      text = t("guide.on.meetingExport", { export: t("meeting.export") });
      action = (
        <button type="button" className="btn btn-primary btn-sm" onClick={() => pass("export")}>
          {t("guide.finish")}
        </button>
      );
    }
  }
  if (!text || !current) return null;
  return (
    <div className="guide-wrap">
      <aside className="guide guide-strip" aria-label={t("guide.title")}>
        <div className="guide-strip-text">
          <p className="guide-count">
            {t("guide.stepOf", { n: stepNumber, total })}
            <span aria-hidden="true"> · </span>
            <strong>{t(`guide.step.${current}.title`)}</strong>
          </p>
          <p>{text}</p>
        </div>
        <div className="guide-actions">
          {action}
          <Link to={`/help#${anchor}`} className="guide-learn">
            {t("guide.learnMore")}
          </Link>
        </div>
        <button type="button" className="icon-btn guide-x" onClick={close} aria-label={t("guide.close")} title={t("guide.close")}>
          <X />
        </button>
      </aside>
    </div>
  );
}
