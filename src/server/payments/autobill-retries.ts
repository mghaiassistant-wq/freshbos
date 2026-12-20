/**
 * Retrying failed automatic charges, as FreshBooks does
 * (https://support.freshbooks.com/hc/en-us/articles/115003957327): when an AutoPay charge fails the
 * client is emailed and the invoice goes into Retry; the same saved payment method is charged again
 * within 24 hours. If that fails too the invoice is declined and retries stop; the owner can then
 * use Retry payment on the invoice.
 *
 * Never charging twice:
 * - Each attempt is a row in autobill_retries (invoice, attempt), claimed ("running") before
 *   anything is sent to Stripe, so a retried alarm or a double-clicked Retry payment runs it once.
 * - Each attempt has its own Stripe idempotency key (saved-cards.ts autoBillIdempotencyKey).
 * - Before charging, the previous attempt's PaymentIntent is checked: if it went through (or is a
 *   bank debit still processing) nothing is charged; otherwise it is canceled, so it can never be paid
 *   later alongside the new charge.
 * - A Checkout the client opened for the invoice is checked too: one that completed (or a bank debit
 *   from it is clearing) stops the retry, and one still open is expired first.
 * - The invoice must still have something due when the attempt runs.
 */
import { and, asc, eq, lte } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { autobillRetries, clients, invoices } from "../../db/schema";
import { parseMinor } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import {
  cancelStripePaymentIntent,
  expireStripeCheckoutSession,
  getStripePaymentIntent,
} from "../stripe";
import type { StripeConfig } from "../stripe";
import { oneAtATime } from "./charge-lock";
import { settlePriorCheckout } from "./checkout-reconcile";
import {
  autoBillInvoice,
  autoBillStateOf,
  isSavedChargePending,
  setAutoBillState,
} from "./saved-cards";
import type { AutoBillResult } from "./saved-cards";
import { settleTypedCharge } from "./virtual-terminal";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type RetryDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  stripe: StripeConfig | null;
  recordEvent?: RecordEvent;
};

/** PaymentIntents that haven't taken money and won't on their own: canceled before a retry. */
const CANCELABLE = new Set(["requires_payment_method", "requires_confirmation", "requires_action"]);

/** Retries run per alarm; the rest wait for the next run, scheduled right away. */
const BATCH = 10;
/** An attempt still "running" after this long was cut off (the alarm died): it isn't run again. */
const STUCK_RUNNING_MS = 10 * 60 * 1000;

export type RetryOutcome =
  | { status: "charged"; result: AutoBillResult }
  | { status: "skipped"; reason: string };

/** When the next scheduled retry is due (epoch ms), or null. */
export function autoBillRetriesPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  const row = db
    .select({ dueAt: autobillRetries.dueAt })
    .from(autobillRetries)
    .where(eq(autobillRetries.status, "scheduled"))
    .orderBy(asc(autobillRetries.dueAt))
    .limit(1)
    .get();
  if (!row) return null;
  const at = Date.parse(row.dueAt);
  return Number.isFinite(at) ? Math.max(at, now) : now;
}

function finish(
  db: DatabaseClient,
  invoiceSourceId: string,
  attempt: number,
  status: "done" | "skipped",
  detail: string | null,
  paymentIntentId: string | null = null,
) {
  db.update(autobillRetries)
    .set({
      status,
      detail: detail?.slice(0, 300) ?? null,
      paymentIntentId,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.attempt, attempt),
      ),
    )
    .run();
}

/** Claims a scheduled attempt. False when another run already has it. */
function claim(db: DatabaseClient, invoiceSourceId: string, attempt: number): boolean {
  const res = db
    .update(autobillRetries)
    .set({ status: "running", updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.attempt, attempt),
        eq(autobillRetries.status, "scheduled"),
      ),
    )
    .run();
  return res.changes > 0;
}

/** Runs the retries that are due. Returns when to run next (epoch ms) or null. Never throws. */
export async function runAutoBillRetriesStep(
  deps: RetryDeps,
  opts: { now?: Date } = {},
): Promise<number | null> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    // Cut off mid-charge: the charge may have gone through, so it isn't made again.
    deps.db
      .update(autobillRetries)
      .set({
        status: "skipped",
        detail: "Interrupted while charging; not retried in case the charge went through.",
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(autobillRetries.status, "running"),
          lte(autobillRetries.updatedAt, new Date(now.getTime() - STUCK_RUNNING_MS).toISOString()),
        ),
      )
      .run();
    const due = deps.db
      .select()
      .from(autobillRetries)
      .where(and(eq(autobillRetries.status, "scheduled"), lte(autobillRetries.dueAt, nowIso)))
      .orderBy(asc(autobillRetries.dueAt))
      .limit(BATCH)
      .all();
    for (const row of due) {
      if (!claim(deps.db, row.invoiceSourceId, row.attempt)) continue;
      try {
        await runClaimedAttempt(deps, row.invoiceSourceId, row.attempt);
      } catch (err) {
        finish(
          deps.db,
          row.invoiceSourceId,
          row.attempt,
          "skipped",
          err instanceof Error ? err.message : String(err),
        );
        deps.recordEvent?.("invoice.autobill_retry_error", "autobill", {
          invoiceSourceId: row.invoiceSourceId,
          attempt: row.attempt,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
      }
    }
    return autoBillRetriesPendingAt(deps.db, now.getTime());
  } catch (err) {
    console.error("[Freshbos] Automatic payment retries failed", err);
    return null;
  }
}

/**
 * Retry payment, by hand (owners and admins): charges the saved method again now. Throws a message
 * for the person when the invoice can't be retried.
 */
export async function retryAutoBillNow(
  deps: RetryDeps,
  invoiceSourceId: string,
): Promise<RetryOutcome> {
  const inv = deps.db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) throw new RetryError(404, "Invoice not found");
  const state = autoBillStateOf(inv);
  if (!state || (state.status !== "failed" && state.status !== "retrying"))
    throw new RetryError(409, "This invoice has no failed automatic payment to retry.");
  const attempt = Math.max(1, state.attempt ?? 1) + 1;
  const nowIso = new Date().toISOString();
  // The scheduled retry, if there is one, is replaced by this one.
  deps.db
    .update(autobillRetries)
    .set({ status: "canceled", detail: "Replaced by Retry payment", updatedAt: nowIso })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.status, "scheduled"),
      ),
    )
    .run();
  const inserted = deps.db
    .insert(autobillRetries)
    .values({
      invoiceSourceId,
      attempt,
      dueAt: nowIso,
      status: "running",
      trigger: "manual",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .onConflictDoNothing()
    .run();
  if (inserted.changes === 0) {
    const existing = deps.db
      .select()
      .from(autobillRetries)
      .where(
        and(
          eq(autobillRetries.invoiceSourceId, invoiceSourceId),
          eq(autobillRetries.attempt, attempt),
        ),
      )
      .get();
    // This attempt never took the invoice's state past it, so no charge for it failed or went
    // through: a canceled scheduled row (just above) or a skipped one (Stripe wasn't set up, or an
    // earlier run stopped before charging) can be taken over, and so can one cut off while running.
    // Charging again under the same attempt reuses its Stripe idempotency key, so a charge that did
    // reach Stripe isn't made twice. Only an attempt running right now is refused.
    const stale = new Date(Date.now() - STUCK_RUNNING_MS).toISOString();
    const takeable =
      existing &&
      (existing.status === "canceled" ||
        existing.status === "skipped" ||
        (existing.status === "running" && existing.updatedAt <= stale));
    if (!existing || !takeable) throw new RetryError(409, "This payment is already being retried.");
    const res = deps.db
      .update(autobillRetries)
      .set({ status: "running", trigger: "manual", detail: null, updatedAt: nowIso })
      .where(
        and(
          eq(autobillRetries.invoiceSourceId, invoiceSourceId),
          eq(autobillRetries.attempt, attempt),
          eq(autobillRetries.status, existing.status),
          eq(autobillRetries.updatedAt, existing.updatedAt),
        ),
      )
      .run();
    if (res.changes === 0) throw new RetryError(409, "This payment is already being retried.");
  }
  try {
    return await runClaimedAttempt(deps, invoiceSourceId, attempt);
  } catch (err) {
    finish(
      deps.db,
      invoiceSourceId,
      attempt,
      "skipped",
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
}

export class RetryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * One claimed attempt: the checks that keep it from charging twice, then the charge. The invoice is
 * held throughout (./charge-lock.ts), so the client's portal, Checkout or staff's Charge Card can't
 * start a charge while this one awaits Stripe (#597).
 */
function runClaimedAttempt(
  deps: RetryDeps,
  invoiceSourceId: string,
  attempt: number,
): Promise<RetryOutcome> {
  return oneAtATime(deps.db, invoiceSourceId, () => runHeldAttempt(deps, invoiceSourceId, attempt));
}

async function runHeldAttempt(
  deps: RetryDeps,
  invoiceSourceId: string,
  attempt: number,
): Promise<RetryOutcome> {
  const { db, stripe } = deps;
  const skip = (reason: string): RetryOutcome => {
    finish(db, invoiceSourceId, attempt, "skipped", reason);
    return { status: "skipped", reason };
  };
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  // Archived invoices are still owed (#217) and keep being retried; deleted ones stop (#342).
  if (!inv || inv.visibilityState === 1) return skip("The invoice was deleted.");
  // A deleted client is charged nothing more, retries already scheduled included (#342).
  if (
    inv.clientSourceId &&
    db
      .select({ v: clients.visibilityState })
      .from(clients)
      .where(eq(clients.sourceId, inv.clientSourceId))
      .get()?.v === 1
  )
    return skip("The client was deleted.");
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : inv.amount;
  // In thousandths: a KWD 0.004 balance is still owed (#460).
  if (parseMinor(outstanding ?? 0, 3) <= 0) return skip("The invoice is paid.");
  const state = autoBillStateOf(inv);
  if (state?.status === "paid" || isSavedChargePending(inv))
    return skip("A payment for the invoice is already going through.");
  if (!stripe) return skip("Stripe isn't set up in Settings → Payments.");

  // A Checkout the client opened for this invoice.
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const checkoutId = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  if (checkoutId) {
    // One paid while its webhook was missed is recorded now (checkout-reconcile.ts).
    const recorder = {
      db: deps.db,
      sqlite: deps.sqlite,
      services: { recordEvent: deps.recordEvent ?? (() => {}) },
    };
    const settled = await settlePriorCheckout(recorder, stripe, checkoutId);
    if (settled.state === "recorded")
      return skip("The client paid online; the payment was recorded.");
    if (settled.state === "clearing")
      return skip("The client paid online; the payment is being recorded.");
    if (settled.state === "open") {
      // The client could pay it while the retry charges: close it first.
      await expireStripeCheckoutSession(stripe, checkoutId);
      const after = await settlePriorCheckout(recorder, stripe, checkoutId);
      if (after.state === "recorded")
        return skip("The client paid online; the payment was recorded.");
      if (after.state === "clearing")
        return skip("The client paid online; the payment is being recorded.");
    }
  }

  // A Charge Card PaymentIntent staff left open for a typed card: canceled, so it can't be paid too.
  const typed = await settleTypedCharge(
    { db, sqlite: deps.sqlite, recordEvent: deps.recordEvent ?? (() => {}), stripe },
    invoiceSourceId,
  );
  if (typed === "recorded")
    return skip("A card charged with Charge Card paid it; it was recorded.");
  if (typed === "clearing") return skip("A card charged with Charge Card is going through.");

  // The previous attempt's PaymentIntent: never let it go through alongside the new one.
  if (state?.paymentIntentId) {
    // Read first: Stripe lets a processing bank debit be canceled too, and that one may still clear.
    const current = await getStripePaymentIntent(stripe, state.paymentIntentId);
    let status = current?.status ?? "canceled";
    if (CANCELABLE.has(status)) {
      status = await cancelStripePaymentIntent(
        stripe,
        state.paymentIntentId,
        `freshbos-autobill-cancel-${state.paymentIntentId}`,
      );
    }
    if (status !== "canceled") {
      if (status === "succeeded" || status === "processing" || status === "requires_capture") {
        setAutoBillState(db, invoiceSourceId, {
          status: "pending",
          paymentIntentId: state.paymentIntentId,
        });
      }
      return skip(`The previous charge is ${status}, so it wasn't charged again.`);
    }
  }

  const result = await autoBillInvoice(db, stripe, invoiceSourceId, {
    attempt,
    recordEvent: deps.recordEvent,
  });
  finish(
    db,
    invoiceSourceId,
    attempt,
    "done",
    result.status === "failed" ? result.message : result.status,
    result.status === "charging" ? result.paymentIntentId : null,
  );
  return { status: "charged", result };
}
