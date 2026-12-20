/**
 * POST /api/webhooks/plaid (#285): the raw body and the `Plaid-Verification` JWT, verified here inside
 * the Durable Object with Plaid's key, then applied by src/server/banking/plaid-webhook.ts.
 */
import { z } from "zod";
import {
  handlePlaidWebhookEvent,
  PLAID_WEBHOOK_MAX_BYTES,
  verifyPlaidWebhook,
} from "../banking/plaid-webhook";
import type { PlaidWebhookEvent } from "../banking/plaid-webhook";
import { configureBankingEnv, getPlaidWebhookKey } from "../services/banking-service";
import { defineOp, OpError } from "./types";
import { logWebhook, webhookOutcome } from "./webhook-log";

export const PlaidWebhookInput = z.object({
  rawBody: z.string(),
  verification: z.string().max(8192).nullable(),
});

export const webhook = defineOp({
  access: "public",
  input: PlaidWebhookInput,
  run: async (ctx, { rawBody, verification }) => {
    configureBankingEnv(ctx.env.vars);
    let event: PlaidWebhookEvent = {};
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (parsed && typeof parsed === "object") event = parsed as PlaidWebhookEvent;
    } catch {
      // Rejected below (a genuine webhook is JSON).
    }
    const type = `${event.webhook_type ?? ""}.${event.webhook_code ?? ""}`;
    const reject = (status: number, why: string) => {
      logWebhook({ gateway: "plaid", type, id: "", verified: false, outcome: `rejected (${why})` });
      return new OpError(status, status === 413 ? "Payload too large" : "Invalid webhook");
    };
    if (rawBody.length > PLAID_WEBHOOK_MAX_BYTES) throw reject(413, "too large");
    const why = await verifyPlaidWebhook({
      rawBody,
      token: verification,
      // Without Plaid credentials there is no key to check against: rejected.
      getKey: (keyId) => getPlaidWebhookKey(ctx.db, keyId).catch(() => null),
    });
    if (why) throw reject(400, why);
    if (!event.webhook_type) throw reject(400, "not a Plaid webhook");

    const result = handlePlaidWebhookEvent(
      { db: ctx.db, recordEvent: ctx.services.recordEvent },
      event,
    );
    // A sync is due now: the alarm runs it, so Plaid isn't kept waiting for the bank.
    if ("action" in result && (result.action === "sync" || result.action === "repaired"))
      await ctx.services.scheduleAlarm?.(Date.now());
    logWebhook({
      gateway: "plaid",
      type,
      id: "",
      verified: true,
      outcome: "action" in result ? result.action : webhookOutcome(result),
    });
    return result;
  },
});
