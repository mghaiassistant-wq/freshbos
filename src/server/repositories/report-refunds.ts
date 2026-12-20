/**
 * Refunds of online payments, as a cash-basis report sees them (#700).
 *
 * A refund lowers the payment itself (src/server/payments/refunds.ts): its amount drops by what was
 * refunded, and a refund past the invoice part lowers the Card Rounding and then the Tips income
 * booked with the charge. That keeps balances right, but a report reading the amounts as they are
 * now would rewrite the day the money came in. FreshBooks' Payments Collected is cash basis: the
 * payment stays on its own date at what was received, and the refund is money going out on the
 * day it was made.
 *
 * This works the charge back out from the refunds kept on the payment (`stripe_refunds`, only
 * succeeded ones count), the same way refunds.ts laid it out: the charge is the payment, then the
 * rounding, then the tip, and each refund, in the order they were made, comes off it in that order.
 * The result is each payment's and income's amount as received, and one line per refund and part,
 * dated on the refund's day. A payment whose amounts don't add up that way (edited by hand since)
 * is left as it is.
 */
import { and, inArray, isNotNull, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { onlinePaymentOrders, otherIncomes, payments } from "../../db/schema";
import { fromThousandths, toThousandths } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { CARD_ROUNDING_CATEGORY, TIPS_CATEGORY } from "../payments/unapplied-payment";

/** One refund's part of a payment or of the income booked with its charge: money going out. */
export type ReportRefundLine = {
  /** The payment or other income it came off. */
  table: "payments" | "otherIncomes";
  sourceId: string;
  /** The refund's day (YYYY-MM-DD, the business's timezone). */
  date: string;
  /** What this refund took off it: positive. */
  amount: number;
  refundId: string;
};

export type ReportRefunds = {
  /** What each refunded payment or income was when the money came in, by `table:sourceId`. */
  received: Map<string, number>;
  lines: ReportRefundLine[];
};

const EXTRAS = [
  { category: CARD_ROUNDING_CATEGORY, key: "card_rounding" },
  { category: TIPS_CATEGORY, key: "tip" },
] as const;

type Refund = { id: string; amount: string; status: string; date: string; at?: string | null };

function succeededRefunds(raw: unknown): Refund[] {
  const list = isRecord(raw) ? raw.stripe_refunds : null;
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (r): r is Refund =>
        isRecord(r) &&
        typeof r.id === "string" &&
        r.status === "succeeded" &&
        typeof r.date === "string" &&
        r.date.length >= 10,
    )
    .sort(
      (a, b) =>
        (a.at ?? a.date).localeCompare(b.at ?? b.date) ||
        a.date.localeCompare(b.date) ||
        a.id.localeCompare(b.id),
    );
}

const num = (minor: number) => Number(fromThousandths(minor));

/** Every refunded online payment's amount as received, and its refunds as dated lines. */
export function loadReportRefunds(db: DatabaseClient): ReportRefunds {
  const out: ReportRefunds = { received: new Map(), lines: [] };
  const refunded = db
    .select({ sourceId: payments.sourceId, amount: payments.amount, rawJson: payments.rawJson })
    .from(payments)
    .where(isNotNull(sql`json_extract(${payments.rawJson}, '$.stripe_refunds')`))
    .all()
    .map((p) => ({ ...p, refunds: succeededRefunds(p.rawJson) }))
    .filter((p) => p.refunds.length > 0);
  if (refunded.length === 0) return out;

  const orders = new Map<string, typeof onlinePaymentOrders.$inferSelect>();
  const ids = refunded.map((p) => p.sourceId);
  for (let i = 0; i < ids.length; i += 90)
    for (const o of db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          inArray(onlinePaymentOrders.paymentSourceId, ids.slice(i, i + 90)),
          inArray(onlinePaymentOrders.gateway, ["Stripe", "PayPal"]),
        ),
      )
      .all())
      if (o.paymentSourceId) orders.set(o.paymentSourceId, o);

  const extraIncomes = db
    .select()
    .from(otherIncomes)
    .where(
      inArray(
        otherIncomes.categoryName,
        EXTRAS.map((e) => e.category),
      ),
    )
    .all()
    .filter((o) => (o.visibilityState ?? 0) !== 1);
  // The income of one kind booked with a charge: as refunds.ts finds it (by the charge it names, or
  // the note of one booked before that was kept).
  const extraFor = (tx: string, invoiceSourceId: string | null, kind: (typeof EXTRAS)[number]) =>
    extraIncomes.find((r) => {
      if (r.categoryName !== kind.category) return false;
      const meta = isRecord(r.rawJson) ? r.rawJson[kind.key] : null;
      // A charge that paid several invoices (#698): the income is the invoice's own.
      if (isRecord(meta))
        return (
          meta.transaction_id === tx &&
          (!invoiceSourceId ||
            !meta.invoice_source_id ||
            meta.invoice_source_id === invoiceSourceId)
        );
      return (r.note ?? "").endsWith(` ${tx})`);
    }) ?? null;

  for (const p of refunded) {
    const order = orders.get(p.sourceId);
    if (!order?.chargeId) continue;
    const chargedMinor = toThousandths(order.amount);
    const extras = EXTRAS.flatMap((kind) => {
      const income = extraFor(order.chargeId!, order.invoiceSourceId, kind);
      if (!income) return [];
      const meta =
        isRecord(income.rawJson) && isRecord(income.rawJson[kind.key])
          ? (income.rawJson[kind.key] as Record<string, unknown>)
          : {};
      const bookedMinor = toThousandths(
        (meta.original_amount as string | undefined) ?? income.amount,
      );
      return [{ income, bookedMinor, refundedMinor: 0 }];
    });
    // The charge laid out: the payment, then the rounding, then the tip.
    const paymentMinor = chargedMinor - extras.reduce((s, e) => s + e.bookedMinor, 0);
    if (paymentMinor < 0) continue;
    const parts = [
      {
        table: "payments" as const,
        sourceId: p.sourceId,
        bookedMinor: paymentMinor,
        now: p.amount,
      },
      ...extras.map((e) => ({
        table: "otherIncomes" as const,
        sourceId: e.income.sourceId,
        bookedMinor: e.bookedMinor,
        now: e.income.amount,
      })),
    ];
    const lines: ReportRefundLine[] = [];
    const refundedOf = parts.map(() => 0);
    let before = 0;
    for (const r of p.refunds) {
      const after = before + toThousandths(r.amount);
      let from = 0;
      parts.forEach((part, i) => {
        const take = (c: number) => Math.min(part.bookedMinor, Math.max(0, c - from));
        const minor = take(after) - take(before);
        from += part.bookedMinor;
        if (minor <= 0) return;
        refundedOf[i] += minor;
        lines.push({
          table: part.table,
          sourceId: part.sourceId,
          date: r.date.slice(0, 10),
          amount: num(minor),
          refundId: r.id,
        });
      });
      before = after;
    }
    // Only when the amounts now are what these refunds left: otherwise it was changed by hand since.
    const consistent = parts.every(
      (part, i) => toThousandths(part.now ?? undefined) === part.bookedMinor - refundedOf[i],
    );
    if (!consistent) continue;
    parts.forEach((part, i) => {
      if (refundedOf[i] > 0)
        out.received.set(`${part.table}:${part.sourceId}`, num(part.bookedMinor));
    });
    out.lines.push(...lines);
  }
  return out;
}
