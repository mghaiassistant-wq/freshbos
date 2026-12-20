/**
 * Stripe's processing fee on online payments (#447), so Online Payments shows Fee and Net for Stripe
 * as it does for PayPal (FreshBooks shows the processing fee and net of each online payment:
 * https://support.freshbooks.com/hc/en-us/articles/29437545494541).
 *
 * The fee is on the charge's balance transaction. A payment is recorded first (from the webhook, the
 * Checkout reconcile or Charge Card), with its fee empty; then:
 *
 * - The Durable Object alarm reads the PaymentIntent with `latest_charge.balance_transaction`
 *   expanded and fills the fee and net. This is also the backfill: every Stripe payment Freshbos
 *   recorded in the last 90 days without a fee is looked at, a few per alarm run.
 * - `charge.updated` (sent when Stripe attaches the balance transaction to a charge) fills it too.
 *
 * Only empty fees are filled (`fee_amount IS NULL`), so a repeated event or run changes nothing, and
 * a fee already set (by hand, or by an import) is never overwritten.
 *
 * Currency (#476): the balance transaction is in the Stripe account's settlement currency. When that
 * differs from the payment's currency (a EUR charge on a USD account), Stripe converted the charge at
 * the balance transaction's `exchange_rate` (charge amount × exchange_rate = settlement amount:
 * https://docs.stripe.com/api/balance_transactions/object#balance_transaction_object-exchange_rate).
 * The fee is converted back into the payment's currency (`fee / exchange_rate`, rounded to the
 * currency) and filled, marked `status: "converted"`; Stripe's own figures in the settlement currency
 * (fee, net, currency, exchange_rate) are kept in the order's raw JSON (`stripe_fee`), and Online
 * Payments shows the converted fee as approximate, with Stripe's figures. Payments #473 left
 * unfilled for this reason (`status: "other_currency"`, no exchange rate kept) are read again by the
 * alarm step. When no rate can be found the fee stays empty rather than in the wrong currency.
 */
import { and, eq, isNull, like, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { onlinePaymentOrders } from "../../db/schema";
import {
  currencyMinor,
  formatCurrencyMinor,
  minorStep,
  roundMinorToCurrency,
} from "../../shared/money";
import { isRecord } from "../app-helpers";
import {
  fromStripeAmount,
  getStripeBalanceTransaction,
  toStripeAmount,
  getStripePaymentIntentFee,
  parseBalanceTransaction,
} from "../stripe";
import type { StripeBalanceTransaction, StripeConfig } from "../stripe";

/** Payments recorded this long ago or less are looked at; older ones are left alone. */
export const FEE_LOOKBACK_DAYS = 90;
/** PaymentIntents looked at per alarm run; the rest wait for the next run. */
const BATCH = 10;
/** Between batches of the backfill, so Stripe isn't asked in a burst. */
const BATCH_GAP_MS = 5_000;
/** When to look again after Stripe had no balance transaction yet, or couldn't be reached. */
const RETRY_AFTER_MS = [
  10 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  72 * 60 * 60 * 1000,
];

type OrderRow = typeof onlinePaymentOrders.$inferSelect;

const STATUS = sql`json_extract(${onlinePaymentOrders.rawJson}, '$.stripe_fee.status')`;
/** Set (possibly to null) on rows looked at since #476; #473's "other_currency" rows lack it. */
const RATE_TYPE = sql`json_type(${onlinePaymentOrders.rawJson}, '$.stripe_fee.exchange_rate')`;
const NEXT_AT = sql<
  number | null
>`json_extract(${onlinePaymentOrders.rawJson}, '$.stripe_fee.next_at')`;

/** Orders Freshbos recorded for a Stripe PaymentIntent (not imported ones) that have no fee yet. */
function missingFee(cutoffDate: string) {
  return and(
    eq(onlinePaymentOrders.gateway, "Stripe"),
    isNull(onlinePaymentOrders.feeAmount),
    like(onlinePaymentOrders.sourceId, "stripe-%"),
    like(onlinePaymentOrders.chargeId, "pi_%"),
    sql`${onlinePaymentOrders.transactionDate} >= ${cutoffDate}`,
    // Not looked at yet, or settled in another currency before the fee was converted (#476).
    sql`(${STATUS} IS NULL OR (${STATUS} = 'other_currency' AND ${RATE_TYPE} IS NULL))`,
  );
}

function cutoff(now: number): string {
  return new Date(now - FEE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function ordersOf(db: DatabaseClient, paymentIntentId: string): OrderRow[] {
  return db
    .select()
    .from(onlinePaymentOrders)
    .where(
      and(
        eq(onlinePaymentOrders.gateway, "Stripe"),
        eq(onlinePaymentOrders.chargeId, paymentIntentId),
        like(onlinePaymentOrders.sourceId, "stripe-%"),
      ),
    )
    .orderBy(onlinePaymentOrders.id)
    .all();
}

function rawOf(order: OrderRow): Record<string, unknown> {
  return isRecord(order.rawJson) ? order.rawJson : {};
}

/**
 * Splits `total` across `weights` in proportion, rounded as by hand (largest remainder, #834): each
 * part rounded down, then the units left over go to the parts that lost the most, ties to the larger
 * weight: 5.2475 + 6.3825 is 5.25 + 6.38, not 5.24 + 6.39.
 */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const exact = weights.map((w) => (total * w) / sum);
  const shares = exact.map((x) => Math.floor(x));
  let left = total - shares.reduce((s, v) => s + v, 0);
  const order = weights
    .map((_, i) => i)
    .sort((a, b) => exact[b] - shares[b] - (exact[a] - shares[a]) || weights[b] - weights[a]);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) shares[order[k]] += 1;
  return shares;
}

/**
 * Fills the fee and net of a PaymentIntent's orders from its charge's balance transaction. One
 * charge that paid several invoices (a client portal payment) has its fee split across them in
 * proportion to their amounts. Returns how many orders got a fee.
 */
export function applyStripeBalanceTransaction(
  db: DatabaseClient,
  paymentIntentId: string,
  bt: StripeBalanceTransaction,
): number {
  const orders = ordersOf(db, paymentIntentId);
  const pending = orders.filter((o) => o.feeAmount === null || o.feeAmount === undefined);
  if (pending.length === 0) return 0;
  const currency = (pending[0].currencyCode ?? "").toUpperCase();
  const amounts = orders.map((o) => currencyMinor(o.amount, currency));
  const rate = bt.currency === currency ? null : settlementRate(bt, amounts, currency);
  const stripeFigures = {
    balance_transaction: bt.id,
    currency: bt.currency,
    fee: bt.fee,
    net: bt.net,
    ...(bt.currency === currency ? {} : { exchange_rate: rate, units: "stripe" }),
  };
  if (bt.currency !== currency && rate === null) {
    // Settled in another currency and no rate to convert with: keep Stripe's figures, fill nothing.
    for (const o of pending)
      db.update(onlinePaymentOrders)
        .set({
          rawJson: { ...rawOf(o), stripe_fee: { status: "other_currency", ...stripeFigures } },
        })
        .where(and(eq(onlinePaymentOrders.id, o.id), isNull(onlinePaymentOrders.feeAmount)))
        .run();
    return 0;
  }
  // Stripe's exchange_rate maps Stripe integer amounts (charge currency) to Stripe integer amounts
  // (settlement currency): 101,884 JPY × 0.891506 = 90,830 CAD cents. So the fee in the charge's
  // Stripe units is `fee / rate`, read back with the charge currency's Stripe exponent. (Dividing the
  // fee in major units by the rate made a JPY fee on a CAD account about 100× too small.)
  const feeMinor =
    rate === null
      ? // UGX and other whole-unit currencies Stripe counts in hundredths: whole units only (#704).
        roundMinorToCurrency(currencyMinor(fromStripeAmount(bt.fee, currency), currency), currency)
      : roundMinorToCurrency(
          currencyMinor(fromStripeAmount(Math.round(bt.fee / rate), currency), currency),
          currency,
        );
  const status = rate === null ? "filled" : "converted";
  // The fee is shared by every order of the charge; those with a fee already keep theirs. Shared in
  // the currency's smallest steps, so a JPY or UGX share is never a fraction.
  const step = minorStep(currency);
  const shares = allocate(feeMinor / step, amounts).map((v) => v * step);
  let filled = 0;
  orders.forEach((o, i) => {
    if (o.feeAmount !== null && o.feeAmount !== undefined) return;
    const fee = shares[i];
    db.update(onlinePaymentOrders)
      .set({
        feeAmount: formatCurrencyMinor(fee, currency),
        netAmount: formatCurrencyMinor(amounts[i] - fee, currency),
        rawJson: { ...rawOf(o), stripe_fee: { status, ...stripeFigures } },
      })
      .where(and(eq(onlinePaymentOrders.id, o.id), isNull(onlinePaymentOrders.feeAmount)))
      .run();
    filled += 1;
  });
  return filled;
}

/**
 * The rate from the payment's currency to the settlement currency, in Stripe's convention (Stripe
 * integer amount of the charge × rate = Stripe integer amount settled): the balance transaction's
 * `exchange_rate`, or (should Stripe leave it out) its amount over the charge's Stripe amount. Null
 * when neither is known.
 */
function settlementRate(
  bt: StripeBalanceTransaction,
  amountsMinor: number[],
  currency: string,
): number | null {
  if (bt.exchangeRate) return bt.exchangeRate;
  const gross = toStripeAmount(
    formatCurrencyMinor(
      amountsMinor.reduce((s, v) => s + v, 0),
      currency,
    ),
    currency,
  );
  return gross > 0 && bt.amount > 0 ? bt.amount / gross : null;
}

/**
 * Fees converted before the rate was read in Stripe's units were wrong whenever the two currencies
 * have different Stripe exponents (a JPY charge on a CAD account was ~100× too small). Stripe's
 * figures are kept on the order, so they are worked out again from them, with no call to Stripe.
 * Marked `units: "stripe"` once done, so each is redone once. Returns how many orders changed.
 */
export function repairConvertedStripeFees(db: DatabaseClient): number {
  const rows = db
    .select()
    .from(onlinePaymentOrders)
    .where(
      and(
        eq(onlinePaymentOrders.gateway, "Stripe"),
        like(onlinePaymentOrders.chargeId, "pi_%"),
        sql`${STATUS} = 'converted'`,
        sql`json_extract(${onlinePaymentOrders.rawJson}, '$.stripe_fee.units') IS NULL`,
      ),
    )
    .all();
  let changed = 0;
  for (const pi of new Set(rows.map((r) => r.chargeId!))) {
    const mine = rows.filter((r) => r.chargeId === pi);
    const sf = rawOf(mine[0]).stripe_fee as Record<string, unknown>;
    const rate = Number(sf.exchange_rate);
    const fee = Number(sf.fee);
    if (!(rate > 0) || !Number.isFinite(fee) || typeof sf.currency !== "string") continue;
    const before = new Map(mine.map((r) => [r.id, r.feeAmount]));
    for (const r of mine)
      db.update(onlinePaymentOrders)
        .set({ feeAmount: null, netAmount: null })
        .where(eq(onlinePaymentOrders.id, r.id))
        .run();
    applyStripeBalanceTransaction(db, pi, {
      id: String(sf.balance_transaction ?? ""),
      currency: sf.currency.toUpperCase(),
      amount: 0,
      fee,
      net: Number(sf.net) || 0,
      exchangeRate: rate,
    });
    for (const r of mine) {
      const now = db
        .select({ fee: onlinePaymentOrders.feeAmount })
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.id, r.id))
        .get();
      if (now?.fee !== before.get(r.id)) changed += 1;
    }
  }
  return changed;
}

/**
 * Fees of one charge shared by several invoices that were split into fractions of a whole-unit
 * currency (¥679.13 + ¥29.87) by versions before the split was made in the currency's steps (#765):
 * split again in whole units, the remainder on the largest, and each fee expense made from the old
 * figure (still unchanged by the owner) is corrected too. Returns how many orders changed.
 */
export function repairFractionalFeeSplits(
  db: DatabaseClient,
  updateExpenseAmount: (expenseSourceId: string, amount: string, was: string) => void,
): number {
  const rows = db
    .select()
    .from(onlinePaymentOrders)
    .where(
      and(
        eq(onlinePaymentOrders.gateway, "Stripe"),
        sql`${onlinePaymentOrders.feeAmount} IS NOT NULL`,
      ),
    )
    .all()
    .filter((r) => {
      const step = minorStep(r.currencyCode);
      return step > 1 && currencyMinor(r.feeAmount!, r.currencyCode) % step !== 0;
    });
  let changed = 0;
  for (const pi of new Set(rows.map((r) => r.chargeId).filter(Boolean) as string[])) {
    const mine = ordersOf(db, pi);
    const currency = (mine[0]?.currencyCode ?? "").toUpperCase();
    if (!currency || mine.some((o) => o.feeAmount === null || o.feeAmount === undefined)) continue;
    const step = minorStep(currency);
    const amounts = mine.map((o) => currencyMinor(o.amount, currency));
    const total = roundMinorToCurrency(
      mine.reduce((sum, o) => sum + currencyMinor(o.feeAmount!, currency), 0),
      currency,
    );
    const shares = allocate(total / step, amounts).map((v) => v * step);
    mine.forEach((o, i) => {
      const was = o.feeAmount!;
      const fee = formatCurrencyMinor(shares[i], currency);
      if (currencyMinor(was, currency) === shares[i]) return;
      db.update(onlinePaymentOrders)
        .set({ feeAmount: fee, netAmount: formatCurrencyMinor(amounts[i] - shares[i], currency) })
        .where(eq(onlinePaymentOrders.id, o.id))
        .run();
      const expense = rawOf(o).fee_expense_source_id;
      if (typeof expense === "string" && expense) updateExpenseAmount(expense, fee, was);
      changed += 1;
    });
  }
  return changed;
}

/** Looks again later (or gives up after the last retry) at a PaymentIntent with no fee yet. */
function postpone(db: DatabaseClient, paymentIntentId: string, now: number, reason: string) {
  for (const o of ordersOf(db, paymentIntentId)) {
    if (o.feeAmount !== null && o.feeAmount !== undefined) continue;
    const raw = rawOf(o);
    const prev = isRecord(raw.stripe_fee) ? raw.stripe_fee : {};
    // Done with, except a #473 "other_currency" row being read again for its exchange rate (#476).
    if (prev.status && prev.status !== "other_currency") continue;
    const attempts = (Number(prev.attempts) || 0) + 1;
    const wait = RETRY_AFTER_MS[attempts - 1];
    const stripe_fee =
      wait === undefined
        ? { status: "unavailable", attempts, reason }
        : { attempts, next_at: now + wait, reason };
    db.update(onlinePaymentOrders)
      .set({ rawJson: { ...raw, stripe_fee } })
      .where(and(eq(onlinePaymentOrders.id, o.id), isNull(onlinePaymentOrders.feeAmount)))
      .run();
  }
}

/** When a recent Stripe payment without a fee is next due a look (epoch ms), or null. */
export function stripeFeesPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  const row = db
    .select({ at: sql<number | null>`MIN(COALESCE(${NEXT_AT}, 0))` })
    .from(onlinePaymentOrders)
    .where(missingFee(cutoff(now)))
    .get();
  if (!row || row.at === null || row.at === undefined) return null;
  return Math.max(Number(row.at), now);
}

/**
 * Alarm step: fills the fee of up to BATCH due PaymentIntents from Stripe. Returns when to run next
 * (epoch ms) or null. Never throws.
 */
export async function runStripeFeeStep(
  deps: { db: DatabaseClient; stripe: StripeConfig | null },
  opts: { now?: number } = {},
): Promise<number | null> {
  const { db, stripe } = deps;
  if (!stripe) return null;
  const now = opts.now ?? Date.now();
  try {
    repairConvertedStripeFees(db);
    const due = db
      .select({ chargeId: onlinePaymentOrders.chargeId })
      .from(onlinePaymentOrders)
      .where(and(missingFee(cutoff(now)), sql`COALESCE(${NEXT_AT}, 0) <= ${now}`))
      .orderBy(sql`COALESCE(${NEXT_AT}, 0)`, onlinePaymentOrders.id)
      .limit(BATCH * 4)
      .all();
    const intents = [...new Set(due.map((d) => d.chargeId).filter((c): c is string => !!c))].slice(
      0,
      BATCH,
    );
    for (const paymentIntentId of intents) {
      try {
        const intent = await getStripePaymentIntentFee(stripe, paymentIntentId);
        if (!intent) {
          postpone(db, paymentIntentId, now, "not_found");
          continue;
        }
        if (intent.balanceTransaction) {
          applyStripeBalanceTransaction(db, paymentIntentId, intent.balanceTransaction);
          continue;
        }
        postpone(db, paymentIntentId, now, "pending");
      } catch (err) {
        postpone(
          db,
          paymentIntentId,
          now,
          (err instanceof Error ? err.message : String(err)).slice(0, 200),
        );
      }
    }
    const next = stripeFeesPendingAt(db, now);
    // More of the backfill to do: the next batch a little later.
    return next === null
      ? null
      : Math.max(next, intents.length >= BATCH ? now + BATCH_GAP_MS : now);
  } catch (err) {
    console.error("[Freshbos] Filling Stripe fees failed", err);
    return null;
  }
}

/**
 * `charge.updated`: Stripe attached (or changed) the charge's balance transaction. Fills the fee of
 * the charge's orders that have none. A failed read leaves it to the alarm.
 */
export async function stripeFeeFromCharge(
  db: DatabaseClient,
  stripe: StripeConfig,
  charge: Record<string, any>,
): Promise<number> {
  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
  if (!paymentIntentId) return 0;
  const pending = ordersOf(db, paymentIntentId).filter(
    (o) => o.feeAmount === null || o.feeAmount === undefined,
  );
  if (pending.length === 0) return 0;
  const ref = charge.balance_transaction;
  let bt: StripeBalanceTransaction | null = null;
  if (ref && typeof ref === "object") {
    bt = parseBalanceTransaction(ref);
  } else if (typeof ref === "string" && ref) {
    try {
      bt = await getStripeBalanceTransaction(stripe, ref);
    } catch {
      return 0;
    }
  }
  return bt ? applyStripeBalanceTransaction(db, paymentIntentId, bt) : 0;
}
