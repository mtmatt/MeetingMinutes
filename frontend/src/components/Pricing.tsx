import type { ReactNode } from "react";
import type { CreditPackage, PaymentMethod, Rates as RateTable } from "../api/types";
import { useI18n } from "../i18n";
import { TYPICAL_HOUR, pointsPerMeetingHour, twd, twdApprox } from "../lib/format";

/**
 * The pieces of a price list shared by the purchase page and the public
 * pricing page: what each kind of work uses, how plans work, and one plan's
 * card (its name and period, about how many hours of meetings it covers with a
 * summary each, and its price in NT$). The allowance behind a plan is never
 * shown here: people buy hours of meetings and summaries, not units.
 * `children` is the card's action.
 */

/** Hours, to a tenth, rounded down (what a plan covers is never overstated). */
function hoursText(h: number, locale: string): string {
  return (Math.floor(h * 10) / 10).toLocaleString(locale === "zh-TW" ? "zh-TW" : "en", { maximumFractionDigits: 1 });
}

/** The tokens a typical hour's summary writes: said in tokens, since a Chinese character is often several. */
const SUMMARY_TOKENS = TYPICAL_HOUR.output;

/** "標準方案", or "30 天方案" when the plan has no name. */
export function usePlanName() {
  const { t } = useI18n();
  return (p: { name?: string | null; validDays: number }) => (p.name && p.name.trim()) || t("billing.planDefault", { days: p.validDays });
}

/**
 * What each kind of work uses, in the reader's words: recordings by their length, and a summary
 * as the minutes of recording it uses as much as.
 */
export function Rates({ rates }: { rates: RateTable }) {
  const { t, locale } = useI18n();
  const summary = (TYPICAL_HOUR.input / 1000) * rates.perKInput + (TYPICAL_HOUR.output / 1000) * rates.perKOutput;
  const tokens = SUMMARY_TOKENS.toLocaleString(locale === "zh-TW" ? "zh-TW" : "en");
  return (
    <dl className="billing-rates">
      <dt>{t("billing.rateTranscription")}</dt>
      <dd>{rates.perMinute > 0 ? t("billing.rateBySecond") : t("billing.rateFree")}</dd>
      <dt>{t("billing.rateSummary")}</dt>
      <dd>
        {summary <= 0
          ? t("billing.rateFree")
          : rates.perMinute > 0
            ? t("billing.rateSummaryMinutes", { tokens, minutes: Math.max(1, Math.round(summary / rates.perMinute)) })
            : t("billing.rateSummaryLength", { tokens })}
      </dd>
    </dl>
  );
}

/**
 * How plans work: a fixed period that does not renew, recordings counted by the second, the
 * plan ending first used first; and the lowest price of an hour's meeting.
 */
export function Pitch({ b, lowest }: { b: { rates: RateTable }; lowest: number | null }) {
  const { t } = useI18n();
  const parts = [t("billing.pitchNoSubscription")];
  if (b.rates.perMinute > 0) parts.push(t("billing.pitchBySecond"));
  parts.push(t("billing.pitchEarliestFirst"));
  return (
    <div className="billing-pitch">
      <p className="billing-pitch-points">{parts.join(t("billing.pitchSep"))}</p>
      {lowest != null && <p className="billing-pitch-price">{t("billing.pitchFrom", { price: twdApprox(lowest) })}</p>}
    </div>
  );
}

export const METHOD_LABEL: Record<PaymentMethod, "billing.methodCredit" | "billing.methodATM" | "billing.methodCVS"> = { Credit: "billing.methodCredit", ATM: "billing.methodATM", CVS: "billing.methodCVS" };


export function PackageCard({ p, packages, rates, children }: { p: CreditPackage; packages: CreditPackage[]; rates: RateTable; children?: ReactNode }) {
  const { t, locale } = useI18n();
  const planName = usePlanName();
  const unit = p.price / p.points;
  const cheapest = Math.min(...packages.map((x) => x.price / x.points));
  const hourPoints = pointsPerMeetingHour(rates);
  const asrHour = rates.perMinute * 60;
  const summariesPriced = rates.perKInput > 0 || rates.perKOutput > 0;
  const tokens = SUMMARY_TOKENS.toLocaleString(locale === "zh-TW" ? "zh-TW" : "en");
  return (
    <div className="billing-package">
      <div className="billing-package-name">{planName(p)}</div>
      <div className="billing-package-minutes">
        {hourPoints > 0 ? (
          <>
            <span className="billing-package-unit">{t("billing.hoursAbout")}</span>
            <span className="billing-package-number">{hoursText(p.points / hourPoints, locale)}</span>
            <span className="billing-package-unit">{t("billing.hoursUnit")}</span>
          </>
        ) : (
          <span className="billing-package-number">{t("billing.rateFree")}</span>
        )}
      </div>
      <div className="billing-package-hours">
        {hourPoints > 0 ? (
          <>
            <span>{summariesPriced ? t("billing.hoursWithSummary", { tokens }) : t("billing.hoursTranscribed")}</span>
            {summariesPriced && asrHour > 0 && <span>{t("billing.hoursTranscriptOnly", { hours: hoursText(p.points / asrHour, locale) })}</span>}
          </>
        ) : (
          "\u00a0"
        )}
      </div>
      <div className="billing-package-price">{twd(p.price)}</div>
      <div className="billing-package-each">
        {hourPoints > 0 && <span className="billing-package-hourly">{t("billing.perHour", { price: twdApprox((hourPoints * p.price) / p.points) })}</span>}
        {packages.length > 1 && unit === cheapest && <span className="pill ok">{t("billing.bestValue")}</span>}
      </div>
      <div className="billing-package-point faint">{t("billing.validFor", { days: p.validDays })}</div>
      {children}
    </div>
  );
}
