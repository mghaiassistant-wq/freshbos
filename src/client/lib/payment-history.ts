/**
 * A payment's lines in an invoice's History (FreshBooks lists a refund as its own event, separate
 * from the payment): the payment at what was charged, and one line per refund with its date, amount and reason. A refunded payment's `amount` is
 * what's left after refunds; the server keeps what was charged in `original_amount` and the refunds in
 * `stripe_refunds` (src/server/payments/refunds.ts).
 */
import { todayISO } from "../../shared/business";

export type PaymentForHistory = {
  date?: string | null;
  amount?: string | number | null;
  currencyCode?: string | null;
  type?: string | null;
  rawJson?: Record<string, unknown> | null;
};

export type PaymentHistoryEntry = {
  kind: "payment" | "refund";
  /** YYYY-MM-DD */
  date: string;
  /** When it was recorded (ISO), for ordering History; only when it was recorded on `date`. */
  at?: string;
  amount: number;
  /** Payment: its method ("Credit Card"). Refund: its reason, when one was given. */
  detail: string | null;
};

const REASONS: Record<string, string> = {
  duplicate: "Duplicate",
  fraudulent: "Fraudulent",
  requested_by_customer: "Requested by customer",
};

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** "Requested by customer" for Stripe's `requested_by_customer`; other text as written. */
export function refundReasonLabel(reason: unknown): string | null {
  if (typeof reason !== "string" || !reason.trim()) return null;
  return REASONS[reason] ?? reason.trim();
}

/**
 * `{ at }` when `at` is a time on `date` in the business's time zone (a backdated payment keeps its
 * own date's place). `date` is the business's day, so a payment recorded at 10:30 pm in Toronto
 * (03:30 the next day in UTC) is still on it.
 */
function timeOn(at: unknown, date: string, timeZone: string): { at?: string } {
  if (typeof at !== "string" || !date) return {};
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return at.startsWith(date) ? { at } : {};
  return todayISO(timeZone, new Date(ms)) === date ? { at } : {};
}

export function paymentHistoryEntries(
  p: PaymentForHistory,
  timeZone = "UTC",
): PaymentHistoryEntry[] {
  const raw = p.rawJson ?? {};
  const refunded = num(raw.refunded_amount);
  const original = num(raw.original_amount);
  const charged = refunded > 0 && original > 0 ? original : num(p.amount);
  const date = String(p.date ?? "");
  const entries: PaymentHistoryEntry[] = [
    {
      kind: "payment",
      date,
      ...timeOn(raw.recorded_at, date, timeZone),
      amount: charged,
      detail: p.type ?? null,
    },
  ];
  const refunds = Array.isArray(raw.stripe_refunds) ? raw.stripe_refunds : [];
  for (const r of refunds) {
    if (typeof r !== "object" || r === null) continue;
    const refund = r as Record<string, unknown>;
    // Only refunds that went through: a pending or failed one hasn't returned any money.
    if (refund.status !== "succeeded") continue;
    const refundDate = String(refund.date ?? p.date ?? "");
    entries.push({
      kind: "refund",
      date: refundDate,
      ...timeOn(refund.at, refundDate, timeZone),
      amount: num(refund.amount),
      detail: refundReasonLabel(refund.reason),
    });
  }
  return entries;
}
