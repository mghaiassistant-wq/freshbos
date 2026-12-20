/**
 * Every Stripe and PayPal request gives up after a set time (#659), as webhook deliveries, email and
 * Plaid already do. Payment paths call them while holding the invoice (payments/charge-lock.ts), so
 * a request that never answered would hold that invoice's next payment, AutoPay retry or Charge Card
 * for as long as the request lived.
 *
 * A request that timed out may still have been carried out (a charge Stripe made but whose answer
 * didn't arrive): callers treat it like a lost connection, never like a decline. Charges are asked
 * again with the same idempotency key (Stripe) or request id (PayPal), and otherwise the invoice
 * stays pending until the webhook or the alarm's reconcile says what happened.
 */

/** How long a Stripe or PayPal request may take, in milliseconds. Tests shorten it. */
export const GATEWAY_TIMEOUT_MS = { stripe: 25_000, paypal: 25_000 };

export class GatewayTimeoutError extends Error {
  readonly timeout = true;
  constructor(gateway: "Stripe" | "PayPal", ms: number) {
    super(`${gateway} didn't answer within ${Math.round(ms / 1000)} seconds`);
  }
}

/**
 * fetch with a deadline that covers the response body too, read as JSON (`{}` when it isn't). Throws
 * GatewayTimeoutError when the deadline passes, or fetch's own error when the network fails.
 */
export async function gatewayFetch(
  gateway: "Stripe" | "PayPal",
  url: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; json: Record<string, any> }> {
  const ms = gateway === "Stripe" ? GATEWAY_TIMEOUT_MS.stripe : GATEWAY_TIMEOUT_MS.paypal;
  const signal = AbortSignal.timeout(ms);
  try {
    const resp = await fetch(url, { ...init, signal });
    const text = await resp.text();
    let json: Record<string, any> = {};
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === "object") json = parsed as Record<string, any>;
    } catch {
      // Not JSON (an HTML error page): the status says what happened.
    }
    return { ok: resp.ok, status: resp.status, json };
  } catch (err) {
    if (signal.aborted) throw new GatewayTimeoutError(gateway, ms);
    throw err;
  }
}
