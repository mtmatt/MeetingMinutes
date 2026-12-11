import { Hono } from "hono";
import { z } from "zod";
import { config } from "../config";
import { requireUser } from "../auth/middleware";
import { RateLimiter } from "../auth/ratelimit";
import { db } from "../db";
import { httpError } from "../lib/util";
import { activeGrants, availableCredits, heldCredits, ledger, occupiedPaidSlotsExcluding, paidUsersCapacity, publicGrant, publicLedgerEntry, userHasActivePlan } from "../services/credits";
import { billingSettings } from "../services/billingSettings";
import {
  applyPaymentInfo,
  applyResult,
  checkoutForm,
  createOrder,
  getOrder,
  publicOrder,
  queryOrder,
  siteBase,
  verifyFields,
  type OrderRow,
} from "../services/ecpay";
import { mailLocale } from "../services/mail";
import { termsLink, termsUpdatedAt } from "../services/terms";
import type { AppEnv } from "../types";
import { SMALL_JSON_LIMIT_BYTES, body, readText } from "./validate";

/** Orders started per person: a page cannot be used to fill the table. */
const orderLimiter = new RateLimiter(20, 60 * 60 * 1000);
/** Asking ECPay about an order, per person. */
const queryLimiter = new RateLimiter(30, 60 * 60 * 1000);

/**
 * Plans are on sale. With the real shop, only once PUBLIC_URL is an https
 * address: the addresses ECPay posts results to are then never taken from a
 * request (its Host header, or plain http behind a proxy). The admin page says so.
 */
export function billingOpen(): boolean {
  return billingSettings().enabled && (config.ecpay.mode !== "production" || config.publicUrl.startsWith("https://"));
}

export const billingRoutes = new Hono<AppEnv>();
billingRoutes.use(requireUser);

/** The person's plans and what they have left, what is for sale, and their purchases and usage. */
billingRoutes.get("/", (c) => {
  const user = c.get("user");
  const s = billingSettings();
  const cap = paidUsersCapacity();
  const orders = db
    .query<OrderRow, { u: string }>("SELECT * FROM payment_orders WHERE user_id = $u ORDER BY created_at DESC LIMIT 30")
    .all({ u: user.id });
  return c.json({
    billing: user.billing,
    // Allowance left in all plans, in thousandths.
    balance: user.credits,
    // Each plan with something left, the one ending first first.
    plans: activeGrants(user.id).map(publicGrant),
    held: heldCredits(user.id),
    available: user.billing === "prepaid" ? availableCredits(user.id) : null,
    // Allowance used per minute of recording and per thousand summary tokens read and written.
    rates: s.rates,
    onSale: billingOpen(),
    paidUsersFull: cap.full,
    spotsLeft: cap.spotsLeft,
    // ECPay's test system: nothing is really charged.
    testMode: config.ecpay.mode === "stage",
    packages: s.packages,
    methods: s.methods,
    // Where the terms of sale are read ("/terms" on this site, or an outside address); buying needs them agreed to.
    termsUrl: termsLink(),
    orders: orders.map(publicOrder),
    ledger: ledger(user.id, 100).map(publicLedgerEntry),
  });
});

/** Start buying a package: the order, and the signed form the browser posts to ECPay. */
billingRoutes.post("/orders", async (c) => {
  const user = c.get("user");
  if (!billingOpen()) httpError(409, "Plans are not on sale on this site.", "billing_closed");
  if (user.billing !== "prepaid") httpError(409, "This account is not charged for transcription.", "not_prepaid");
  const input = await body(
    c,
    z.object({ packageId: z.string().max(40), locale: z.enum(["en", "zh-TW"]).nullable().default(null), acceptTerms: z.boolean().default(false) }),
    SMALL_JSON_LIMIT_BYTES,
  );
  // With terms of sale, the buyer agrees to them (and to the plan starting at once) before paying.
  const terms = termsLink();
  if (terms && !input.acceptTerms) httpError(422, "Agree to the terms of sale first.", "terms_required");
  const pkg = billingSettings().packages.find((p) => p.id === input.packageId);
  if (!pkg) httpError(404, "That plan is no longer offered.", "not_found");
  const retry = orderLimiter.check(user.id);
  if (retry) httpError(429, `Too many orders. Try again in ${Math.ceil(retry / 60)} min.`, "rate_limited");
  const max = billingSettings().maxPaidUsers;
  const order = db.transaction(() => {
    if (max != null && !userHasActivePlan(user.id) && occupiedPaidSlotsExcluding(user.id) >= max) {
      httpError(409, "Paid user capacity has been reached. New purchases are temporarily paused.", "paid_users_full");
    }
    orderLimiter.hit(user.id);
    return createOrder(user.id, pkg, mailLocale(input.locale ?? user.locale), terms ? { version: termsUpdatedAt() } : null);
  })();
  return c.json({ order: publicOrder(order), checkout: checkoutForm(order, siteBase(c.req.url)) }, 201);
});

function ownOrder(c: any): OrderRow {
  const order = getOrder(c.req.param("id"));
  if (!order || order.user_id !== c.get("user").id) httpError(404, "Order not found.", "not_found");
  return order;
}

billingRoutes.get("/orders/:id", (c) => c.json({ order: publicOrder(ownOrder(c)) }));

/** Ask ECPay how an unpaid order stands (if its notification never reached the site). */
billingRoutes.post("/orders/:id/refresh", async (c) => {
  const order = ownOrder(c);
  if (order.status !== "paid") {
    const retry = queryLimiter.check(c.get("user").id);
    if (retry) httpError(429, `Too many checks. Try again in ${Math.ceil(retry / 60)} min.`, "rate_limited");
    queryLimiter.hit(c.get("user").id);
    try {
      await queryOrder(order, siteBase(c.req.url));
    } catch (e) {
      console.warn(`[ecpay] could not query order ${order.id}:`, e);
      httpError(503, "ECPay could not be reached. Try again later.", "payment_unreachable");
    }
  }
  return c.json({ order: publicOrder(getOrder(order.id)!) });
});

// ------------------------------------------------------------- from ECPay

/**
 * What ECPay sends: form posts from its servers (notifications) and from
 * people's browsers coming back after paying. No session or client header can
 * come with them; their signature (CheckMacValue) is what is trusted. Mounted
 * outside /api's CSRF check.
 */
export const ecpayRoutes = new Hono<AppEnv>();

const MAX_FORM_BYTES = 16 * 1024;

async function signedForm(c: any): Promise<Record<string, string> | null> {
  // Counted as it arrives: a chunked body declares no length.
  const text = await readText(c, MAX_FORM_BYTES).catch(() => null);
  if (text == null) return null;
  const fields = Object.fromEntries(new URLSearchParams(text));
  return verifyFields(fields) ? fields : null;
}

/** ECPay wants exactly "1|OK" back, or it retries. */
const ok = (c: any) => c.text("1|OK", 200, { "Cache-Control": "no-store" });
const refused = (c: any, why: string) => c.text(`0|${why}`, 400, { "Cache-Control": "no-store" });

/** ReturnURL: the payment result, machine to machine. */
ecpayRoutes.post("/notify", async (c) => {
  const fields = await signedForm(c);
  if (!fields) {
    console.warn(`[ecpay] notification with a bad signature from ${c.get("clientIp")}`);
    return refused(c, "CheckMacValue Error");
  }
  applyResult(fields, "notify", siteBase(c.req.url));
  return ok(c);
});

/** PaymentInfoURL: the ATM account or store code a person is to pay to. */
ecpayRoutes.post("/info", async (c) => {
  const fields = await signedForm(c);
  if (!fields) {
    console.warn(`[ecpay] payment info with a bad signature from ${c.get("clientIp")}`);
    return refused(c, "CheckMacValue Error");
  }
  applyPaymentInfo(fields);
  return ok(c);
});

/** OrderResultURL: the person's browser, back from ECPay's page. Sent on to the order. */
ecpayRoutes.post("/result", async (c) => {
  const fields = await signedForm(c);
  const id = fields?.MerchantTradeNo;
  if (fields) applyResult(fields, "result", siteBase(c.req.url));
  else console.warn(`[ecpay] a browser came back from ECPay with a result whose signature did not check out (${c.get("clientIp")})`);
  return c.redirect(id && /^\w{4,20}$/.test(id) ? `/billing?order=${encodeURIComponent(id)}` : "/billing", 303);
});
