/**
 * Stripe Checkouts whose webhook never arrived (or hasn't yet).
 *
 * An invoice remembers the Checkout started for it (`raw_json.stripe_checkout`), so a second click
 * reuses it and a second payment can't start while one is going through. Payments are recorded from
 * the `checkout.session.completed` webhook; when that webhook is missed (a wrong signing secret, the
 * endpoint down, `stripe listen` stopped in development), the invoice would wait forever. So:
 *
 * - Before starting a new payment, the remembered Checkout is read from Stripe. Paid: its payment is
 *   recorded now, exactly as the webhook would have recorded it. Expired or failed: it no longer
 *   holds the invoice. Only a bank debit still clearing does.
 * - The Durable Object alarm does the same for every remembered Checkout without a recorded payment:
 *   an hour after it started, then when Stripe expires it (24 hours by default). Expired ones are
 *   forgotten.
 *
 * Recording is once-only either way: the webhook and this path share recordCheckoutSession and its
 * `session:<id>` marker, written in the same transaction as the payment.
 */
import { eq, sql } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { invoices } from "../../db/schema";
import { isRecord, stringOrNull } from "../app-helpers";
import { recordCheckoutSession } from "../ops/stripe";
import type { CheckoutRecorder } from "../ops/stripe";
import { getStripeCheckoutSession } from "../stripe";
import type { StripeCheckoutSessionState, StripeConfig } from "../stripe";

/** First look at a new Checkout's state, if its webhook hasn't recorded it by then. */
export const FIRST_CHECK_MS = 60 * 60 * 1000;
/** A bank debit from a completed Checkout is looked at again this often until it clears or fails. */
const CLEARING_CHECK_MS = 6 * 60 * 60 * 1000;
/** After Stripe couldn't be reached. */
const RETRY_CHECK_MS = 60 * 60 * 1000;
/** Checkouts looked at per alarm run; the rest wait for the next run, scheduled right away. */
const BATCH = 10;

export function isCheckoutRecorded(sqlite: SqliteDatabase, sessionId: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(`session:${sessionId}`),
  );
}

export type PriorCheckout =
  /** Nothing holds the invoice: no such session, already recorded, expired, or its bank debit failed. */
  | { state: "none"; session: StripeCheckoutSessionState | null }
  /** Still open: it can be reused, or must be expired before another is started. */
  | { state: "open"; session: StripeCheckoutSessionState }
  /** Completed, and its bank debit is still clearing: no second payment until it settles. */
  | { state: "clearing"; session: StripeCheckoutSessionState }
  /** It was paid but not recorded (the webhook was missed): its payment has just been recorded. */
  | { state: "recorded"; session: StripeCheckoutSessionState };

/**
 * Reads a Checkout remembered on an invoice and settles it: a paid one is recorded now. Throws when
 * Stripe can't be reached.
 */
export async function settlePriorCheckout(
  ctx: CheckoutRecorder,
  stripe: StripeConfig,
  sessionId: string,
): Promise<PriorCheckout> {
  if (isCheckoutRecorded(ctx.sqlite, sessionId)) return { state: "none", session: null };
  const session = await getStripeCheckoutSession(stripe, sessionId);
  if (!session) return { state: "none", session: null };
  if (session.status === "complete" && session.paymentStatus === "paid") {
    await recordCheckoutSession(ctx, stripe, session.session, {
      id: null,
      type: "checkout.session.reconciled",
    });
    // Recorded now, or by the webhook while Stripe answered. Anything else (a session this app didn't
    // make) keeps holding the invoice rather than risk a second payment.
    if (isCheckoutRecorded(ctx.sqlite, sessionId)) {
      ctx.services.recordEvent("stripe.checkout_reconciled", "stripe-reconcile", {
        checkoutSessionId: sessionId,
      });
      return { state: "recorded", session };
    }
    return { state: "clearing", session };
  }
  // A bank debit that failed goes back to requires_payment_method (or canceled): the client may try again.
  const failed =
    session.paymentStatus !== "paid" &&
    (session.paymentIntentStatus === "requires_payment_method" ||
      session.paymentIntentStatus === "canceled");
  if (session.status === "complete" && !failed) return { state: "clearing", session };
  if (session.status === "open") return { state: "open", session };
  return { state: "none", session };
}

/** The `stripe_checkout` to remember on an invoice for a new session, with when to look at it. */
export function rememberedCheckout<T extends Record<string, unknown>>(
  fields: T,
  now = Date.now(),
): T & { check_at: number } {
  return { ...fields, check_at: now + FIRST_CHECK_MS };
}

const SESSION_ID = sql<string>`json_extract(${invoices.rawJson}, '$.stripe_checkout.id')`;
const CHECK_AT = sql<
  number | null
>`json_extract(${invoices.rawJson}, '$.stripe_checkout.check_at')`;
const UNRECORDED = sql`${SESSION_ID} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM stripe_events e WHERE e.id = 'session:' || ${SESSION_ID})`;

/** When a remembered Checkout without a recorded payment is next due a look (epoch ms), or null. */
export function checkoutReconcilePendingAt(db: DatabaseClient, now = Date.now()): number | null {
  const row = db
    .select({ at: sql<number | null>`MIN(COALESCE(${CHECK_AT}, 0))` })
    .from(invoices)
    .where(UNRECORDED)
    .get();
  if (!row || row.at === null || row.at === undefined) return null;
  return Math.max(Number(row.at), now);
}

/** Changes the invoice's remembered Checkout, if it is still `sessionId`; null forgets it. */
function updateRemembered(
  db: DatabaseClient,
  invoiceSourceId: string,
  sessionId: string,
  patch: Record<string, unknown> | null,
) {
  const row = db
    .select({ rawJson: invoices.rawJson })
    .from(invoices)
    .where(eq(invoices.sourceId, invoiceSourceId))
    .get();
  const raw = isRecord(row?.rawJson) ? row.rawJson : {};
  const current = isRecord(raw.stripe_checkout) ? raw.stripe_checkout : null;
  if (!current || stringOrNull(current.id) !== sessionId) return;
  const { stripe_checkout: _old, ...rest } = raw;
  db.update(invoices)
    .set({ rawJson: patch ? { ...rest, stripe_checkout: { ...current, ...patch } } : rest })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();
}

export type ReconcileDeps = CheckoutRecorder & { stripe: StripeConfig | null };

/**
 * Alarm step: looks at the remembered Checkouts that are due, records the paid ones and forgets the
 * expired ones. Returns when to run next (epoch ms) or null. Never throws.
 */
export async function runCheckoutReconcileStep(
  deps: ReconcileDeps,
  opts: { now?: number } = {},
): Promise<number | null> {
  const { db, stripe } = deps;
  if (!stripe) return null;
  const now = opts.now ?? Date.now();
  try {
    const due = db
      .select({ sourceId: invoices.sourceId, sessionId: SESSION_ID })
      .from(invoices)
      .where(sql`${UNRECORDED} AND COALESCE(${CHECK_AT}, 0) <= ${now}`)
      .orderBy(sql`COALESCE(${CHECK_AT}, 0)`)
      .limit(BATCH * 4)
      .all();
    // A portal payment of several invoices is one session: look at it once.
    const bySession = new Map<string, string[]>();
    for (const row of due) {
      if (!row.sessionId) continue;
      if (!bySession.has(row.sessionId) && bySession.size >= BATCH) break;
      bySession.set(row.sessionId, [...(bySession.get(row.sessionId) ?? []), row.sourceId]);
    }
    for (const [sessionId, invoiceIds] of bySession) {
      let next: Record<string, unknown> | null;
      try {
        const prior = await settlePriorCheckout(deps, stripe, sessionId);
        if (prior.state === "recorded") continue;
        if (prior.state === "open") {
          const expires = prior.session.expiresAt ? prior.session.expiresAt * 1000 : 0;
          // Look again just after Stripe expires it; it may be paid until then.
          next = { check_at: Math.max(now + RETRY_CHECK_MS, expires + 60_000) };
        } else if (prior.state === "clearing") {
          next = { check_at: now + CLEARING_CHECK_MS };
        } else {
          next = null;
        }
      } catch (err) {
        deps.services.recordEvent("stripe.checkout_reconcile_failed", "stripe-reconcile", {
          checkoutSessionId: sessionId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        next = { check_at: now + RETRY_CHECK_MS };
      }
      for (const id of invoiceIds) updateRemembered(db, id, sessionId, next);
    }
    return checkoutReconcilePendingAt(db, now);
  } catch (err) {
    console.error("[Freshbos] Reconciling Stripe Checkouts failed", err);
    return null;
  }
}

/** An invoice view asks Stripe about its Checkout at most this often. */
const VIEW_CHECK_MS = 60 * 1000;

/**
 * Called when a client opens an invoice (back from Checkout's success page, #830): a paid Checkout
 * whose webhook hasn't arrived (it may never, in development with one `stripe listen`) is recorded
 * now, so the page shows the payment. At most once a minute per session; never throws.
 */
export async function healStripeCheckoutOnView(
  ctx: CheckoutRecorder,
  stripe: StripeConfig | null,
  invoiceSourceId: string,
  now = Date.now(),
): Promise<void> {
  if (!stripe) return;
  try {
    const row = ctx.db
      .select({ rawJson: invoices.rawJson })
      .from(invoices)
      .where(eq(invoices.sourceId, invoiceSourceId))
      .get();
    const raw = isRecord(row?.rawJson) ? row.rawJson : {};
    const current = isRecord(raw.stripe_checkout) ? raw.stripe_checkout : null;
    const sessionId = current ? stringOrNull(current.id) : null;
    if (!current || !sessionId || isCheckoutRecorded(ctx.sqlite, sessionId)) return;
    if (Number(current.viewed_check_at ?? 0) > now - VIEW_CHECK_MS) return;
    updateRemembered(ctx.db, invoiceSourceId, sessionId, { viewed_check_at: now });
    await settlePriorCheckout(ctx, stripe, sessionId);
  } catch (err) {
    console.error("[Freshbos] Checking a Stripe Checkout on an invoice view failed", err);
  }
}
