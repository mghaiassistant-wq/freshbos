/**
 * Saved-method charges whose outcome Freshbos never heard (#659): Stripe didn't answer the charge
 * (staff, the portal or AutoPay were told it's "not known yet" whether it went through), and its
 * webhook never came, so the invoice would stay pending forever: no pay link, no Charge Card, no
 * Retry payment.
 *
 * The alarm looks at each one again after a while:
 * - No PaymentIntent known (the answer was lost): the customer's PaymentIntents around when it
 *   started are listed (List PaymentIntents: no Search lag, and every account has it), and the
 *   charge is found by its metadata (the request id, or AutoPay's invoice and attempt). Found, it is
 *   handled as its webhook would be: succeeded is recorded, a failure reopens the invoice,
 *   processing keeps waiting with its id. An attempt that never took money (requires_*) is canceled
 *   first, so it can't later.
 * - Not found: never cleared while Stripe may still be making it, that is when Stripe said so (409
 *   idempotency_key_in_use) or in its first ten minutes; after that the alarm clears it after an
 *   hour, telling the owner.
 * - A PaymentIntent known: it is read back, and settled the same way when its webhook was missed.
 *
 * Owners and admins can also do it now from Charge Card ("Check with Stripe"), after checking the
 * payment in Stripe: the same look; one not found after the first ten minutes is cleared.
 */
import { eq, sql } from "drizzle-orm";
import { invoices } from "../../db/schema";
import { isRecord } from "../app-helpers";
import type { IntentRecorder } from "../ops/stripe";
import { paymentIntentEvent } from "../ops/stripe";
import {
  cancelStripePaymentIntent,
  getStripePaymentIntentFull,
  listStripePaymentIntents,
  replayStripeCharge,
} from "../stripe";
import type { StripeConfig } from "../stripe";
import {
  autoBillStateOf,
  cardChargeStateOf,
  getSavedCard,
  setAutoBillState,
  setCardChargeState,
} from "./saved-cards";

/** First look at a charge left pending, if its webhook hasn't settled it by then. */
export const SAVED_CHARGE_FIRST_CHECK_MS = 15 * 60 * 1000;
/** Not found in Stripe this long after it started, the alarm takes it that Stripe never got it. */
export const SAVED_CHARGE_GIVE_UP_MS = 60 * 60 * 1000;
/**
 * Before this, a charge not found is never cleared, not even by Check with Stripe: Stripe may still
 * be making it (#659; Stripe answers 409 idempotency_key_in_use meanwhile).
 */
export const SAVED_CHARGE_CHECK_WINDOW_MS = 10 * 60 * 1000;
/** The window a lost charge is looked for in, around when it started. */
const LOOK_BEFORE_MS = 15 * 60 * 1000;
const LOOK_AFTER_MS = 5 * 60 * 1000;
/** Stripe keeps an idempotency key's answer this long; a replay after that would charge anew. */
const REPLAY_WITHIN_MS = 23 * 60 * 60 * 1000;
/** A charge still processing (a bank debit) is looked at again this often. */
const RECHECK_MS = 6 * 60 * 60 * 1000;
const BATCH = 10;

const PENDING = sql`(json_extract(${invoices.rawJson}, '$.card_charge.status') = 'pending' OR json_extract(${invoices.rawJson}, '$.autobill.status') = 'pending')`;

type Pending = {
  kind: "card_charge" | "autobill";
  startedAt: number;
  checkAt: number;
  paymentIntentId: string | null;
  /** The Stripe customer charged, to list their PaymentIntents. */
  customerId: string | null;
  /** Stripe said it was still making the charge: never cleared for not being found. */
  stripeHasIt: boolean;
  /** The charge request as sent, to ask again with its key (Stripe replays its answer). */
  replay: { key: string; body: string } | null;
};

function pendingOf(inv: { rawJson: unknown }): Pending | null {
  const card = cardChargeStateOf(inv);
  if (card?.status === "pending") {
    const startedAt = Date.parse(card.at) || 0;
    const raw = card as unknown as { checkAt?: number };
    return {
      kind: "card_charge",
      startedAt,
      checkAt: raw.checkAt ?? startedAt + SAVED_CHARGE_FIRST_CHECK_MS,
      paymentIntentId: card.paymentIntentId,
      customerId: card.customerId ?? null,
      stripeHasIt: card.stripeHasIt === true,
      replay: card.replay ?? null,
    };
  }
  const auto = autoBillStateOf(inv);
  if (auto?.status === "pending") {
    const startedAt = Date.parse(auto.at) || 0;
    const raw = auto as unknown as { checkAt?: number };
    return {
      kind: "autobill",
      startedAt,
      checkAt: raw.checkAt ?? startedAt + SAVED_CHARGE_FIRST_CHECK_MS,
      paymentIntentId: auto.paymentIntentId ?? null,
      customerId: auto.customerId ?? null,
      stripeHasIt: auto.stripeHasIt === true,
      replay: auto.replay ?? null,
    };
  }
  return null;
}

/** When the next pending saved charge is due a look (epoch ms), or null. */
export function savedChargesPendingAt(db: IntentRecorder["db"], now = Date.now()): number | null {
  const rows = db.select({ rawJson: invoices.rawJson }).from(invoices).where(PENDING).all();
  let next: number | null = null;
  for (const row of rows) {
    const p = pendingOf(row);
    if (p) next = next === null ? p.checkAt : Math.min(next, p.checkAt);
  }
  return next === null ? null : Math.max(next, now);
}

/** Alarm step: settles the pending saved charges that are due. Returns when to run next. Never throws. */
export async function runSavedChargeReconcileStep(
  deps: IntentRecorder & { stripe: StripeConfig | null },
  opts: { now?: number } = {},
): Promise<number | null> {
  const { db, stripe } = deps;
  if (!stripe) return null;
  const now = opts.now ?? Date.now();
  try {
    const rows = db
      .select({ sourceId: invoices.sourceId, rawJson: invoices.rawJson })
      .from(invoices)
      .where(PENDING)
      .all();
    const due = rows.filter((r) => (pendingOf(r)?.checkAt ?? Infinity) <= now).slice(0, BATCH);
    for (const row of due) {
      try {
        await reconcileSavedCharge(deps, stripe, row.sourceId, { now });
      } catch (err) {
        // Stripe couldn't be asked: look again later.
        later(db, row.sourceId, now + SAVED_CHARGE_FIRST_CHECK_MS);
        deps.services.recordEvent("invoice.saved_charge_reconcile_failed", "stripe-reconcile", {
          invoiceSourceId: row.sourceId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
      }
    }
    return savedChargesPendingAt(db, now);
  } catch (err) {
    console.error("[Freshbos] Checking saved-method charges failed", err);
    return null;
  }
}

export type SavedChargeOutcome =
  /** Nothing pending on the invoice. */
  | "none"
  /** It went through: recorded now (or before). */
  | "recorded"
  /** Still going through (a bank debit): it stays pending. */
  | "processing"
  /** It didn't take money (declined, canceled, or Stripe never got it): the invoice can be paid. */
  | "cleared"
  /** Not known yet (Stripe's search may not show it yet): looked at again later. */
  | "waiting";

/**
 * Looks at the invoice's pending saved charge in Stripe and settles it. `force` (an owner who
 * checked Stripe): a charge Stripe has no record of is cleared now rather than after an hour.
 */
export async function reconcileSavedCharge(
  deps: IntentRecorder,
  stripe: StripeConfig,
  invoiceSourceId: string,
  opts: { now?: number; force?: boolean } = {},
): Promise<SavedChargeOutcome> {
  const { db } = deps;
  const now = opts.now ?? Date.now();
  const load = () => db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const inv = load();
  const pending = inv ? pendingOf(inv) : null;
  if (!inv || !pending) return "none";

  let intent: Record<string, any> | null = null;
  if (pending.paymentIntentId) {
    intent = await getStripePaymentIntentFull(stripe, pending.paymentIntentId);
  } else {
    // The customer's PaymentIntents around when it started (List: no Search lag, any country).
    const customerId =
      pending.customerId ?? getSavedCard(db, inv.clientSourceId)?.customerId ?? null;
    const found = customerId
      ? await listStripePaymentIntents(stripe, {
          customerId,
          createdFrom: pending.startedAt - LOOK_BEFORE_MS,
          // Ends soon after it started, not now: newer charges of the customer can't crowd it out
          // of the list (#659).
          createdTo: pending.startedAt + LOOK_AFTER_MS,
        })
      : [];
    // The most advanced attempt: one that took money wins over one that didn't.
    const rank = (s: string) =>
      s === "succeeded" ? 3 : s === "processing" || s === "requires_capture" ? 2 : 1;
    intent =
      found
        .filter((pi) => isThisCharge(inv, pending, pi))
        .sort((a, b) => rank(String(b.status)) - rank(String(a.status)))[0] ?? null;
    if (intent?.id)
      intent = (await getStripePaymentIntentFull(stripe, String(intent.id))) ?? intent;
  }

  // Not found by listing, but the request is known: asked again with the same key, Stripe answers
  // with what it did with it (its stored answer, an error included) (#659).
  if (!intent && pending.replay && now - pending.startedAt < REPLAY_WITHIN_MS) {
    const answer = await replayStripeCharge(stripe, pending.replay);
    if (answer.kind === "intent")
      intent = await getStripePaymentIntentFull(stripe, answer.paymentIntentId);
    else if (answer.kind === "no_charge") {
      // The key's answer was an error with no PaymentIntent: nothing was charged.
      release(
        deps,
        inv.sourceId,
        pending,
        "Stripe didn't make this charge, so nothing was charged.",
      );
      return "cleared";
    } else {
      later(db, invoiceSourceId, now + SAVED_CHARGE_FIRST_CHECK_MS);
      return "waiting";
    }
  }

  if (!intent) {
    // Not found is only "never made" once Stripe can't still be making it (#659): never when
    // Stripe said it was (409; a day later its key has expired, and the list shows anything it
    // made), never in its first minutes, and for the alarm only after an hour.
    const age = now - pending.startedAt;
    if (
      (pending.stripeHasIt && age < 24 * 60 * 60 * 1000) ||
      age < SAVED_CHARGE_CHECK_WINDOW_MS ||
      (!opts.force && age < SAVED_CHARGE_GIVE_UP_MS)
    ) {
      later(db, invoiceSourceId, now + SAVED_CHARGE_FIRST_CHECK_MS);
      return "waiting";
    }
    // Stripe never got it: nothing was charged.
    release(
      deps,
      inv.sourceId,
      pending,
      "Stripe has no record of this charge, so nothing was charged.",
    );
    return "cleared";
  }

  let status = String(intent.status ?? "");
  if (
    status === "requires_payment_method" ||
    status === "requires_confirmation" ||
    status === "requires_action"
  ) {
    // Never took money: canceled so it can't later, then the invoice reopens.
    status = await cancelStripePaymentIntent(
      stripe,
      String(intent.id),
      `freshbos-reconcile-cancel-${intent.id}`,
    );
    intent = { ...intent, status };
  }
  if (status === "succeeded") {
    await paymentIntentEvent(deps, stripe, "payment_intent.succeeded", "", intent);
    // Recorded now, or before: whatever is left pending for it is done with.
    const after = load();
    const left = after ? pendingOf(after) : null;
    if (left && left.kind === pending.kind && !left.paymentIntentId)
      release(deps, inv.sourceId, pending, null);
    return "recorded";
  }
  if (status === "processing" || status === "requires_capture") {
    keepWaiting(db, inv.sourceId, pending, String(intent.id), now + RECHECK_MS);
    return "processing";
  }
  // Canceled, or failed: the invoice reopens (AutoPay's rules: retry, or declined).
  if (
    pending.kind === "autobill" &&
    isRecord(intent.metadata) &&
    intent.metadata.freshbos_kind === "autobill"
  ) {
    await paymentIntentEvent(deps, stripe, "payment_intent.payment_failed", "", {
      ...intent,
      last_payment_error: intent.last_payment_error ?? { message: "The payment was canceled" },
    });
  }
  const after = load();
  if (after && pendingOf(after))
    release(deps, inv.sourceId, pending, "The charge didn't go through.");
  return "cleared";
}

/** Whether a PaymentIntent is the pending charge: its request id, or AutoPay's invoice and attempt. */
function isThisCharge(
  inv: { sourceId: string; rawJson: unknown },
  pending: Pending,
  pi: Record<string, any>,
): boolean {
  const meta = isRecord(pi.metadata) ? pi.metadata : {};
  if (pending.kind === "card_charge") {
    const state = cardChargeStateOf(inv)!;
    if (meta.request_id !== state.requestId) return false;
    // This invoice's charge, not another's with the same request id (#659): named in its metadata,
    // or listed among a portal charge's invoices ("amount:sourceId").
    if (meta.invoice_source_id === inv.sourceId) return true;
    return Object.entries(meta).some(
      ([k, v]) => /^inv_\d+$/.test(k) && String(v).split(":").pop() === inv.sourceId,
    );
  }
  const attempt = Math.max(1, autoBillStateOf(inv)?.attempt ?? 1);
  return (
    meta.freshbos_kind === "autobill" &&
    meta.invoice_source_id === inv.sourceId &&
    String(meta.autobill_attempt ?? "1") === String(attempt)
  );
}

/** Looked at again at `at`. */
function later(db: IntentRecorder["db"], invoiceSourceId: string, at: number) {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  const key = cardChargeStateOf(inv)?.status === "pending" ? "card_charge" : "autobill";
  if (!isRecord(raw[key])) return;
  raw[key] = { ...(raw[key] as Record<string, unknown>), checkAt: at };
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

function keepWaiting(
  db: IntentRecorder["db"],
  invoiceSourceId: string,
  pending: Pending,
  paymentIntentId: string,
  at: number,
) {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  const key = pending.kind;
  if (!isRecord(raw[key])) return;
  raw[key] = { ...(raw[key] as Record<string, unknown>), paymentIntentId, checkAt: at };
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

function release(
  deps: IntentRecorder,
  invoiceSourceId: string,
  pending: Pending,
  message: string | null,
) {
  const inv = deps.db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const method =
    (inv &&
      (pending.kind === "card_charge"
        ? cardChargeStateOf(inv)?.method
        : autoBillStateOf(inv)?.method)) ||
    "card";
  if (pending.kind === "card_charge") setCardChargeState(deps.db, invoiceSourceId, null);
  else
    setAutoBillState(deps.db, invoiceSourceId, {
      status: "failed",
      paymentIntentId: null,
      message: message ?? "The charge didn't go through.",
    });
  if (message)
    deps.services.recordEvent("invoice.saved_charge_cleared", "stripe-reconcile", {
      invoiceSourceId,
      kind: pending.kind,
      method,
      invoiceNumber: inv?.invoiceNumber ?? null,
      message,
      // One email per pending charge cleared.
      at: new Date(pending.startedAt).toISOString(),
    });
}
