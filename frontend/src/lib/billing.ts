import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { amountText } from "./format";

/** The signed-in person's plans, what is on sale, purchases and usage. Read again on coming back to the tab. */
export function useBilling(enabled = true) {
  return useQuery({ queryKey: ["billing"], queryFn: api.billing, enabled, staleTime: 30_000, refetchOnWindowFocus: true });
}

/**
 * Amounts of a plan (thousandths) in words people use: the recording they transcribe at the
 * site's rate ("6 小時 52 分"). `signed` puts + or − in front.
 */
export function useAmount() {
  const { locale } = useI18n();
  const perMinute = useBilling().data?.rates.perMinute ?? 0;
  return useCallback((milli: number, signed = false) => amountText(milli, perMinute, locale, signed), [perMinute, locale]);
}

/** What shows what is on sale: the price list, the purchase page, the terms, and the site state. */
const SALES_KEYS = [["pricing"], ["billing"], ["terms"], ["auth"]];
const SALES_CHANNEL = "mm-sales";

function refreshSales(qc: QueryClient) {
  for (const queryKey of SALES_KEYS) void qc.invalidateQueries({ queryKey });
}

/**
 * The plans, rates or terms were saved (Admin → Sales): this tab and every other open tab of the
 * site read what is on sale again, so a price list or purchase page open beside the admin page
 * follows at once.
 */
export function salesChanged(qc: QueryClient) {
  refreshSales(qc);
  try {
    const ch = new BroadcastChannel(SALES_CHANNEL);
    ch.postMessage("changed");
    ch.close();
  } catch {
    // No BroadcastChannel: other tabs still read again when they are next focused.
  }
}

/** Listen for salesChanged from other tabs (once, at start). */
export function listenForSalesChanges(qc: QueryClient) {
  if (typeof BroadcastChannel === "undefined") return;
  const ch = new BroadcastChannel(SALES_CHANNEL);
  ch.onmessage = () => refreshSales(qc);
}

/**
 * Go to ECPay's payment page: a form post, as ECPay requires (the server signed
 * the fields). The page leaves the site; ECPay sends the person back to /billing.
 */
export function submitCheckout(checkout: { action: string; fields: Record<string, string> }) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = checkout.action;
  form.acceptCharset = "UTF-8";
  for (const [name, value] of Object.entries(checkout.fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}

/** ECPay's PaymentType ("Credit_CreditCard", "ATM_TAISHIN", "CVS_CVS") as a kind of payment. */
export function paymentKind(paymentType: string | null | undefined): "card" | "atm" | "cvs" | "other" | null {
  if (!paymentType) return null;
  if (paymentType.startsWith("Credit")) return "card";
  if (paymentType.startsWith("ATM") || paymentType.startsWith("WebATM")) return "atm";
  if (paymentType.startsWith("CVS") || paymentType.startsWith("BARCODE")) return "cvs";
  return "other";
}
