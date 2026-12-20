/**
 * Several invoices paid together with the client's saved card or bank account in the client portal
 * (#604): one off-session PaymentIntent for the total, its metadata listing each invoice and amount
 * the way a portal Checkout's does (`inv_<i>` = "amount:invoiceSourceId", read by portalAllocations).
 * Each invoice is marked pending (raw_json.card_charge) before Stripe is asked, which turns its pay
 * links off. The payment is recorded once, one payment per invoice sharing the charge, from the
 * charge's own answer or Stripe's verified webhook (payment_intent.succeeded), whichever comes first:
 * both take the `pi:<id>` once-only marker inside the same transaction. A bank debit that fails later
 * (payment_intent.payment_failed) reopens every invoice in it.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { invoices } from "../../db/schema";
import { currencyMinor, formatCurrencyMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import { fromStripeAmount } from "../stripe";
import { portalAllocations, recordPortalInvoicesPayment } from "../ops/client-portal-pay";
import { cardChargeStateOf, clearCardChargeFor, setCardChargeState } from "./saved-cards";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type Deps = { db: DatabaseClient; sqlite: SqliteDatabase; recordEvent: RecordEvent };

export const PORTAL_SAVED_KIND = "portal_saved_invoices";

/** The invoices whose pending state is this charge's (or a charge not yet given an id). */
function pendingFor(db: DatabaseClient, invoiceSourceId: string, paymentIntentId: string) {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const state = inv ? cardChargeStateOf(inv) : null;
  if (!inv || state?.status !== "pending") return null;
  if (state.paymentIntentId && state.paymentIntentId !== paymentIntentId) return null;
  return { inv, state };
}

/**
 * Records a succeeded portal saved-method charge for several invoices. False when it isn't one, isn't
 * succeeded, or was recorded before.
 */
export function recordPortalSavedPayment(
  deps: Deps,
  intent: Record<string, any>,
  actor: string,
): boolean {
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  if (meta.freshbos_kind !== PORTAL_SAVED_KIND || intent.status !== "succeeded") return false;
  const paymentIntentId = String(intent.id ?? "");
  if (!paymentIntentId) return false;
  const currency = String(intent.currency ?? "").toUpperCase();
  const allocations = portalAllocations(meta, currency);
  if (!allocations) return false;
  const requestId = meta.request_id ? String(meta.request_id) : null;
  // Paid: the invoices are done with this charge's pending state (another charge's is left alone).
  // Also when it was recorded before (a replayed request, a repeated webhook), so a replay doesn't
  // leave them stuck pending (#597, #619).
  const done = () => {
    for (const a of allocations)
      clearCardChargeFor(deps.db, a.invoiceSourceId, paymentIntentId, requestId);
  };
  return inTransaction(deps.db, () => {
    if (!recordStripeEventOnce(deps.sqlite, `pi:${paymentIntentId}`, "payment_intent.succeeded")) {
      done();
      return false;
    }
    const amountMinor = currencyMinor(
      fromStripeAmount(Number(intent.amount_received ?? intent.amount ?? 0), currency),
      currency,
    );
    recordPortalInvoicesPayment(
      { db: deps.db, sqlite: deps.sqlite, services: { recordEvent: deps.recordEvent } },
      {
        // Shaped like the Checkout Session the portal records otherwise: the PaymentIntent is both.
        session: { id: paymentIntentId, payment_intent: paymentIntentId, metadata: meta },
        eventId: null,
        currency,
        amountMinor,
        savedCard: null,
      },
    );
    done();
    deps.recordEvent("client_portal.saved_method_paid", actor, {
      clientSourceId: meta.client_source_id ?? null,
      paymentIntentId,
      invoiceCount: allocations.length,
    });
    return true;
  });
}

/**
 * payment_intent.payment_failed for a portal saved-method charge (a bank debit that failed days
 * later): every invoice in it can be paid again, and shows why, like a failed Charge Card debit.
 */
export function recordPortalSavedFailure(
  deps: Pick<Deps, "db" | "recordEvent">,
  intent: Record<string, any>,
  actor: string,
): boolean {
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  if (meta.freshbos_kind !== PORTAL_SAVED_KIND) return false;
  const paymentIntentId = String(intent.id ?? "");
  const allocations = portalAllocations(meta, String(intent.currency ?? "").toUpperCase());
  if (!paymentIntentId || !allocations) return false;
  const message = String(intent.last_payment_error?.message ?? "The payment failed").slice(0, 300);
  const currency = String(intent.currency ?? "").toUpperCase();
  return inTransaction(deps.db, () => {
    const failed: Array<NonNullable<ReturnType<typeof pendingFor>>> = [];
    for (const a of allocations) {
      const found = pendingFor(deps.db, a.invoiceSourceId, paymentIntentId);
      if (!found) continue;
      setCardChargeState(deps.db, a.invoiceSourceId, {
        ...found.state,
        status: "failed",
        paymentIntentId,
        message,
      });
      failed.push(found);
    }
    if (!failed.length) return false;
    // One event for the one debit, listing the invoices: one notice to the owner and the client (#620).
    const totalMinor = failed.reduce((sum, f) => sum + currencyMinor(f.state.amount, currency), 0);
    const [first] = failed;
    deps.recordEvent("invoice.card_charge_failed", actor, {
      invoiceSourceId: first.inv.sourceId,
      invoiceSourceIds: failed.map((f) => f.inv.sourceId),
      invoiceNumber: failed.map((f) => f.inv.invoiceNumber ?? f.inv.sourceId).join(", "),
      organization: first.inv.organization,
      clientSourceId: first.inv.clientSourceId,
      card: first.state.card,
      method: first.state.method,
      amount: formatCurrencyMinor(totalMinor, currency),
      message,
      paymentIntentId,
      portal: true,
      later: true,
    });
    return true;
  });
}
