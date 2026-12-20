/**
 * Saving a client's card or bank account without charging it (src/server/payments/card-setup.ts).
 *
 * - POST /api/clients/:sourceId/card-request (owners and admins): "Request card details" emails the
 *   client a one-time link to their client account (7 days) that opens "Add a payment method".
 *   Used from the client's page and from a recurring template with AutoPay.
 * - POST /api/portal/card-setup: the signed-in client's account holder starts a setup-mode Stripe
 *   Checkout ("Add a payment method" / "Update payment method") and is sent to it.
 * - GET /api/portal/card-setup: back from Stripe, the client's latest setup is read from Stripe and
 *   recorded if its webhook hasn't arrived yet (Stripe's success_url check).
 */
import { desc, and, eq } from "drizzle-orm";
import { portalPath } from "../business-context";
import { z } from "zod";
import { clients, sentEmails } from "../../db/schema";
import { clientDocumentLocale } from "../document-locale";
import {
  hasVerifyingSetup,
  latestPendingSetup,
  settleCardSetupSession,
  startCardSetup,
} from "../payments/card-setup";
import { cardLabel, getSavedCard, padPayerType, savedCardDto } from "../payments/saved-cards";
import { getBusinessProfile } from "../settings-store";
import { stripeCheckoutLocale } from "../stripe";
import { emailClientSignInLink, normalizeEmail, requireFullPortalAccess } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { getStripeCheckoutConfig, publicBase, publicRateLimit } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const CARD_REQUEST_EMAIL_TYPE = "client_card_request";

/** When the client was last sent "Request card details", or null. */
export function lastCardRequestAt(ctx: Pick<OpContext, "db">, clientSourceId: string) {
  const row = ctx.db
    .select({ sentAt: sentEmails.sentAt })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.clientSourceId, clientSourceId),
        eq(sentEmails.entityType, CARD_REQUEST_EMAIL_TYPE),
        eq(sentEmails.status, "sent"),
      ),
    )
    .orderBy(desc(sentEmails.sentAt))
    .get();
  return row?.sentAt ?? null;
}

function clientCurrency(ctx: OpContext, client: typeof clients.$inferSelect): string {
  return (client.currencyCode || getBusinessProfile(ctx.db).currency || "USD").toUpperCase();
}

export const CardRequestInput = z.object({ sourceId: z.string().min(1).max(200) });

/**
 * "Request card details" sends at most one email per client in this window. Each email's link
 * replaces the one before (one-time sign-in links), so a double-click used to send several emails
 * where only the last link worked; now the second click answers with the request just sent.
 */
export const CARD_REQUEST_THROTTLE_MS = 60 * 1000;

/** Card requests being sent right now, per database and client: a second click joins the first. */
const sendingCardRequests = new WeakMap<
  OpContext["db"],
  Map<string, Promise<{ email: string; sentAt: string }>>
>();

/** The card or bank account a client has on file ("Visa ending 4242"), or null. */
function savedMethodLabel(ctx: OpContext, clientSourceId: string): string | null {
  const card = getSavedCard(ctx.db, clientSourceId);
  return card ? cardLabel(card) : null;
}

/** POST /api/clients/:sourceId/card-request: emails the client a link to add a payment method. */
export const requestCard = defineOp({
  access: "session",
  input: CardRequestInput,
  run: async (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can request card details");
    const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    if (!client || (client.visibilityState ?? 0) === 1) throw new OpError(404, "Client not found");
    assertVisible(ctx, "clients", client);
    // The link opens Stripe's page: without Stripe the client couldn't add anything.
    if (!getStripeCheckoutConfig(ctx))
      throw new OpError(
        409,
        "Set up Stripe in Settings → Payments before requesting card details.",
      );
    let sending = sendingCardRequests.get(ctx.db);
    if (!sending) {
      sending = new Map();
      sendingCardRequests.set(ctx.db, sending);
    }
    const inFlight = sending.get(client.sourceId);
    if (inFlight) {
      const { email, sentAt } = await inFlight;
      return { ok: true as const, email, requestedAt: sentAt, alreadySent: true };
    }
    const last = lastCardRequestAt(ctx, client.sourceId);
    const email = normalizeEmail(client.email);
    if (last && email && Date.now() - Date.parse(last) < CARD_REQUEST_THROTTLE_MS)
      return { ok: true as const, email, requestedAt: last, alreadySent: true };
    const send = emailClientSignInLink(ctx, client, {
      templateId: "card_request",
      entityType: CARD_REQUEST_EMAIL_TYPE,
      what: "a card details request",
      query: "?card=add",
      // A card already on file: the email asks the client to update it, not to add one (#377).
      savedMethod: savedMethodLabel(ctx, client.sourceId),
    });
    const running = sending;
    running.set(client.sourceId, send);
    let sent: { email: string; sentAt: string };
    try {
      sent = await send;
    } finally {
      running.delete(client.sourceId);
    }
    ctx.services.recordEvent("clients.card_requested", "domain-api", {
      userSourceId: auth.userSourceId,
      clientSourceId: client.sourceId,
    });
    return { ok: true as const, email: sent.email, requestedAt: sent.sentAt, alreadySent: false };
  },
});

/** POST /api/portal/card-setup: a setup-mode Stripe Checkout for the signed-in client. */
export const PortalCardSetupInput = z.object({
  /** The browser's id for this click: a retry of it gets the same Stripe Checkout. */
  requestId: z
    .string()
    .regex(/^[\w-]{8,64}$/)
    .optional(),
});

export const portalStartCardSetup = defineOp({
  access: "public",
  input: PortalCardSetupInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-card-setup", 10);
    const { client, role } = requireFullPortalAccess(ctx);
    // Whose card pays the client's invoices automatically is for the client, not a team member.
    if (role !== "holder")
      throw new OpError(403, "Only the account holder can add a payment method.", {
        code: "not_account_holder",
      });
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", { code: "payment_unavailable" });
    const base = publicBase(ctx);
    try {
      const session = await startCardSetup(
        { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
        stripe,
        {
          client,
          currency: clientCurrency(ctx, client),
          successUrl: `${base}${portalPath(ctx.sqlite, "card=saved")}`,
          cancelUrl: `${base}${portalPath(ctx.sqlite, "card=cancelled")}`,
          locale: stripeCheckoutLocale(clientDocumentLocale(ctx.db, client.sourceId)),
          businessName: getBusinessProfile(ctx.db).name || null,
          payerType: padPayerType(ctx.db, client.sourceId),
          startedBy: "client",
          requestId: input.requestId ?? null,
        },
      );
      // If its webhook never comes, the alarm reads it from Stripe (card-setup.ts).
      await ctx.services.scheduleAlarm?.(Date.now() + 60 * 60 * 1000);
      return { ok: true as const, url: session.url };
    } catch (err) {
      ctx.services.recordEvent("stripe.card_setup_failed", "client-portal", {
        clientSourceId: client.sourceId,
        message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      });
      // 503, not 502: Cloudflare replaces a 502's body with its own "Bad gateway" page, and the
      // client would never see this message.
      throw new OpError(
        503,
        "The secure payment page couldn't be opened. Please try again later.",
        { code: "payment_unavailable" },
      );
    }
  },
});

/**
 * GET /api/portal/card-setup: back from Stripe. Records the client's latest setup if its webhook
 * hasn't yet, and says where it stands: "saved", "verifying" (a bank account waiting for
 * micro-deposits), "open" or "none".
 */
export const portalCardSetupStatus = defineOp({
  access: "public",
  run: async (ctx) => {
    publicRateLimit(ctx, "portal-card-setup-status", 30);
    const { client } = requireFullPortalAccess(ctx);
    const stripe = getStripeCheckoutConfig(ctx);
    const pending = latestPendingSetup(ctx.db, client.sourceId);
    let state: string = pending ? pending.status : "none";
    if (stripe && pending) {
      try {
        state = await settleCardSetupSession(
          { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
          stripe,
          pending.sessionId,
          { actor: "client-portal" },
        );
      } catch {
        // Stripe couldn't be reached: the webhook or the alarm records it.
      }
    }
    const card = getSavedCard(ctx.db, client.sourceId);
    const status =
      state === "saved" || state === "duplicate"
        ? "saved"
        : state === "verifying" || hasVerifyingSetup(ctx.db, client.sourceId)
          ? "verifying"
          : state === "open"
            ? "open"
            : "none";
    return { ok: true as const, status, data: card ? savedCardDto(card) : null };
  },
});

export const cardSetupOps = {
  "clients.requestCard": requestCard,
  "portal.startCardSetup": portalStartCardSetup,
  "portal.cardSetupStatus": portalCardSetupStatus,
} as const;
