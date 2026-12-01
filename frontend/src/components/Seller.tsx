import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { useAuth } from "../lib/auth";

/**
 * Who sells the plans, from SELLER_* on the server: "賣家：王小明・a@b.tw・02-1234-5678".
 * Payment services ask that the sales pages show the email or phone the seller registered
 * with them, so it sits at the foot of the pricing, terms, sign-in and purchase pages.
 * Nothing when none is set.
 */
export function SellerLine({ className = "" }: { className?: string }) {
  const { t } = useI18n();
  const { seller } = useAuth();
  if (!seller) return null;
  const parts: ReactNode[] = [];
  if (seller.name) parts.push(<span key="name">{t("common.seller", { name: seller.name })}</span>);
  if (seller.email)
    parts.push(
      <a key="email" href={`mailto:${seller.email}`}>
        {seller.email}
      </a>,
    );
  if (seller.phone)
    parts.push(
      <a key="phone" href={`tel:${seller.phone.replace(/[^0-9+]/g, "")}`}>
        {seller.phone}
      </a>,
    );
  return (
    <p className={`seller-line ${className}`}>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && <span aria-hidden="true">・</span>}
          {p}
        </span>
      ))}
    </p>
  );
}
