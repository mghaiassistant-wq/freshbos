/**
 * Saved payment methods and auto-bill (FreshBooks AutoPay).
 *
 * - A client's card or bank account is saved when they add it in their client account without paying
 *   (./card-setup.ts, also from the owner's "Request card details" email), or when they pay one of their invoices through Stripe
 *   Checkout while one of their recurring templates has auto-bill on (src/server/ops/public.ts asks
 *   Checkout to save it; the webhook in src/server/ops/stripe.ts stores it). It stays in Stripe:
 *   Freshbos keeps Stripe's customer and payment method IDs, the brand or bank, last 4 and expiry,
 *   and for a bank account the mandate it's debited under. One per client.
 * - Bank accounts: ACH (us_bank_account), Canadian pre-authorized debit (acss_debit) and SEPA Direct
 *   Debit (sepa_debit), whichever the owner turned on in their Stripe dashboard. A bank debit settles
 *   days later: the charge is "processing" until payment_intent.succeeded or payment_failed arrives,
 *   and the invoice stays pending (no pay link) until then. A mandate the client revokes
 *   (mandate.updated, inactive) removes the saved account.
 * - When a recurring template with auto-bill issues an invoice (src/server/recurring/recurring.ts),
 *   autoBillInvoice charges the saved method off-session. The payment is recorded by the webhook
 *   (payment_intent.succeeded), like Checkout payments. Until then the invoice's pay link is off
 *   (raw_json.autobill.status = "pending"), so the client can't pay it twice.
 * - A failed charge is retried once, 24 hours later, like FreshBooks (status "retrying", the client
 *   is emailed); when the retry fails too the invoice is declined (status "failed"): the owner and the
 *   client are emailed and the invoice goes out with the usual pay link. The owner can retry by hand
 *   (Retry payment). See ./autobill-retries.ts.
 */
import { stripeCurrencyProblem } from "./stripe-currencies";
import { and, eq, isNull } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  autobillRetries,
  clientPaymentMethods,
  clients,
  invoices,
  recurringProfiles,
} from "../../db/schema";
import {
  cardAmountProblem,
  splitCardStep,
  stripeCardCharge,
  wholeStepText,
} from "../../shared/gateway-amounts";
import { currencyMinor, formatCurrencyMinor, parseMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { inTransaction } from "../repositories/resources";
import { chargeSavedCardPatiently, detachStripePaymentMethod, isBankMethodType } from "../stripe";
import type { SavedCardDetails, StripeConfig } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type SavedCardRow = typeof clientPaymentMethods.$inferSelect;

export function getSavedCard(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): SavedCardRow | null {
  if (!clientSourceId) return null;
  return (
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
      .get() ?? null
  );
}

/**
 * Who a Canadian PAD mandate is with: "business" for a client with an organization name, "personal"
 * for an individual (a client with only a person's name).
 */
export function padPayerType(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): "personal" | "business" {
  if (!clientSourceId) return "business";
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  return client && !(client.organization ?? "").trim() ? "personal" : "business";
}

/**
 * Saves (or replaces) the client's card. Returns the method it replaced, when it was a different one:
 * pass it to detachReplacedMethod once the transaction is done.
 */
export function storeSavedCard(
  db: DatabaseClient,
  clientSourceId: string,
  card: SavedCardDetails,
): SavedCardRow | null {
  const previous = getSavedCard(db, clientSourceId);
  const now = new Date().toISOString();
  const values = {
    provider: "stripe",
    customerId: card.customerId,
    paymentMethodId: card.paymentMethodId,
    methodType: card.methodType ?? "card",
    brand: card.brand,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    bankName: card.bankName ?? null,
    mandateId: card.mandateId ?? null,
    updatedAt: now,
  };
  db.insert(clientPaymentMethods)
    .values({ clientSourceId, createdAt: now, ...values })
    .onConflictDoUpdate({
      target: clientPaymentMethods.clientSourceId,
      set: { ...values, createdAt: now },
    })
    .run();
  return previous && previous.paymentMethodId !== card.paymentMethodId ? previous : null;
}

/**
 * Takes the method a new one replaced off the client's Stripe customer, as when it's removed, so no
 * old card stays attached in Stripe. A failure leaves it attached but unused by Freshbos, and is
 * logged. Call it after the transaction that saved the new method.
 */
export async function detachReplacedMethod(
  stripe: StripeConfig | null,
  recordEvent: RecordEvent,
  actor: string,
  clientSourceId: string,
  previous: SavedCardRow | null | undefined,
): Promise<void> {
  if (!stripe || !previous) return;
  try {
    await detachStripePaymentMethod(stripe, previous.paymentMethodId);
  } catch (err) {
    recordEvent("stripe.card_remove_failed", actor, {
      clientSourceId,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
  }
}

export function deleteSavedCard(db: DatabaseClient, clientSourceId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
    .run();
}

/**
 * Forgets a saved bank account Stripe refused to debit because it has no mandate (`mandate_missing`,
 * #658), as a revoked mandate is forgotten: it can't be debited until the client authorizes it again
 * by adding it from their client account, so recurring invoices stop trying it (and emailing about it)
 * and go out with their pay link. Only when that account is still the client's saved method.
 */
export function forgetMethodWithoutMandate(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
  paymentMethodId: string,
  recordEvent: RecordEvent | undefined,
  actor: string,
): SavedCardRow | null {
  const saved = getSavedCard(db, clientSourceId);
  if (!saved || saved.paymentMethodId !== paymentMethodId) return null;
  deleteSavedCard(db, saved.clientSourceId);
  recordEvent?.("clients.card_removed", actor, {
    clientSourceId: saved.clientSourceId,
    card: cardLabel(saved),
    reason: "mandate_missing",
  });
  return saved;
}

/** Forgets a card that was removed in Stripe (payment_method.detached). */
export function forgetPaymentMethod(db: DatabaseClient, paymentMethodId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.paymentMethodId, paymentMethodId))
    .run();
}

/**
 * Forgets a bank account whose mandate the client revoked (mandate.updated, inactive). A bank account
 * linked from Stripe after a copy between accounts (src/server/ops/stripe-card-link.ts) has no mandate
 * id saved: it's found by the mandate's payment method.
 */
export function forgetMandate(
  db: DatabaseClient,
  mandateId: string,
  paymentMethodId?: string | null,
): SavedCardRow | null {
  const row =
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.mandateId, mandateId))
      .get() ??
    (paymentMethodId
      ? db
          .select()
          .from(clientPaymentMethods)
          .where(
            and(
              eq(clientPaymentMethods.paymentMethodId, paymentMethodId),
              isNull(clientPaymentMethods.mandateId),
            ),
          )
          .get()
      : undefined) ??
    null;
  if (row)
    db.delete(clientPaymentMethods)
      .where(eq(clientPaymentMethods.clientSourceId, row.clientSourceId))
      .run();
  return row;
}

export function savedCardDto(row: SavedCardRow) {
  const bank = isBankMethodType(row.methodType);
  return {
    /** "card" or "bank". */
    kind: bank ? ("bank" as const) : ("card" as const),
    methodType: row.methodType ?? "card",
    brand: bank ? "bank" : (row.brand ?? "card"),
    bankName: row.bankName ?? null,
    last4: row.last4 ?? "",
    expMonth: row.expMonth,
    expYear: row.expYear,
    label: cardLabel(row),
    savedAt: row.updatedAt,
  };
}

const BANK_KIND: Record<string, string> = {
  us_bank_account: "Bank account",
  acss_debit: "Bank account",
  sepa_debit: "SEPA account",
};

type LabelFields = Pick<SavedCardRow, "brand" | "last4"> & {
  methodType?: string | null;
  bankName?: string | null;
};

/** "Visa ending 4242", "Bank account ending 6789 (Acme Bank)". */
export function cardLabel(row: LabelFields): string {
  if (isBankMethodType(row.methodType)) {
    const kind = BANK_KIND[row.methodType ?? ""] ?? "Bank account";
    const base = row.last4 ? `${kind} ending ${row.last4}` : kind;
    return row.bankName ? `${base} (${row.bankName})` : base;
  }
  const brand = row.brand ? row.brand.charAt(0).toUpperCase() + row.brand.slice(1) : "Card";
  return row.last4 ? `${brand} ending ${row.last4}` : brand;
}

/** The payment type a charge of this saved method is recorded as. */
export function paymentTypeFor(methodType: string | null | undefined): string {
  if (methodType === "us_bank_account") return "ACH";
  if (isBankMethodType(methodType)) return "Bank Transfer";
  return "Credit Card";
}

/**
 * Whether Checkout should save this client's card: one of their recurring templates has auto-bill on
 * (active or paused, not completed or deleted).
 */
export function clientUsesAutoBill(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): boolean {
  if (!clientSourceId) return false;
  return db
    .select()
    .from(recurringProfiles)
    .where(
      and(
        eq(recurringProfiles.clientSourceId, clientSourceId),
        eq(recurringProfiles.autoBill, true),
      ),
    )
    .all()
    .some(
      (p) => (p.visibilityState ?? 0) !== 1 && (p.status ?? "active").toLowerCase() !== "completed",
    );
}

export type AutoBillState = {
  /**
   * "pending": a charge is with Stripe (a bank debit stays here until it clears); "retrying": it
   * failed and is tried again at `retryAt`; "failed": declined, no more automatic tries; "paid".
   */
  status: "pending" | "paid" | "failed" | "retrying";
  paymentIntentId?: string | null;
  card?: string;
  /** "card" or "bank". */
  method?: "card" | "bank";
  message?: string;
  /** Which charge this is: 1 for the first, 2 for the first retry, ... */
  attempt?: number;
  retryAt?: string | null;
  /** The Stripe customer charged: where the charge is looked for when its answer was lost (#659). */
  customerId?: string | null;
  /** Stripe said it was still making the charge (409): never cleared because it isn't found. */
  stripeHasIt?: boolean;
  /** The charge request as sent, when its answer was lost: asked again with its key later. */
  replay?: { key: string; body: string } | null;
  at: string;
};

export function autoBillStateOf(inv: { rawJson: unknown }): AutoBillState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
}

/** An auto-bill charge is waiting for Stripe's webhook: the client must not be offered the pay link. */
export function isAutoBillPending(inv: { rawJson: unknown }): boolean {
  return autoBillStateOf(inv)?.status === "pending";
}

/**
 * Charge Card with the client's saved method (src/server/ops/virtual-terminal.ts): the charge staff
 * started. "pending" while Stripe has it (a bank debit stays pending for days, until its webhook), so
 * the client isn't offered the pay link and nobody charges it again; "failed" with Stripe's message
 * when a bank debit failed later. Kept in invoices.raw_json.card_charge; removed once paid.
 */
export type CardChargeState = {
  status: "pending" | "failed";
  /** The Charge Card form's request id: a retried request of the same form may continue. */
  requestId: string;
  paymentIntentId: string | null;
  card: string;
  method: "card" | "bank";
  amount: string;
  message?: string;
  /** The Stripe customer charged: where the charge is looked for when its answer was lost (#659). */
  customerId?: string | null;
  /** Stripe said it was still making the charge (409): never cleared because it isn't found. */
  stripeHasIt?: boolean;
  /** The charge request as sent, when its answer was lost: asked again with its key later. */
  replay?: { key: string; body: string } | null;
  at: string;
};

export function cardChargeStateOf(inv: { rawJson: unknown }): CardChargeState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return isRecord(raw.card_charge) ? (raw.card_charge as CardChargeState) : null;
}

/** Sets (or, with null, removes) the invoice's Charge Card state. */
export function setCardChargeState(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<CardChargeState, "at"> | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  if (next) raw.card_charge = { ...next, at: new Date().toISOString() };
  else if (!("card_charge" in raw)) return;
  else delete raw.card_charge;
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

/**
 * The client's saved method is being charged for this invoice, by AutoPay or by staff with Charge
 * Card: the payment is recorded from Stripe's webhook, and nothing else may charge it meanwhile.
 * Returns what is being charged ("Visa ending 4242", card or bank).
 */
export function savedChargePending(inv: {
  rawJson: unknown;
}): { card: string; method: "card" | "bank" } | null {
  const auto = autoBillStateOf(inv);
  if (auto?.status === "pending")
    return { card: auto.card ?? "saved card", method: auto.method ?? "card" };
  const manual = cardChargeStateOf(inv);
  if (manual?.status === "pending") return { card: manual.card, method: manual.method };
  return null;
}

/**
 * Claims invoices for one saved-method charge (Charge Card, or the client portal for one invoice or
 * several): each is read fresh and, when none is already being charged (AutoPay, or another request's
 * charge), all are marked pending in one transaction, with no await between the check and the mark.
 * The same request may claim again (a retried request continues its own charge). Returns the first
 * invoice that is already being charged, or null when every one is now claimed.
 */
export function claimSavedCharge(
  db: DatabaseClient,
  claims: Array<{ invoiceSourceId: string; state: Omit<CardChargeState, "at"> }>,
): string | null {
  return inTransaction(db, () => {
    for (const { invoiceSourceId, state } of claims) {
      const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
      if (!inv) continue;
      const mine = cardChargeStateOf(inv);
      const sameRequest = mine?.status === "pending" && mine.requestId === state.requestId;
      if ((savedChargePending(inv) && !sameRequest) || paypalCaptureUnknown(inv))
        return invoiceSourceId;
    }
    for (const { invoiceSourceId, state } of claims) {
      const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
      const mine = inv ? cardChargeStateOf(inv) : null;
      // A retried request keeps the PaymentIntent its first try got.
      const keep =
        mine?.status === "pending" && mine.requestId === state.requestId
          ? mine.paymentIntentId
          : null;
      setCardChargeState(db, invoiceSourceId, {
        ...state,
        paymentIntentId: state.paymentIntentId ?? keep,
      });
    }
    return null;
  });
}

/**
 * Updates the pending Charge Card state of `requestId` (its PaymentIntent, once Stripe answers), or
 * with null releases it (nothing was charged). Another charge's state, or one already cleared because
 * the payment was recorded, is left alone.
 */
export function updateOwnCardCharge(
  db: DatabaseClient,
  invoiceSourceId: string,
  requestId: string,
  patch: Partial<Omit<CardChargeState, "at" | "requestId">> | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const state = inv ? cardChargeStateOf(inv) : null;
  if (!state || state.status !== "pending" || state.requestId !== requestId) return;
  setCardChargeState(db, invoiceSourceId, patch ? { ...state, ...patch } : null);
}

/**
 * A saved-method charge was recorded (now, or before: a replayed request or a repeated webhook): the
 * invoice's Charge Card state is done with, so it can be paid or charged again. Only the state of
 * this charge (its PaymentIntent, or its request before Stripe's answer gave the id) or a failed one
 * is removed; another charge that is pending keeps its own.
 */
export function clearCardChargeFor(
  db: DatabaseClient,
  invoiceSourceId: string,
  paymentIntentId: string,
  requestId: string | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const state = inv ? cardChargeStateOf(inv) : null;
  if (!state) return;
  const ours =
    state.status !== "pending" ||
    state.paymentIntentId === paymentIntentId ||
    (state.paymentIntentId === null && Boolean(requestId) && state.requestId === requestId);
  if (ours) setCardChargeState(db, invoiceSourceId, null);
}

/**
 * A PayPal capture for the invoice whose answer was lost (src/server/ops/paypal.ts, #659): it may
 * have taken the money, so nothing else may charge the invoice until PayPal says.
 */
export function paypalCaptureUnknown(inv: { rawJson: unknown }): boolean {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const list = Array.isArray(raw.paypal_orders) ? raw.paypal_orders : [];
  const last = list[list.length - 1];
  return isRecord(last) && last.capturing === true && last.settled !== true;
}

/** Whether a saved card or bank account is being charged for the invoice (see savedChargePending). */
export function isSavedChargePending(inv: { rawJson: unknown }): boolean {
  return savedChargePending(inv) !== null;
}

/** Whether a saved card's expiry (month/year) has passed. Bank accounts don't expire. */
export function isSavedCardExpired(
  row: Pick<SavedCardRow, "methodType" | "expMonth" | "expYear">,
  now = new Date(),
): boolean {
  if (isBankMethodType(row.methodType) || !row.expYear || !row.expMonth) return false;
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  return row.expYear < y || (row.expYear === y && row.expMonth < m);
}

/** Updates the invoice's auto-bill state. A recorded payment ("paid") is never overwritten. */
export function setAutoBillState(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<AutoBillState, "at">,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const prev = isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
  if (prev?.status === "paid" && next.status !== "paid") return;
  const autobill: AutoBillState = { ...(prev ?? {}), ...next, at: new Date().toISOString() };
  if (next.status !== "retrying") autobill.retryAt = null;
  db.update(invoices)
    .set({ rawJson: { ...raw, autobill } })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();
}

// ---------------------------------------------------------------------------
// Failed charges: retry once after 24 hours, then decline (FreshBooks' rule)
// ---------------------------------------------------------------------------

/** FreshBooks retries a failed recurring payment once, within the next 24 hours. */
export const AUTOBILL_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
/** Charges made automatically per invoice: the first one and one retry. */
export const AUTOBILL_MAX_AUTOMATIC_ATTEMPTS = 2;

/** Failures a retry can't fix: the client must act (confirm with their bank, authorize debits again, pay by link). */
const NOT_RETRYABLE = new Set(["authentication_required", "network_error", "mandate_missing"]);

/**
 * Records a failed charge. While automatic attempts are left (and a retry could help), schedules the
 * next one 24 hours later and emails the client; otherwise declines the invoice and tells the owner
 * and the client. Idempotent per attempt: a repeated webhook schedules and emails nothing new.
 */
export function recordAutoBillFailure(
  db: DatabaseClient,
  invoiceSourceId: string,
  failure: {
    attempt: number;
    paymentIntentId: string | null;
    code: string | null;
    message: string;
    card: string | null;
    method?: "card" | "bank";
    recordEvent?: RecordEvent;
    now?: Date;
    /** The invoice stays a draft (default: whether it is one now). */
    invoiceDraft?: boolean;
  },
): "retrying" | "failed" {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return "failed";
  const now = failure.now ?? new Date();
  const retryable =
    failure.attempt < AUTOBILL_MAX_AUTOMATIC_ATTEMPTS && !NOT_RETRYABLE.has(failure.code ?? "");
  const base = {
    invoiceSourceId,
    invoiceNumber: inv.invoiceNumber,
    organization: inv.organization,
    card: failure.card,
    method: failure.method ?? "card",
    attempt: failure.attempt,
    attempted: true,
    // Stripe's decline code: the client's email words some of them for the client.
    code: failure.code,
    // Left a draft (a template that doesn't send): the client isn't sent a pay link for it.
    invoiceDraft: failure.invoiceDraft ?? isDraftInvoice(inv),
  };
  if (retryable) {
    const retryAt = new Date(now.getTime() + AUTOBILL_RETRY_DELAY_MS).toISOString();
    const nowIso = now.toISOString();
    const inserted = db
      .insert(autobillRetries)
      .values({
        invoiceSourceId,
        attempt: failure.attempt + 1,
        dueAt: retryAt,
        status: "scheduled",
        trigger: "schedule",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing()
      .run();
    setAutoBillState(db, invoiceSourceId, {
      status: "retrying",
      card: failure.card ?? undefined,
      paymentIntentId: failure.paymentIntentId,
      message: failure.message,
      attempt: failure.attempt,
      retryAt,
    });
    if (inserted.changes > 0)
      failure.recordEvent?.("invoice.autobill_retrying", "autobill", {
        ...base,
        message: failure.message,
        reason: failure.message,
        retryAt,
      });
    return "retrying";
  }
  setAutoBillState(db, invoiceSourceId, {
    status: "failed",
    card: failure.card ?? undefined,
    paymentIntentId: failure.paymentIntentId,
    message: failure.message,
    attempt: failure.attempt,
  });
  failure.recordEvent?.("invoice.autobill_failed", "autobill", {
    ...base,
    reason: failure.message,
    message: failure.card ? `${failure.card} wasn't charged: ${failure.message}` : failure.message,
  });
  return "failed";
}

/** A draft invoice: not sent to the client yet, so not in their portal or payable by link. */
export function isDraftInvoice(inv: {
  status?: unknown;
  v3Status?: unknown;
  displayStatus?: unknown;
}): boolean {
  const is = (v: unknown) => String(v ?? "").toLowerCase() === "draft";
  return is(inv.v3Status) || is(inv.displayStatus) || String(inv.status ?? "") === "1";
}

/** Stops the retries still scheduled for an invoice (it was paid). */
export function cancelScheduledRetries(db: DatabaseClient, invoiceSourceId: string): void {
  db.update(autobillRetries)
    .set({ status: "canceled", updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.status, "scheduled"),
      ),
    )
    .run();
}

export type AutoBillResult =
  | { status: "charging"; paymentIntentId: string; card: string }
  | { status: "failed"; message: string; card: string | null; retrying?: boolean }
  | {
      status: "skipped";
      reason:
        | "stripe-off"
        | "no-card"
        | "nothing-due"
        | "online-off"
        | "currency-unsupported"
        | "not-chargeable"
        | "already-charging";
    };

/** The idempotency key of a charge attempt: the first keeps the key earlier versions used. */
export function autoBillIdempotencyKey(invoiceSourceId: string, attempt: number): string {
  return attempt <= 1
    ? `freshbos-autobill-${invoiceSourceId}`
    : `freshbos-autobill-${invoiceSourceId}-attempt-${attempt}`;
}

/** Charges the client's saved card or bank account for what's due on an invoice. Never throws. */
export async function autoBillInvoice(
  db: DatabaseClient,
  stripe: StripeConfig | null,
  invoiceSourceId: string,
  opts: {
    recurringProfileSourceId?: string;
    recordEvent?: RecordEvent;
    /** 1 for the first charge; retries pass theirs (./autobill-retries.ts). */
    attempt?: number;
    /**
     * Whether the invoice stays a draft after this charge (a template that doesn't send
     * automatically). Default: whether it is one now.
     */
    invoiceDraft?: boolean;
  } = {},
): Promise<AutoBillResult> {
  const attempt = Math.max(1, opts.attempt ?? 1);
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return { status: "skipped", reason: "nothing-due" };
  // Already being charged (Charge Card, the client portal, or an earlier AutoPay charge still with
  // Stripe): never a second charge. Read fresh, and nothing below awaits before this charge's own
  // pending state is set, so no other charge can start in between (#597).
  if (savedChargePending(inv) || paypalCaptureUnknown(inv))
    return { status: "skipped", reason: "already-charging" };
  const invoiceDraft = opts.invoiceDraft ?? isDraftInvoice(inv);
  const notify = (message: string, card: string | null, extra: Record<string, unknown> = {}) =>
    opts.recordEvent?.("invoice.autobill_failed", "recurring", {
      invoiceSourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      card,
      attempt,
      message,
      invoiceDraft,
      ...extra,
    });

  // Online payments turned off for this invoice (its settings panel): no card is charged for it either.
  const raw = inv.rawJson as Record<string, unknown> | null;
  if (raw && typeof raw === "object" && raw.onlinePaymentsEnabled === false)
    return { status: "skipped", reason: "online-off" };
  if (!stripe) {
    notify("Stripe isn't set up in Settings → Payments, so no card was charged.", null);
    return { status: "skipped", reason: "stripe-off" };
  }
  const card = getSavedCard(db, inv.clientSourceId);
  if (!card) {
    notify(
      "This client has no saved card or bank account yet. When they pay this invoice online, it's saved for next time, or use Request card details on the client's page to ask for one now.",
      null,
    );
    return { status: "skipped", reason: "no-card" };
  }
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : inv.amount;
  const amountMinor = parseMinor(outstanding ?? 0, 3);
  if (amountMinor <= 0) return { status: "skipped", reason: "nothing-due" };

  const label = cardLabel(card);
  const method = isBankMethodType(card.methodType) ? ("bank" as const) : ("card" as const);
  const currency = (inv.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
  // The Stripe account can't charge this currency (#461): don't try, and tell the owner why.
  const currencyProblem = stripeCurrencyProblem(db, stripe, currency);
  if (currencyProblem) {
    notify(currencyProblem, label);
    return { status: "skipped", reason: "currency-unsupported" };
  }
  // A balance Stripe can't charge without making a new fraction of credit (¥8,765.50, a pre-#459 ¥0.50,
  // ISK 99.50) is refused here, like Checkout and the portal (#508, #523): no card is charged, and the
  // owner settles the fraction with an exact payment.
  const balanceMinor = currencyMinor(outstanding ?? 0, currency);
  if (cardAmountProblem(balanceMinor, balanceMinor, currency)) {
    // A whole-unit fraction (¥8,765.50) is settled by charging the whole units first: a ¥0.50 payment
    // is refused while more is owed (#545). Below one step (KWD 0.005), recording it settles it.
    const { wholeMinor, fractionMinor } = splitCardStep(balanceMinor, currency);
    const next =
      wholeMinor > 0
        ? `Charge the whole ${wholeStepText(wholeMinor, currency)} to the card with Charge Card first, then record the ${formatCurrencyMinor(fractionMinor, currency)} ${currency} left as a payment.`
        : "Record the fraction as a payment, then charge the rest.";
    notify(
      `${label}: the ${formatCurrencyMinor(balanceMinor, currency)} ${currency} left on this invoice can't be charged to a card exactly (Stripe charges ${currency} in larger steps), so no card was charged. ${next}`,
      label,
    );
    return { status: "skipped", reason: "not-chargeable" };
  }
  // The balance in the currency's own decimals, rounded up to what Stripe can charge (KWD 24.695 →
  // 24.700), so the charge settles it; the extra fils are Card Rounding income (#523).
  const amount = formatCurrencyMinor(
    stripeCardCharge(currencyMinor(outstanding ?? 0, currency), 0, currency).chargeMinor,
    currency,
  );
  // Pending before the charge: Stripe's webhook can arrive before its answer to this request.
  setAutoBillState(db, invoiceSourceId, {
    status: "pending",
    card: label,
    method,
    attempt,
    paymentIntentId: null,
    message: undefined,
    customerId: card.customerId,
    stripeHasIt: false,
    replay: null,
  });
  const charge = () =>
    chargeSavedCardPatiently(stripe, {
      amount,
      currency,
      customerId: card.customerId,
      paymentMethodId: card.paymentMethodId,
      methodType: card.methodType,
      mandateId: card.mandateId,
      description: `Invoice ${inv.invoiceNumber ?? invoiceSourceId}`,
      idempotencyKey: autoBillIdempotencyKey(invoiceSourceId, attempt),
      metadata: {
        freshbos_kind: "autobill",
        invoice_source_id: invoiceSourceId,
        autobill_attempt: String(attempt),
        payment_method_type: card.methodType ?? "card",
        ...(opts.recurringProfileSourceId
          ? { recurring_profile_source_id: opts.recurringProfileSourceId }
          : {}),
      },
    });
  // Stripe may have charged the card even when its answer didn't arrive. Asking again with the same
  // idempotency key returns that charge (or makes it once), so a lost answer isn't taken for a decline.
  const result = await charge();
  if (result.outcome === "failed" && result.code === "network_error") {
    // Still no answer: the charge may have gone through. Keep the pay link off and let the owner check
    // Stripe; payment_intent.succeeded or payment_failed settles it when it arrives. Never retried
    // automatically, so it can't be charged twice.
    const message = `Stripe didn't answer, so it's not known yet whether ${method === "bank" ? "the account was debited" : "the card was charged"}. Freshbos is confirming it with Stripe; the invoice's pay link is off until then.`;
    setAutoBillState(db, invoiceSourceId, {
      status: "pending",
      stripeHasIt: result.stripeHasIt === true,
      replay: result.replay ?? null,
    });
    // Being confirmed, not declined (#659): the owner's email says so, and the client isn't emailed.
    notify(`${label}: ${message}`, label, { unknown: true, method });
    return { status: "failed", message, card: label };
  }
  if (result.outcome === "started") {
    setAutoBillState(db, invoiceSourceId, {
      status: "pending",
      card: label,
      method,
      attempt,
      paymentIntentId: result.paymentIntentId,
    });
    return { status: "charging", paymentIntentId: result.paymentIntentId, card: label };
  }
  const message =
    result.code === "authentication_required"
      ? "The client's bank wants them to confirm this payment themselves."
      : result.message.replace(/^Stripe: /, "").slice(0, 300);
  const next = recordAutoBillFailure(db, invoiceSourceId, {
    attempt,
    paymentIntentId: result.paymentIntentId,
    code: result.code,
    message,
    card: label,
    method,
    recordEvent: opts.recordEvent,
    invoiceDraft,
  });
  if (result.code === "mandate_missing")
    forgetMethodWithoutMandate(
      db,
      inv.clientSourceId,
      card.paymentMethodId,
      opts.recordEvent,
      "autobill",
    );
  return { status: "failed", message, card: label, retrying: next === "retrying" };
}
