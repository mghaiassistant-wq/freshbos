/**
 * GET / POST /api/payments/:sourceId/refund: refund an online (Stripe or PayPal) payment, in full or
 * in part, as in FreshBooks (Payments → Refund). Owners and admins only.
 *
 * GET syncs the payment's refunds from Stripe first (so a refund made in the Stripe dashboard shows
 * even if its webhook was missed) and returns what can still be refunded. POST asks Stripe for the
 * refund (with an idempotency key) and records it; the webhook for the same refund is then a no-op.
 *
 * Double-submit safety: the refund form sends a request id, kept until it gets an answer (across
 * reloads too). It is stored on the refund, sent to the gateway (Stripe's Idempotency-Key and the
 * refund's metadata; PayPal's PayPal-Request-Id and the refund's custom_id), and a POST whose id is
 * already on a refund returns that refund. A request whose response was lost (a 502, a dropped
 * connection) can be sent again without refunding twice.
 * See src/server/payments/refunds.ts for how a refund changes the payment and the invoice.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { payments } from "../../db/schema";
import {
  currencyMinor,
  formatCurrencyMinor,
  fromThousandths,
  moneyAmountProblem,
  toThousandths,
} from "../../shared/money";
import { refundAmountProblem } from "../../shared/gateway-amounts";
import {
  applySharedChargeRefunds,
  applyStripeRefunds,
  isSharedCharge,
  orderPaymentIntentId,
  paypalOrderForPayment,
  refundState,
  refundStateDto,
  sharedChargeOrders,
  stripeOrderForPayment,
} from "../payments/refunds";
import { refundPayPalCapture, refundStatusOf } from "../paypal";
import { createStripeRefund, listStripeRefunds, STRIPE_REFUND_REASONS } from "../stripe";
import type { StripeRefund } from "../stripe";
import { listPayPalRefunds } from "./paypal";
import {
  isRecordReconciled,
  PAYMENT_RECONCILED_MESSAGE,
} from "../repositories/reconciliation-lock";
import { assertDateUnlocked } from "../repositories/lock-date";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { todayISO } from "../../shared/business";
import { sessionOf } from "./domain-shared";
import { inTransaction } from "../repositories/resources";
import { getPayPalConfig, getStripeConfig } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { perDatabase } from "../runtime/per-database";

export const RefundInfoInput = z.object({ sourceId: z.string().min(1).max(200) });

export const RefundInput = RefundInfoInput.extend({
  /** Omit (or send the full refundable amount) for a full refund. */
  amount: z
    .union([z.string().max(40), z.number()])
    .optional()
    .nullable(),
  reason: z.enum(STRIPE_REFUND_REASONS).optional().nullable(),
  /** Made once per refund form: a retried or double-clicked request refunds once. */
  requestId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional()
    .nullable(),
});

function requireAdmin(ctx: OpContext) {
  const role = sessionOf(ctx).member.role;
  if (role !== "owner" && role !== "admin")
    throw new OpError(403, "Only owners and admins can refund payments");
}

/** Where a payment's money went, and how to read and make its refunds there. */
type Gateway = {
  name: "Stripe" | "PayPal";
  /** The PaymentIntent or PayPal capture refunds are made against. */
  chargeRef: string;
  list: () => Promise<StripeRefund[]>;
  refund: (input: {
    amountMinor: number;
    currency: string;
    reason: (typeof STRIPE_REFUND_REASONS)[number] | null;
    idempotencyKey: string;
    requestId: string | null;
    paymentSourceId: string;
    invoiceSourceId: string | null;
  }) => Promise<StripeRefund>;
};

function loadRefundable(ctx: OpContext, sourceId: string) {
  const payment = ctx.db.select().from(payments).where(eq(payments.sourceId, sourceId)).get();
  if (!payment || (payment.visibilityState ?? 0) === 1) throw new OpError(404, "Payment not found");
  assertVisible(ctx, "payments", payment);
  const paypalOrder = paypalOrderForPayment(ctx.db, sourceId);
  if (paypalOrder) {
    const captureId = paypalOrder.chargeId;
    const raw = paypalOrder.rawJson as Record<string, unknown> | null;
    const orderId = raw && typeof raw.paypal_order_id === "string" ? raw.paypal_order_id : null;
    const paypal = getPayPalConfig(ctx);
    if (!paypal)
      throw new OpError(409, "PayPal isn't set up. Add its credentials in Settings → Payments.");
    if (!captureId || !orderId)
      throw new OpError(409, "This PayPal payment has no capture to refund. Refund it in PayPal.");
    const gateway: Gateway = {
      name: "PayPal",
      chargeRef: captureId,
      list: () => listPayPalRefunds(paypal, orderId, captureId),
      refund: async ({ amountMinor, currency, idempotencyKey, requestId }) => {
        // The refund state is in thousandths; PayPal's helpers use the currency's own minor units.
        const r = await refundPayPalCapture(paypal, {
          captureId,
          amountMinor: currencyMinor(fromThousandths(amountMinor), currency),
          currency,
          requestId: idempotencyKey,
          ...(requestId ? { customId: requestId } : {}),
        });
        return {
          id: r.id,
          paymentIntentId: captureId,
          amount: Number(formatCurrencyMinor(r.amountMinor, r.currency || currency)),
          currency: r.currency || currency,
          status: refundStatusOf(r.status),
          reason: null,
          created: r.created,
          requestId: r.customId ?? requestId,
        };
      },
    };
    return { payment, order: paypalOrder, gateway, shared: null };
  }
  const order = stripeOrderForPayment(ctx.db, sourceId);
  const paymentIntentId = order ? orderPaymentIntentId(order) : null;
  if (!order || !paymentIntentId)
    throw new OpError(
      409,
      "Only payments made online through Stripe or PayPal can be refunded from Freshbos. Record other refunds by editing the payment.",
    );
  // One charge paid several invoices (#698): this invoice's part is refunded against the charge, and
  // its refunds are shared out across the invoices' payments (applySharedChargeRefunds).
  const shared = isSharedCharge(order) ? sharedChargeOrders(ctx.db, paymentIntentId) : null;
  const stripe = getStripeConfig(ctx);
  if (!stripe)
    throw new OpError(409, "Stripe isn't set up. Add the secret key in Settings → Payments.");
  const gateway: Gateway = {
    name: "Stripe",
    chargeRef: paymentIntentId,
    list: () => listStripeRefunds(stripe, paymentIntentId),
    refund: ({
      amountMinor,
      currency,
      reason,
      idempotencyKey,
      requestId,
      paymentSourceId,
      invoiceSourceId,
    }) =>
      createStripeRefund(stripe, {
        paymentIntentId,
        amount: fromThousandths(amountMinor),
        currency,
        reason,
        idempotencyKey,
        metadata: {
          freshbos_kind: "refund",
          freshbos_payment_source_id: paymentSourceId,
          ...(invoiceSourceId ? { invoice_source_id: invoiceSourceId } : {}),
          ...(requestId ? { freshbos_request_id: requestId } : {}),
        },
      }),
  };
  return { payment, order, gateway, shared };
}

/** Records the refunds the gateway has now; a sync that can't be applied is reported, not fatal. */
async function syncFromGateway(ctx: OpContext, sourceId: string) {
  const { payment, order, gateway, shared } = loadRefundable(ctx, sourceId);
  let warning: string | null = null;
  try {
    const incoming = await gateway.list();
    if (shared)
      return {
        state:
          applySharedChargeRefunds(ctx.db, ctx.services.recordEvent, {
            orders: shared,
            incoming,
            authoritative: true,
            source: "stripe",
            actor: "domain-api",
          }).states.get(payment.sourceId) ?? refundState(payment, order),
        warning,
        payment,
        order,
        gateway,
        shared,
      };
    return {
      state: applyStripeRefunds(ctx.db, ctx.services.recordEvent, {
        payment,
        order,
        incoming,
        authoritative: true,
        source: gateway.name === "PayPal" ? "paypal" : "stripe",
        actor: "domain-api",
      }).state,
      warning,
      payment,
      order,
      gateway,
      shared,
    };
  } catch (err) {
    warning = err instanceof Error ? err.message : String(err);
  }
  return { state: refundState(payment, order), warning, payment, order, gateway, shared };
}

/** The answer to a request whose refund was already made: the same refund, flagged as a replay. */
function replayOf(state: ReturnType<typeof refundState>, requestId: string) {
  const refund = state.refunds.find((r) => r.requestId === requestId);
  if (!refund) return null;
  return { ok: true as const, data: refundStateDto(state), refund, replayed: true as const };
}

export const get = defineOp({
  access: "session",
  input: RefundInfoInput,
  run: async (ctx, { sourceId }) => {
    requireAdmin(ctx);
    const { state, warning, gateway } = await syncFromGateway(ctx, sourceId);
    return { ok: true as const, data: refundStateDto(state), warning, gateway: gateway.name };
  },
});

/**
 * Refund requests still waiting for the gateway, by database (perDatabase), payment and request id.
 * The ops run in the business's one Durable Object, so a double click's second request arrives while the first awaits Stripe: it waits
 * for the first and answers with the same refund (replayed) instead of asking the gateway again
 * and failing on the idempotency key in use.
 */
const refundsInFlightOf = perDatabase(() => new Map<string, Promise<unknown>>());

export const create = defineOp({
  access: "session",
  input: RefundInput,
  run: async (ctx, input) => {
    requireAdmin(ctx);
    const { sourceId, requestId } = input;
    if (!requestId) return createRefund(ctx, input);
    const refundsInFlight = refundsInFlightOf(ctx.db);
    const key = `${sourceId}:${requestId}`;
    const running = refundsInFlight.get(key);
    if (running) {
      await running.catch(() => undefined);
      const { payment, order } = loadRefundable(ctx, sourceId);
      const replay = replayOf(refundState(payment, order), requestId);
      if (replay) return replay;
    }
    const attempt = createRefund(ctx, input);
    refundsInFlight.set(key, attempt);
    try {
      return await attempt;
    } finally {
      if (refundsInFlight.get(key) === attempt) refundsInFlight.delete(key);
    }
  },
});

async function createRefund(
  ctx: OpContext,
  { sourceId, amount, reason, requestId }: z.infer<typeof RefundInput>,
) {
  // A retry of a request that already refunded (its response was lost): answer with that refund.
  if (requestId) {
    const { payment, order } = loadRefundable(ctx, sourceId);
    const replay = replayOf(refundState(payment, order), requestId);
    if (replay) return replay;
  }
  // A payment in a finished bank reconciliation is locked: refuse before asking Stripe.
  if (isRecordReconciled(ctx.db, "payments", sourceId))
    throw new OpError(409, PAYMENT_RECONCILED_MESSAGE);
  // Locked books (Settings → Accounting): the refund posts today, on its own date (#712), so a
  // payment dated in locked books can be refunded while today is open.
  assertDateUnlocked(ctx.db, todayISO(loadReportBusinessInfo(ctx.db).timezone), "refund");
  const { state, payment, order, gateway, shared } = await syncFromGateway(ctx, sourceId);
  // The gateway may have made it even though Freshbos never recorded it: the sync just did.
  if (requestId) {
    const replay = replayOf(state, requestId);
    if (replay) return replay;
  }
  if (state.refundableMinor <= 0)
    throw new OpError(409, "This payment has already been refunded in full");
  const fullRefund = amount === undefined || amount === null || amount === "";
  // Typed amounts follow the same rules as payments: 1.005 is refused, not rounded to 1.01.
  const amountProblem = fullRefund ? null : moneyAmountProblem(amount, state.currency);
  if (amountProblem) throw new OpError(400, amountProblem);
  const amountMinor = fullRefund ? state.refundableMinor : toThousandths(amount);
  if (!(amountMinor > 0)) throw new OpError(400, "Refund amount must be greater than 0");
  if (amountMinor > state.refundableMinor)
    throw new OpError(
      400,
      `You can refund up to ${fromThousandths(state.refundableMinor)} ${state.currency} of this payment`,
    );
  // A part the gateway can't refund exactly (KWD 1.005 on Stripe, HUF 10.50 on PayPal) is refused
  // here, not rounded by Stripe or refused by PayPal: what Freshbos records is what was refunded (#546).
  const stepProblem = fullRefund
    ? null
    : refundAmountProblem(
        currencyMinor(fromThousandths(amountMinor), state.currency),
        currencyMinor(fromThousandths(state.refundableMinor), state.currency),
        state.currency,
        gateway.name === "PayPal" ? "paypal" : "stripe",
      );
  if (stepProblem) throw new OpError(400, stepProblem, { code: "invalid_amount" });

  // Check the invoice can take the refund before any money moves: a payment whose overpayment
  // became a credit that was already used can't shrink below it.
  const rollback = new Error("dry run");
  try {
    inTransaction(ctx.db, () => {
      applyStripeRefunds(ctx.db, () => {}, {
        payment,
        order,
        incoming: [
          {
            id: "re_dry_run",
            paymentIntentId: gateway.chargeRef,
            amount: Number(fromThousandths(amountMinor)),
            currency: state.currency,
            status: "succeeded",
            reason: null,
            created: null,
          },
        ],
        authoritative: false,
        source: "freshbos",
        actor: "domain-api",
      });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) {
      const status =
        typeof (err as { status?: unknown }).status === "number"
          ? (err as { status: number }).status
          : 409;
      throw new OpError(status, err instanceof Error ? err.message : String(err));
    }
  }

  // The key names this refund: a retry (double click, lost response) gets the same refund back
  // from the gateway instead of a second one, even if the amount sent changed. Without a request
  // id, a second partial refund made after this one is recorded still gets a new key.
  const idempotencyKey = requestId
    ? `freshbos-refund-${payment.sourceId}-${requestId}`
    : `freshbos-refund-${payment.sourceId}-${state.refunds.length}-${amountMinor}`;
  let refund;
  try {
    refund = await gateway.refund({
      amountMinor,
      currency: state.currency,
      reason: reason ?? null,
      idempotencyKey,
      requestId: requestId ?? null,
      paymentSourceId: payment.sourceId,
      invoiceSourceId: payment.invoiceSourceId,
    });
    if (requestId) refund = { ...refund, requestId };
  } catch (err) {
    // An answer from the gateway (a 4xx) means no refund was made. Anything else (no response,
    // a 5xx) may have refunded: the form keeps its request id so a retry can't refund twice.
    const status = (err as { status?: unknown }).status;
    // The same refund already being made (Stripe's 409 idempotency_key_in_use, a second click or
    // tab): it may go through, so it's said plainly and the request id kept (#766).
    if (status === 409 || status === 429)
      throw new OpError(
        409,
        "A refund of this payment is already in progress. Refresh to see it.",
        { uncertain: true, code: "refund_in_progress" },
      );
    const declined = typeof status === "number" && status >= 400 && status < 500;
    throw new OpError(
      502,
      err instanceof Error ? err.message : `${gateway.name} couldn't refund the payment`,
      declined ? { uncertain: false } : { uncertain: true },
    );
  }
  const auth = sessionOf(ctx);
  let applied;
  try {
    const recordEvent = (type: string, source: string, payload: Record<string, unknown>) =>
      ctx.services.recordEvent(type, source, { ...payload, userSourceId: auth.userSourceId });
    const made = { ...refund, paymentSourceId: payment.sourceId };
    applied = shared
      ? {
          state:
            applySharedChargeRefunds(ctx.db, recordEvent, {
              orders: shared,
              incoming: [made],
              authoritative: false,
              source: "freshbos",
              actor: "domain-api",
            }).states.get(payment.sourceId) ?? refundState(payment, order),
        }
      : applyStripeRefunds(ctx.db, recordEvent, {
          payment,
          order,
          incoming: [made],
          authoritative: false,
          source: "freshbos",
          actor: "domain-api",
        });
  } catch (err) {
    // Stripe refunded the money, but the invoice can't take the change (its overpayment credit
    // was used). Say so: the next sync records it once the credit is freed.
    throw new OpError(
      409,
      `${gateway.name} refunded ${fromThousandths(amountMinor)} ${state.currency}, but Freshbos couldn't record it: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    ok: true as const,
    data: refundStateDto(applied.state),
    refund: applied.state.refunds.find((r) => r.id === refund.id) ?? null,
    replayed: false as const,
  };
}
