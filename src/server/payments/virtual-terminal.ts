/**
 * The virtual terminal (FreshBooks Advanced Payments, "Charge Card",
 * https://support.freshbooks.com/hc/en-us/articles/360007126671): an owner or admin enters a
 * client's card on an invoice and charges it, optionally saving it for AutoPay.
 *
 * The card is typed into Stripe Elements, Stripe's own field in the browser, and confirmed there
 * against a PaymentIntent Freshbos made (src/server/ops/virtual-terminal.ts); the card number never
 * reaches Freshbos. Or staff charge the client's saved card or bank account off-session (metadata
 * saved_method = "1"). The payment is recorded once, from a PaymentIntent read from Stripe (the
 * confirm call, or the charge's own answer) or Stripe's verified webhook (payment_intent.succeeded),
 * whichever comes first.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { invoices, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { currencyMinor, formatCurrencyMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import {
  cancelStripePaymentIntent,
  fromStripeAmount,
  getStripePaymentIntentFull,
  savedMethodFromPaymentIntent,
} from "../stripe";
import type { SavedCardDetails, StripeConfig } from "../stripe";
import {
  cardChargeStateOf,
  clearCardChargeFor,
  cardLabel,
  detachReplacedMethod,
  paymentTypeFor,
  setCardChargeState,
  storeSavedCard,
} from "./saved-cards";
import type { SavedCardRow } from "./saved-cards";
import { recordGatewayInvoicePayment } from "./unapplied-payment";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export const VIRTUAL_TERMINAL_KIND = "virtual_terminal";

/**
 * Records a succeeded virtual-terminal PaymentIntent as a payment on its invoice (and saves the card
 * when staff ticked "Save card"). Returns false when it was recorded before or isn't one of ours.
 * A card saved this way replaces the client's saved one, which is detached in Stripe, as when the
 * client replaces it themselves (./card-setup.ts).
 */
export async function recordVirtualTerminalPayment(
  deps: {
    db: DatabaseClient;
    sqlite: SqliteDatabase;
    recordEvent: RecordEvent;
    stripe: StripeConfig | null;
  },
  intent: Record<string, any>,
  savedCard: SavedCardDetails | null,
  actor: string,
): Promise<boolean> {
  const outcome = recordVirtualTerminalPaymentOnce(deps, intent, savedCard, actor);
  if (outcome.replaced && outcome.clientSourceId)
    await detachReplacedMethod(
      deps.stripe,
      deps.recordEvent,
      actor,
      outcome.clientSourceId,
      outcome.replaced,
    );
  return outcome.recorded;
}

function recordVirtualTerminalPaymentOnce(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase; recordEvent: RecordEvent },
  intent: Record<string, any>,
  savedCard: SavedCardDetails | null,
  actor: string,
): { recorded: boolean; replaced: SavedCardRow | null; clientSourceId: string | null } {
  const { db, sqlite, recordEvent } = deps;
  const none = { recorded: false, replaced: null, clientSourceId: null };
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  if (meta.freshbos_kind !== VIRTUAL_TERMINAL_KIND || intent.status !== "succeeded") return none;
  const paymentIntentId = String(intent.id ?? "");
  if (!paymentIntentId) return none;
  return inTransaction(db, () => {
    const inv = db
      .select()
      .from(invoices)
      .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
      .get();
    if (!inv) return none;
    const requestId = meta.request_id ? String(meta.request_id) : null;
    // Recorded before (a replayed Charge Card request, a repeated webhook): the states this charge
    // left on the invoice are still cleared, so it isn't stuck pending (#597).
    const done = () => {
      clearCardChargeFor(db, inv.sourceId, paymentIntentId, requestId);
      clearTypedCharge(db, inv.sourceId, paymentIntentId);
    };
    if (!recordStripeEventOnce(sqlite, `pi:${paymentIntentId}`, "payment_intent.succeeded")) {
      done();
      return none;
    }
    const profile = getBusinessProfile(db);
    const currency = String(intent.currency ?? "").toUpperCase() || profile.currency;
    const amountMinor = currencyMinor(
      fromStripeAmount(Number(intent.amount_received ?? intent.amount ?? 0), currency),
      currency,
    );
    const amountText = formatCurrencyMinor(amountMinor, currency);
    const today = todayISO(profile.timezone);
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    const by = meta.charged_by ? String(meta.charged_by) : "staff";
    const saved = meta.saved_method === "1";
    const methodType = saved ? String(meta.payment_method_type ?? "card") : "card";
    const what = !saved
      ? "Card"
      : paymentTypeFor(methodType) === "Credit Card"
        ? "Saved card"
        : "Saved bank account";
    // This charge's pending Charge Card state (a saved method), or its open typed-card PaymentIntent,
    // is done with: the invoice can be paid again. Another charge's pending state is left alone.
    done();
    // Recorded as charged: a KWD 24.700 charge on a 24.696 balance pays 24.696 and books 0.004 as Card
    // Rounding income (#523); an invoice deleted since the charge started can't take it, so the money
    // is the client's credit and Stripe's webhook is still answered (it would retry for days).
    const recorded = recordGatewayInvoicePayment(db, recordEvent, actor, {
      inv,
      amountMinor,
      currency,
      date: today,
      type: paymentTypeFor(methodType),
      gateway: "Stripe",
      transactionId: paymentIntentId,
      note: `${what} charged by ${by} (Stripe ${paymentIntentId})`,
    });
    if (recorded.kind === "credit") return { recorded: true, replaced: null, clientSourceId: null };
    const payment = recorded.payment;
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `stripe-${paymentIntentId}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        gateway: "Stripe",
        chargeId: paymentIntentId,
        transactionDate: today,
        status: "paid",
        amount: amountText,
        feeAmount: null,
        netAmount: null,
        currencyCode: currency,
        rawJson: {
          payment_intent: paymentIntentId,
          virtual_terminal: true,
          ...(saved ? { saved_method: true } : {}),
        },
      })
      .onConflictDoNothing()
      .run();
    audit.created("payments", payment.sourceId);
    if (recorded.rounding) audit.created("otherIncomes", recorded.rounding.sourceId);
    // Staff charged the card: the payment is theirs, through Stripe.
    audit.record(
      recordEvent,
      meta.charged_by ? `${String(meta.charged_by)} (Stripe)` : "Stripe",
      actor,
    );
    let replaced: SavedCardRow | null = null;
    if (savedCard && inv.clientSourceId && meta.save_card === "1") {
      replaced = storeSavedCard(db, inv.clientSourceId, savedCard);
      recordEvent("clients.card_saved", actor, {
        clientSourceId: inv.clientSourceId,
        card: cardLabel(savedCard),
        ...(replaced ? { replaced: cardLabel(replaced) } : {}),
      });
    }
    recordEvent("invoice.paid", actor, {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
      currencyCode: currency,
      // Staff charged the card (only the client's receipt), or the client paid with their saved
      // method in the portal, which the owner is told about as any online payment (#697).
      ...(meta.client_portal === "1" ? { portal: true } : { virtualTerminal: true }),
      ...(saved ? { savedMethod: true } : {}),
      // The staff member who charged it: not news to them in their bell (#762).
      ...(meta.charged_by_user ? { userSourceId: String(meta.charged_by_user) } : {}),
    });
    return { recorded: true, replaced, clientSourceId: inv.clientSourceId };
  });
}

/**
 * payment_intent.payment_failed for a saved method staff charged with Charge Card: a bank debit that
 * failed days later (a card's decline is answered straight away, in the modal). The invoice can be
 * paid again, and Charge Card shows why it failed. Returns false when there was nothing to update.
 */
export function recordVirtualTerminalFailure(
  deps: { db: DatabaseClient; recordEvent: RecordEvent },
  intent: Record<string, any>,
  actor: string,
): boolean {
  const { db, recordEvent } = deps;
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  if (meta.freshbos_kind !== VIRTUAL_TERMINAL_KIND || meta.saved_method !== "1") return false;
  const paymentIntentId = String(intent.id ?? "");
  return inTransaction(db, () => {
    const inv = db
      .select()
      .from(invoices)
      .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
      .get();
    if (!inv) return false;
    const state = cardChargeStateOf(inv);
    // Only the charge still waiting: a repeated event, or a later charge's state, is left alone.
    if (
      state?.status !== "pending" ||
      (state.paymentIntentId && state.paymentIntentId !== paymentIntentId)
    )
      return false;
    const message = String(intent.last_payment_error?.message ?? "The payment failed").slice(
      0,
      300,
    );
    setCardChargeState(db, inv.sourceId, {
      ...state,
      status: "failed",
      paymentIntentId,
      message,
    });
    recordEvent("invoice.card_charge_failed", actor, {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      card: state.card,
      method: state.method,
      amount: state.amount,
      message,
      paymentIntentId,
      // A failure that came later from Stripe, not one staff saw in the modal: it emails the owner
      // and the client (src/server/notifications/notification-emails.ts).
      later: true,
    });
    return true;
  });
}

/**
 * A PaymentIntent staff made with Charge Card for a typed card (src/server/ops/virtual-terminal.ts),
 * open until the browser confirms it with Stripe Elements. Kept in invoices.raw_json.card_typed while
 * it can still take money, so whatever else charges the invoice (Checkout, PayPal, a saved-method
 * charge, AutoPay) cancels it first, as AutoPay cancels its own earlier attempt (#558). The invoice's
 * pay link stays on meanwhile: staff who abandon the form don't block the client.
 */
export type TypedChargeState = {
  paymentIntentId: string;
  /** The Charge Card request (form, amount, save) it was made for: the same one reuses it. */
  key: string;
  at: string;
};

export function typedChargeOf(inv: { rawJson: unknown }): TypedChargeState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const t = isRecord(raw.card_typed) ? raw.card_typed : null;
  return t && typeof t.paymentIntentId === "string" ? (t as TypedChargeState) : null;
}

export function setTypedCharge(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<TypedChargeState, "at"> | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  if (next) raw.card_typed = { ...next, at: new Date().toISOString() };
  else if (!("card_typed" in raw)) return;
  else delete raw.card_typed;
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

/** Removes the invoice's open typed-card PaymentIntent when it is `paymentIntentId`. */
function clearTypedCharge(db: DatabaseClient, invoiceSourceId: string, paymentIntentId: string) {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (inv && typedChargeOf(inv)?.paymentIntentId === paymentIntentId)
    setTypedCharge(db, invoiceSourceId, null);
}

/** PaymentIntent states that haven't taken money and won't without someone confirming them. */
const CANCELABLE = new Set(["requires_payment_method", "requires_confirmation", "requires_action"]);

/**
 * Before anything else charges the invoice: the Charge Card PaymentIntent staff left open for a typed
 * card is canceled in Stripe, so it can't be confirmed as well. Stripe decides between a cancel and a
 * confirm, so whichever comes second fails. Returns "none" when nothing is left open (canceled, or
 * there was none), "recorded" when staff's card went through first (its payment is recorded now), or
 * "clearing" when it is still going through. Call it while holding the invoice
 * (../payments/charge-lock.ts). Throws when Stripe can't be reached.
 */
export async function settleTypedCharge(
  deps: {
    db: DatabaseClient;
    sqlite: SqliteDatabase;
    recordEvent: RecordEvent;
    stripe: StripeConfig;
  },
  invoiceSourceId: string,
  opts: { keepKey?: string } = {},
): Promise<"none" | "recorded" | "clearing" | "kept"> {
  const { db, stripe } = deps;
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const typed = inv ? typedChargeOf(inv) : null;
  if (!typed) return "none";
  // Staff's own form asking again: its PaymentIntent is the one they are confirming.
  if (opts.keepKey && typed.key === opts.keepKey) return "kept";
  const id = typed.paymentIntentId;
  let intent = await getStripePaymentIntentFull(stripe, id);
  let status = String(intent?.status ?? "canceled");
  if (CANCELABLE.has(status)) {
    status = await cancelStripePaymentIntent(stripe, id, `freshbos-vt-cancel-${id}`);
    if (status !== "canceled") intent = await getStripePaymentIntentFull(stripe, id);
  }
  if (status === "canceled") {
    clearTypedCharge(db, invoiceSourceId, id);
    deps.recordEvent("invoice.card_charge_canceled", "stripe", {
      invoiceSourceId,
      paymentIntentId: id,
    });
    return "none";
  }
  if (intent && String(intent.status) === "succeeded") {
    await recordVirtualTerminalPayment(
      deps,
      intent,
      savedMethodFromPaymentIntent(intent),
      "stripe",
    );
    return "recorded";
  }
  return "clearing";
}
