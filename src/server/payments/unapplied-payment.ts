/**
 * Money that actually arrived is never dropped. A Stripe or PayPal payment (webhook, Checkout
 * reconcile, AutoPay) can complete for an invoice that can no longer take it: deleted after the
 * checkout started, or charged in another currency. Recording it on that invoice is refused
 * (#231), and refusing the webhook would only make the provider retry forever. So the payment is
 * kept as the client's credit (an Overpayment credit with no invoice: Dr Cash / Cr Client Credits),
 * in the currency it was paid in, and the owner is told. The caller's once-only event marker, in the
 * same transaction, keeps a retried webhook from recording it twice.
 */
import type { DatabaseClient } from "../../db/client";
import type { invoices } from "../../db/schema";
import { chargeStepMinor } from "../../shared/gateway-amounts";
import { currencyMinor, formatCurrencyMinor } from "../../shared/money";
import {
  createTypedResource,
  paymentLinkProblem,
  recordClientCreditOnAccount,
  recordSystemOtherIncome,
} from "../repositories/resources";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type GatewayInvoicePayment = {
  inv: typeof invoices.$inferSelect;
  /** At the currency's scale (moneyScale: cents, or thousandths for KWD). */
  amountMinor: number;
  currency: string;
  date: string;
  type: string;
  gateway: "Stripe" | "PayPal";
  transactionId: string;
  note: string;
};

export type GatewayPaymentResult =
  | {
      kind: "payment";
      payment: Record<string, unknown>;
      /** The Card Rounding income for what a Stripe or PayPal charge was above the balance, if any (#523, #535). */
      rounding?: Record<string, unknown>;
    }
  | { kind: "credit"; credit: Record<string, unknown>; reason: string };

/** The event the owner's "a payment became credit" notification is sent from. */
export const UNAPPLIED_PAYMENT_EVENT = "payments.recorded_as_credit";

/** Records a gateway payment on its invoice, or as the client's credit when the invoice can't take it. */
export function recordGatewayInvoicePayment(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  p: GatewayInvoicePayment,
): GatewayPaymentResult {
  const { inv } = p;
  const reason = paymentLinkProblem(db, {
    invoiceSourceId: inv.sourceId,
    clientSourceId: inv.clientSourceId,
    currency: p.currency,
  });
  if (!reason) {
    // The rounding is booked first: if it can't be, the payment is still recorded in full, the few
    // fils above the balance becoming the client's credit as before #523. Money that arrived is
    // never lost because of how its rounding is booked.
    let roundingMinor = cardRoundingMinor(p);
    const rounding =
      roundingMinor > 0
        ? tryRecordCardRounding(db, recordEvent, source, {
            inv,
            amountMinor: roundingMinor,
            currency: p.currency,
            date: p.date,
            transactionId: p.transactionId,
            gateway: p.gateway,
          })
        : undefined;
    if (!rounding) roundingMinor = 0;
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: Number(formatCurrencyMinor(p.amountMinor - roundingMinor, p.currency)),
      currencyCode: p.currency,
      date: p.date,
      type: p.type,
      gateway: p.gateway,
      transactionId: p.transactionId,
      note: p.note,
    }) as Record<string, unknown>;
    return rounding ? { kind: "payment", payment, rounding } : { kind: "payment", payment };
  }

  const number = inv.invoiceNumber || inv.sourceId;
  const deleted = (inv.visibilityState ?? 0) === 1;
  const credit = recordClientCreditOnAccount(db, {
    clientSourceId: inv.clientSourceId ?? null,
    currency: p.currency,
    amountMinor: p.amountMinor,
    date: p.date,
    description: `${p.gateway} payment for ${deleted ? "deleted " : ""}invoice #${number} (${p.transactionId})`,
    extra: {
      unapplied_payment: {
        gateway: p.gateway,
        transaction_id: p.transactionId,
        invoice_source_id: inv.sourceId,
        invoice_number: number,
        reason,
      },
    },
  });
  recordEvent(UNAPPLIED_PAYMENT_EVENT, source, {
    creditNoteSourceId: String(credit.sourceId),
    invoiceSourceId: inv.sourceId,
    invoiceNumber: number,
    invoiceDeleted: deleted,
    clientSourceId: inv.clientSourceId,
    organization: inv.organization,
    amount: formatCurrencyMinor(p.amountMinor, p.currency),
    currencyCode: p.currency.toUpperCase(),
    gateway: p.gateway,
    transactionId: p.transactionId,
    reason,
  });
  return { kind: "credit", credit, reason };
}

/**
 * What a Stripe or PayPal payment is above the invoice's balance only because the gateway charges
 * this currency in steps (Stripe: KWD in 0.010s, JPY in whole yen; PayPal: HUF and TWD in whole
 * units, #535): a full payment of a KWD 24.695 balance is charged 24.700. Less than one step, and
 * only above the balance; 0 otherwise (a real overpayment stays the client's credit, as before).
 */
function cardRoundingMinor(p: GatewayInvoicePayment): number {
  const step = chargeStepMinor(p.currency, p.gateway === "PayPal" ? "paypal" : "stripe");
  if (step === 1) return 0;
  const { inv } = p;
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" && Number.isFinite(Number(inv.outstanding))
      ? currencyMinor(inv.outstanding, p.currency)
      : currencyMinor(inv.amount, p.currency) - currencyMinor(inv.paidAmount ?? 0, p.currency);
  const extra = p.amountMinor - outstanding;
  return outstanding > 0 && extra > 0 && extra < step ? extra : 0;
}

/**
 * The few fils (or the fraction of a yen) a card charge was above what it paid, because Stripe can't
 * charge the exact amount (#523). Money that arrived is never dropped and never becomes a credit too
 * small to use: it is Other Income in the Card Rounding category (Dr Cash / Cr Other Income), so the
 * invoice closes exactly and the books match the charge. Returns the income record.
 */
export function recordCardRounding(
  db: DatabaseClient,
  input: {
    inv: Pick<
      typeof invoices.$inferSelect,
      "sourceId" | "invoiceNumber" | "organization" | "firstName" | "lastName"
    >;
    amountMinor: number;
    currency: string;
    date: string;
    transactionId: string;
    gateway?: "Stripe" | "PayPal";
  },
): Record<string, unknown> {
  const { inv } = input;
  const gateway = input.gateway ?? "Stripe";
  return recordSystemOtherIncome(db, {
    categoryName: CARD_ROUNDING_CATEGORY,
    paymentType: gateway === "PayPal" ? "PayPal" : "Credit Card",
    sourceName:
      inv.organization || [inv.firstName, inv.lastName].filter(Boolean).join(" ") || "Client",
    date: input.date,
    amountMinor: input.amountMinor,
    currency: input.currency,
    note: `Card rounding on invoice ${inv.invoiceNumber ?? inv.sourceId}: ${gateway} charges ${input.currency.toUpperCase()} in larger steps than the balance (${gateway} ${input.transactionId})`,
    // The charge it came from: a refund of that payment past its invoice part gives it back (#546).
    extra: {
      card_rounding: {
        gateway,
        transaction_id: input.transactionId,
        invoice_source_id: inv.sourceId,
      },
    },
  });
}

/**
 * recordCardRounding for a payment being recorded: undefined (and the owner's event log says why)
 * when it can't be booked, so the caller records the payment in full instead of failing the webhook.
 */
export function tryRecordCardRounding(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  input: Parameters<typeof recordCardRounding>[1],
): Record<string, unknown> | undefined {
  try {
    return recordCardRounding(db, input);
  } catch (err) {
    recordEvent(CARD_ROUNDING_FAILED_EVENT, source, {
      invoiceSourceId: input.inv.sourceId,
      transactionId: input.transactionId,
      amount: formatCurrencyMinor(input.amountMinor, input.currency),
      currencyCode: input.currency.toUpperCase(),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return undefined;
  }
}

/**
 * A tip paid with an invoice (Settings → Payment Options): Other Income in the Tips category, at the
 * currency's own scale (a KWD 0.004 tip too, #523). Returns the tip booked; 0 when there is none or it
 * couldn't be booked, in which case it stays with the payment (the client's credit) rather than
 * failing the webhook and losing the charge.
 */
export function recordTip(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  input: {
    inv: Pick<
      typeof invoices.$inferSelect,
      "sourceId" | "invoiceNumber" | "organization" | "firstName" | "lastName"
    >;
    tipMinor: number;
    currency: string;
    date: string;
    gateway: "Stripe" | "PayPal";
    transactionId: string;
    onCreated?: (sourceId: unknown) => void;
  },
): number {
  const { inv } = input;
  if (!(input.tipMinor > 0)) return 0;
  try {
    const tip = recordSystemOtherIncome(db, {
      categoryName: TIPS_CATEGORY,
      paymentType: input.gateway === "PayPal" ? "PayPal" : "Credit Card",
      sourceName:
        inv.organization || [inv.firstName, inv.lastName].filter(Boolean).join(" ") || "Client",
      date: input.date,
      amountMinor: input.tipMinor,
      currency: input.currency,
      note: `Tip with invoice ${inv.invoiceNumber ?? inv.sourceId} (${input.gateway} ${input.transactionId})`,
      // The charge it came from: a full refund of that payment gives the tip back too (#548).
      extra: {
        tip: {
          gateway: input.gateway,
          transaction_id: input.transactionId,
          invoice_source_id: inv.sourceId,
        },
      },
    });
    input.onCreated?.(tip.sourceId);
    return input.tipMinor;
  } catch (err) {
    recordEvent(CARD_ROUNDING_FAILED_EVENT, source, {
      invoiceSourceId: inv.sourceId,
      transactionId: input.transactionId,
      tip: formatCurrencyMinor(input.tipMinor, input.currency),
      currencyCode: input.currency.toUpperCase(),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return 0;
  }
}

/** Recorded when a payment's card rounding or tip couldn't be booked and became the client's credit instead. */
export const CARD_ROUNDING_FAILED_EVENT = "payments.card_rounding_failed";

/** The Other Income category a tip paid with an invoice is recorded in. */
export const TIPS_CATEGORY = "Tips";

/** The Other Income category card rounding is recorded in (#523). */
export const CARD_ROUNDING_CATEGORY = "Card Rounding";
