/**
 * Paying with the client's saved card or bank account (#553): in the client portal, and on an
 * invoice's page when its client is signed in. FreshBooks: "Once the payment details are saved, you
 * can re-use it anytime you pay another invoice." The server charges it off-session
 * (src/server/ops/client-portal-saved-pay.ts); a bank that wants the cardholder to confirm sends the
 * client to Stripe Checkout instead.
 */
import { useEffect, useState } from "react";
import type { Translate } from "../../../shared/document-i18n";
import { clientPayError, publicGet, publicPost } from "./portal-data";

export type SavedMethod = { kind: "card" | "bank"; brand: string; last4: string };

/** "Visa ending 4242", "Bank account ending 6789", in the document's language. */
export function savedMethodName(t: Translate, m: SavedMethod): string {
  // Its own string: "ending" agrees with "bank account", not with "card" (#661).
  if (m.kind === "bank")
    return m.last4 ? t("bankAccountEnding", { last4: m.last4 }) : t("bankAccount");
  const brandName =
    m.brand && m.brand !== "card" ? m.brand.charAt(0).toUpperCase() + m.brand.slice(1) : "";
  return m.last4 ? t("cardEnding", { brand: brandName || "Card", last4: m.last4 }) : brandName;
}

/**
 * The saved method the signed-in account holder can pay with, for this invoice when `token` is given;
 * null when not signed in, for another client's invoice, or with none saved. `version` re-reads it.
 */
export function useSavedMethod(enabled: boolean, token?: string, version = 0): SavedMethod | null {
  const [method, setMethod] = useState<SavedMethod | null>(null);
  useEffect(() => {
    if (!enabled) {
      setMethod(null);
      return;
    }
    let live = true;
    publicGet<{ data: SavedMethod | null }>(
      `/api/portal/pay-saved${token ? `?token=${encodeURIComponent(token)}` : ""}`,
    )
      .then((res) => live && setMethod(res.data ?? null))
      // Not signed in (401) or anything else: just no button.
      .catch(() => live && setMethod(null));
    return () => {
      live = false;
    };
  }, [enabled, token, version]);
  return method;
}

export type SavedPayOutcome =
  | { kind: "paid" | "processing"; message: string }
  /** The bank wants the cardholder to confirm: pay in Checkout instead. */
  | { kind: "confirm" }
  | { kind: "error"; message: string };

function requestId(): string {
  const c = globalThis.crypto;
  return c && "randomUUID" in c
    ? c.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Charges the saved method for one invoice (`token`, `amount` blank pays the balance), or for several
 * together in one charge (`invoices`, #604).
 */
export async function payWithSavedMethod(
  t: Translate,
  method: SavedMethod,
  input: (
    | { token: string; amount?: string; invoices?: undefined }
    | { invoices: Array<{ token: string; amount?: string }>; token?: undefined; amount?: undefined }
  ) & { formatAmount: (amount: string) => string },
): Promise<SavedPayOutcome> {
  const name = savedMethodName(t, method);
  try {
    const res = await publicPost<{
      data?: { status?: string; amount?: string };
    }>(
      "/api/portal/pay-saved",
      input.invoices
        ? { invoices: input.invoices, requestId: requestId() }
        : {
            token: input.token,
            requestId: requestId(),
            ...(input.amount ? { amount: input.amount } : {}),
          },
    );
    if (!res.ok) return { kind: "error", message: clientPayError(t, res) };
    const data = res.data.data ?? {};
    const amount = input.formatAmount(String(data.amount ?? ""));
    if (data.status === "succeeded")
      return { kind: "paid", message: t("savedPaySucceeded", { amount, method: name }) };
    if (data.status === "processing")
      return { kind: "processing", message: t("savedPayProcessing", { amount, method: name }) };
    if (data.status === "requires_authentication") return { kind: "confirm" };
    return { kind: "error", message: t("savedPayDeclined", { method: name }) };
  } catch {
    return { kind: "error", message: t("payError") };
  }
}
