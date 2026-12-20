/**
 * GET / POST /api/payments/:sourceId/thank-you: "Send a thank you" for a payment, as FreshBooks
 * offers on a payment notification (#629). GET fills the payment thank-you template (Settings →
 * Email → Email templates) for this payment; POST sends what the dialog shows, with no PDF, filed
 * in Sent Emails under the payment. The invoice link stays {{link}} until it is sent.
 */
import { z } from "zod";
import { paymentThankYouDraft, sendPaymentThankYou } from "../notifications/notification-emails";
import { isEmailConfigured } from "../services/email-service";
import { assertClientRefsVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const ThankYouInfoInput = z.object({ sourceId: z.string().min(1).max(200) });

export const ThankYouInput = ThankYouInfoInput.extend({
  to: z.string().trim().min(3).max(1000),
  cc: z.string().trim().max(1000).optional().nullable(),
  subject: z.string().trim().min(1).max(300),
  message: z.string().min(1).max(20_000),
});

const depsOf = (ctx: OpContext) => ({ db: ctx.db, sqlite: ctx.sqlite, appUrl: ctx.env.appUrl });

function draftFor(ctx: OpContext, sourceId: string) {
  const draft = paymentThankYouDraft(depsOf(ctx), sourceId);
  if (!draft) throw new OpError(404, "Payment not found");
  // Client Access: a payment of a client the member can't see doesn't exist for them.
  try {
    assertClientRefsVisible(ctx, {
      clientSourceId: draft.clientSourceId,
      invoiceSourceId: draft.invoiceSourceId,
    });
  } catch {
    throw new OpError(404, "Payment not found");
  }
  // A payment refunded in full (#699): no "Thank you for your payment of $0.00".
  if (draft.refundedInFull)
    throw new OpError(
      409,
      "This payment was refunded in full, so there's nothing to thank the client for.",
    );
  return draft;
}

export const info = defineOp({
  access: "session",
  input: ThankYouInfoInput,
  run: (ctx, { sourceId }) => {
    const draft = draftFor(ctx, sourceId);
    return {
      ok: true as const,
      data: {
        to: draft.toEmail,
        subject: draft.subject,
        message: draft.body,
        invoiceSourceId: draft.invoiceSourceId,
        emailConfigured: isEmailConfigured(ctx.db),
      },
    };
  },
});

export const send = defineOp({
  access: "session",
  input: ThankYouInput,
  run: async (ctx, input) => {
    const draft = draftFor(ctx, input.sourceId);
    const email = await sendPaymentThankYou(depsOf(ctx), {
      paymentSourceId: input.sourceId,
      invoiceSourceId: draft.invoiceSourceId,
      clientSourceId: draft.clientSourceId,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      body: input.message,
    });
    ctx.services.recordEvent("payments.thank_you_sent", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      paymentSourceId: input.sourceId,
      invoiceSourceId: draft.invoiceSourceId,
      clientSourceId: draft.clientSourceId,
    });
    return { ok: true as const, email };
  },
});
