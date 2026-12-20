/**
 * Pay an invoice with the saved card or bank account, from the client portal (#553). FreshBooks:
 * "Once the payment details are saved, you can re-use it anytime you pay another invoice"
 * (https://support.freshbooks.com/hc/en-us/articles/115011425548). Stripe Checkout doesn't show a
 * method saved with setup_future_usage again, so the portal charges it itself, off-session, the way
 * staff do with Charge Card (./virtual-terminal.ts, chargeSavedMethod):
 *
 * - GET /api/portal/pay-saved[?token=…]: the saved method the signed-in client can pay with, or null
 *   (also when nobody is signed in: an invoice's page asks on every visit). With an invoice token,
 *   only when that invoice is theirs and can be paid online now.
 * - POST /api/portal/pay-saved { invoices: [{ token, amount? }], requestId }: several of them in one
 *   charge, recorded one payment per invoice (#604, ../payments/portal-saved-multi.ts). All in one
 *   currency; nothing is charged unless every invoice can be paid.
 * - POST /api/portal/pay-saved { token, amount?, requestId }: charges it for one invoice. The amount
 *   follows the invoice's own rules (balance, deposit, installment, partial), checked like Checkout,
 *   and is charged in a step Stripe can charge (#523). A Checkout the client left open for the
 *   invoice is closed first, so it can't be paid as well (#344). The invoice is marked pending before
 *   Stripe is asked, which turns its pay links off; the idempotency key is per invoice, request and
 *   amount, so a double click or a retry is one charge. A card that succeeds is recorded straight
 *   away; a bank debit is "processing" until Stripe's webhook. A bank that wants the cardholder to
 *   confirm (SCA) answers requires_authentication: the page sends the client to Checkout instead.
 *
 * Security: the client comes only from the portal session; another client's invoice, a draft or a
 * deleted one answers 404 like an unknown token. Only the account holder pays with the saved method:
 * it's theirs, and an invited co-worker pays with their own card in Checkout.
 */
import { z } from "zod";
import { formatCurrencyMinor } from "../../shared/money";
import { getSavedCard, isSavedCardExpired, savedCardDto } from "../payments/saved-cards";
import type { SavedCardRow } from "../payments/saved-cards";
import { getBusinessProfile } from "../settings-store";
import { allocate, currencyOf, MAX_PORTAL_INVOICES, oneAtATimeAll } from "./client-portal-pay";
import type { Allocation } from "./client-portal-pay";
import { stripeCardCharge } from "../../shared/gateway-amounts";
import { SAVED_CHARGE_FIRST_CHECK_MS } from "../payments/saved-charge-reconcile";
import {
  cardLabel,
  claimSavedCharge,
  forgetMethodWithoutMandate,
  updateOwnCardCharge,
} from "../payments/saved-cards";
import { PORTAL_SAVED_KIND, recordPortalSavedPayment } from "../payments/portal-saved-multi";
import { chargeSavedCardPatiently, getStripePaymentIntentFull, isBankMethodType } from "../stripe";
import type { StripeConfig } from "../stripe";
import { requireFullPortalAccess, requirePortalAuth } from "./client-portal";
import type { PortalAuth } from "./client-portal";
import { oneAtATime } from "./public";
import {
  assertStripeCurrency,
  findInvoiceByToken,
  getStripeCheckoutConfig,
  isInvoiceDraft,
  isInvoicePayable,
  onlinePaymentProviders,
  publicRateLimit,
} from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { chargeSavedMethod, closeOtherPayments } from "./virtual-terminal";
import type { SavedChargeActor } from "./virtual-terminal";

export const PortalSavedPayInfoInput = z.object({
  token: z.string().min(1).max(200).optional(),
});

const Amount = z
  .union([z.number(), z.string().max(40)])
  .optional()
  .nullable();

export const PortalSavedPayInput = z
  .object({
    /** One invoice… */
    token: z.string().min(1).max(200).optional(),
    amount: Amount,
    /** …or several, paid together in one charge (#604). */
    invoices: z
      .array(z.object({ token: z.string().min(1).max(200), amount: Amount }))
      .min(1)
      .max(MAX_PORTAL_INVOICES)
      .optional(),
    /** Made once per Pay click in the browser: a retried request is the same charge. */
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  })
  .refine((v) => Boolean(v.token) !== Boolean(v.invoices), {
    message: "Send one invoice token or a list of invoices.",
  });

/** The one currency a saved bank debit takes (ACH in USD, PAD in CAD, SEPA in EUR); a card takes any. */
const BANK_CURRENCY: Record<string, string> = {
  us_bank_account: "USD",
  acss_debit: "CAD",
  sepa_debit: "EUR",
};

function methodTakes(card: SavedCardRow, currency: string): boolean {
  const only = BANK_CURRENCY[card.methodType ?? "card"];
  return !only || only === currency.toUpperCase();
}

/** The holder's saved method that can pay now, in `currency` when given; else null. */
function usableMethod(ctx: OpContext, auth: PortalAuth, currency?: string): SavedCardRow | null {
  if (auth.role !== "holder" || auth.access !== "full") return null;
  const stripe = getStripeCheckoutConfig(ctx);
  if (!stripe) return null;
  const card = getSavedCard(ctx.db, auth.client.sourceId);
  if (!card || isSavedCardExpired(card)) return null;
  const cur = (
    currency ||
    auth.client.currencyCode ||
    getBusinessProfile(ctx.db).currency ||
    "USD"
  ).toUpperCase();
  if (!methodTakes(card, cur) || !onlinePaymentProviders(ctx, cur).stripe) return null;
  return card;
}

/** GET /api/portal/pay-saved: the saved method the signed-in client can pay with (brand, last 4). */
export const portalSavedPayInfo = defineOp({
  access: "public",
  input: PortalSavedPayInfoInput,
  run: (ctx, input) => {
    publicRateLimit(ctx, "portal-pay-saved-info", 120);
    // An invoice's page asks whoever opens it: without a portal session there's simply nothing.
    let auth: PortalAuth;
    try {
      auth = requirePortalAuth(ctx);
    } catch (err) {
      if (err instanceof OpError && err.status === 401) return { ok: true as const, data: null };
      throw err;
    }
    let currency: string | undefined;
    if (input.token) {
      const inv = findInvoiceByToken(ctx, input.token);
      // Another client's invoice (a share link opened while signed in as someone else): nothing.
      if (
        !inv ||
        inv.clientSourceId !== auth.client.sourceId ||
        isInvoiceDraft(inv) ||
        !isInvoicePayable(inv)
      )
        return { ok: true as const, data: null };
      currency = currencyOf(ctx, inv);
    }
    const card = usableMethod(ctx, auth, currency);
    if (!card) return { ok: true as const, data: null };
    const dto = savedCardDto(card);
    return {
      ok: true as const,
      data: { kind: dto.kind, brand: dto.brand, last4: dto.last4, label: dto.label },
    };
  },
});

/** POST /api/portal/pay-saved: pays one of the signed-in client's invoices with their saved method. */
export const portalPaySaved = defineOp({
  access: "public",
  input: PortalSavedPayInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-pay-saved", 10);
    // A co-worker limited to invoices and estimates doesn't pay in the portal (#555).
    const auth = requireFullPortalAccess(ctx);
    const { client, session } = auth;
    if (auth.role !== "holder")
      throw new OpError(403, "Only the account holder can pay with the saved payment method.", {
        code: "not_account_holder",
      });
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", { code: "payment_unavailable" });
    const items = input.invoices ?? [{ token: input.token!, amount: input.amount }];
    if (items.length > 1) return payMany(ctx, auth, stripe, items, input.requestId);
    // Checked before queueing (404 for another client's invoice, the amount's rules), so a bad
    // request never waits behind another.
    const [first] = allocate(ctx, client.sourceId, items);
    return oneAtATime(ctx.db, first.inv.sourceId, async () => {
      // Read again: a click queued before this one may have paid it or started a charge.
      const [{ inv, amountMinor }] = allocate(ctx, client.sourceId, items);
      const currency = currencyOf(ctx, inv);
      assertStripeCurrency(ctx, stripe, currency);
      const card = usableMethod(ctx, auth, currency);
      if (!card)
        throw new OpError(409, "There's no saved payment method that can pay this invoice.", {
          code: "no_saved_method",
        });
      const actor: SavedChargeActor = {
        chargedBy: `${session.email} (client portal)`.slice(0, 100),
        source: "client-portal",
        fields: { clientSourceId: client.sourceId, portalEmail: session.email },
        keyPrefix: "freshbos-portal-saved",
        scaMessage: "Your bank wants you to confirm this payment.",
      };
      const res = await chargeSavedMethod(
        ctx,
        stripe,
        inv,
        formatCurrencyMinor(amountMinor, currency),
        input.requestId,
        actor,
        // After the invoice is claimed, so nothing can start a charge while the Checkout closes.
        (claimed) => closeCheckoutFor(ctx, stripe, claimed),
      );
      const { status, card: method, amount } = res.data;
      // Only what the page needs: never Stripe's ids or its own decline text (the page translates).
      return { ok: true as const, data: { status, method, amount, currencyCode: currency } };
    });
  },
});

export const clientPortalSavedPayOps = {
  "portal.savedPayInfo": portalSavedPayInfo,
  "portal.paySaved": portalPaySaved,
} as const;

/**
 * Closes a Checkout the client left open for the invoice, so it can't be paid as well (#344), and a
 * Charge Card PaymentIntent staff left open for a typed card (#558).
 */
async function closeCheckoutFor(ctx: OpContext, stripe: StripeConfig, inv: Allocation["inv"]) {
  try {
    await closeOtherPayments(ctx, stripe, inv);
  } catch (err) {
    if (err instanceof OpError && err.details?.code === "paid_online")
      throw new OpError(409, "A payment was just recorded. Refresh the page to see it.", {
        code: "payment_recorded",
      });
    throw new OpError(409, "Online payment couldn't be started. Please try again.", {
      code: "payment_in_progress",
    });
  }
}

/** A short, stable digest of the selection: part of the Stripe idempotency key. */
async function selectionDigest(parts: string[]): Promise<string> {
  const bytes = new TextEncoder().encode([...parts].sort().join("|"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Several invoices in one off-session charge (#604; ../payments/portal-saved-multi.ts). Every invoice
 * is held (oneAtATimeAll) and read again inside, so a second click waits and then finds them paid or
 * pending. Each is marked pending before Stripe is asked; the idempotency key is per request and
 * selection, so a retried request is the same charge. Nothing is charged unless every invoice can be.
 */
async function payMany(
  ctx: OpContext,
  auth: PortalAuth,
  stripe: StripeConfig,
  items: Array<{ token: string; amount?: string | number | null }>,
  requestId: string,
) {
  const { client, session } = auth;
  const first = allocate(ctx, client.sourceId, items);
  return oneAtATimeAll(
    ctx.db,
    first.map((a) => a.inv.sourceId),
    async () => {
      // Read again: a click queued before this one may have paid them or started a charge.
      const allocations = allocate(ctx, client.sourceId, items);
      const currencies = new Set(allocations.map((a) => currencyOf(ctx, a.inv)));
      if (currencies.size > 1)
        throw new OpError(400, "Select invoices in one currency at a time.", {
          code: "mixed_currency",
        });
      const currency = [...currencies][0];
      assertStripeCurrency(ctx, stripe, currency);
      const card = usableMethod(ctx, auth, currency);
      if (!card)
        throw new OpError(409, "There's no saved payment method that can pay these invoices.", {
          code: "no_saved_method",
        });
      // One PaymentIntent: only its total must be a step Stripe can charge, so the sum is rounded up
      // once (three KWD 24.691 balances: 74.080, not 3 × 24.700; #659). The few fils above it are Card
      // Rounding once when it's recorded (recordPortalInvoicesPayment).
      const totalMinor = stripeCardCharge(
        allocations.reduce((sum, a) => sum + a.amountMinor, 0),
        0,
        currency,
      ).chargeMinor;
      const totalText = formatCurrencyMinor(totalMinor, currency);
      const label = cardLabel(card);
      const method = isBankMethodType(card.methodType) ? ("bank" as const) : ("card" as const);
      const metadata: Record<string, string> = {
        freshbos_kind: PORTAL_SAVED_KIND,
        client_source_id: client.sourceId,
        invoice_count: String(allocations.length),
        charged_by: `${session.email} (client portal)`.slice(0, 100),
        saved_method: "1",
        payment_method_type: card.methodType ?? "card",
        // Lets Stripe's webhook, when it comes before the answer, clear this charge's states.
        request_id: requestId,
      };
      allocations.forEach((a, i) => {
        metadata[`inv_${i}`] = `${formatCurrencyMinor(a.amountMinor, currency)}:${a.inv.sourceId}`;
      });
      // Claimed in one step, straight after the fresh read above with no await between (#619): from
      // here no other path (staff's Charge Card, an AutoPay retry) can start a charge on any of them,
      // and an invoice another charge holds refuses the whole set rather than taking its marker over.
      const busy = claimSavedCharge(
        ctx.db,
        allocations.map((a, i) => ({
          invoiceSourceId: a.inv.sourceId,
          state: {
            status: "pending" as const,
            requestId,
            card: label,
            method,
            amount: formatCurrencyMinor(a.amountMinor, currency),
            paymentIntentId: null,
            customerId: card.customerId,
          },
        })),
      );
      if (busy)
        throw new OpError(409, "One of these invoices is already being paid. Refresh the page.", {
          code: "payment_in_progress",
        });
      const own = (patch: { paymentIntentId: string } | null) =>
        allocations.forEach((a) => updateOwnCardCharge(ctx.db, a.inv.sourceId, requestId, patch));
      let digest: string;
      try {
        // Nothing else may be paid alongside it: open Checkouts are closed, typed-card charges canceled.
        for (const a of allocations) await closeCheckoutFor(ctx, stripe, a.inv);
        digest = await selectionDigest(
          allocations.map((a) => `${a.inv.sourceId}:${a.amountMinor}`),
        );
      } catch (err) {
        // Nothing was charged: every invoice can be paid again.
        own(null);
        throw err;
      }
      ctx.services.recordEvent("client_portal.saved_method_charge_started", "client-portal", {
        clientSourceId: client.sourceId,
        invoiceCount: allocations.length,
        amount: totalText,
        currencyCode: currency,
        savedMethod: label,
      });
      const charge = () =>
        chargeSavedCardPatiently(stripe, {
          amount: totalText,
          currency,
          customerId: card.customerId,
          paymentMethodId: card.paymentMethodId,
          methodType: card.methodType,
          mandateId: card.mandateId,
          description: `Invoices ${allocations.map((a) => a.inv.invoiceNumber ?? a.inv.sourceId).join(", ")}`,
          idempotencyKey: `freshbos-portal-saved-multi-${requestId}-${digest}`,
          metadata,
        });
      // A lost answer isn't a decline: asking again with the same key returns the first charge.
      const result = await charge();
      if (result.outcome === "failed" && result.code === "network_error") {
        // Unknown: the invoices stay pending (no pay link, no second charge) until Stripe's webhook,
        // or the alarm asks Stripe about it (../payments/saved-charge-reconcile.ts).
        allocations.forEach((a) =>
          updateOwnCardCharge(ctx.db, a.inv.sourceId, requestId, {
            stripeHasIt: result.stripeHasIt === true,
            replay: result.replay ?? null,
          }),
        );
        await ctx.services.scheduleAlarm?.(Date.now() + SAVED_CHARGE_FIRST_CHECK_MS);
        throw new OpError(502, "Online payment couldn't be confirmed. Please check back later.", {
          code: "payment_in_progress",
        });
      }
      const data = { method: label, amount: totalText, currencyCode: currency };
      if (result.outcome === "started") {
        own({ paymentIntentId: result.paymentIntentId });
        if (result.status === "processing")
          return { ok: true as const, data: { ...data, status: "processing" as const } };
        // Succeeded: recorded now from Stripe's copy (the webhook records it if this read fails).
        try {
          const intent = await getStripePaymentIntentFull(stripe, result.paymentIntentId);
          if (intent)
            recordPortalSavedPayment(
              { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
              intent,
              "client-portal",
            );
        } catch {
          // payment_intent.succeeded records it.
        }
        return { ok: true as const, data: { ...data, status: "succeeded" as const } };
      }
      // Nothing was charged: every invoice can be paid again.
      own(null);
      // A bank account Stripe has no mandate for can't be debited until the client adds it again.
      if (result.code === "mandate_missing")
        forgetMethodWithoutMandate(
          ctx.db,
          client.sourceId,
          card.paymentMethodId,
          ctx.services.recordEvent,
          "client-portal",
        );
      const sca = result.code === "authentication_required";
      // Which invoices, card and amount, so the owner's notice reads like a failed debit's (#620, #696).
      ctx.services.recordEvent("client_portal.saved_method_charge_failed", "client-portal", {
        clientSourceId: client.sourceId,
        invoiceSourceId: allocations[0]?.inv.sourceId ?? null,
        invoiceSourceIds: allocations.map((a) => a.inv.sourceId),
        invoiceNumber: allocations.map((a) => a.inv.invoiceNumber ?? a.inv.sourceId).join(", "),
        invoiceCount: allocations.length,
        amount: totalText,
        currencyCode: currency,
        savedMethod: label,
        card: label,
        method,
        code: result.code,
        message: String(result.message ?? "").slice(0, 300),
        paymentIntentId: result.paymentIntentId,
      });
      return {
        ok: true as const,
        data: {
          ...data,
          status: sca ? ("requires_authentication" as const) : ("declined" as const),
        },
      };
    },
  );
}
