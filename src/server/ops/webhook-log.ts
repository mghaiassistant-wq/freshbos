/**
 * One log line per webhook (Stripe, PayPal, Plaid), so an operator can see them arrive in the
 * Worker's logs (`pnpm exec cf observability tail --worker freshbos`). Only the gateway, the event
 * type and id, whether it was verified, and what Freshbos did: never the payload, which can hold
 * client names, emails and amounts.
 */
export type WebhookLogEntry = {
  gateway: "stripe" | "paypal" | "plaid";
  type: string;
  id: string;
  verified: boolean;
  /** What happened: "processed", "ignored", "duplicate", "rejected", "error: …". */
  outcome: string;
};

const clean = (value: string, max: number) => value.replaceAll(/[^\w.:\-]/g, "").slice(0, max);

export function webhookLogLine(entry: WebhookLogEntry): string {
  return `[webhook] ${entry.gateway} ${clean(entry.type, 80) || "(no type)"} ${
    clean(entry.id, 100) || "(no id)"
  } ${entry.verified ? "verified" : "not verified"}: ${entry.outcome.slice(0, 200)}`;
}

export function logWebhook(entry: WebhookLogEntry): void {
  console.info(webhookLogLine(entry));
}

/** "ignored", "duplicate" or "processed", from an op's webhook answer. */
export function webhookOutcome(result: unknown): string {
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    if (r.ignored) return "ignored";
    if (r.duplicate) return "duplicate";
  }
  return "processed";
}
