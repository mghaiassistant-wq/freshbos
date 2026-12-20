/**
 * Double-submit safety for refunds. Each refund attempt has a request id that the server stores on
 * the refund and sends to the gateway as its idempotency key. When a refund request gets no clear
 * answer (a 502 page, a dropped connection), the id is kept for that payment, in this browser, until
 * the refund is seen: reopening the Refund form reuses it, so sending it again returns the first
 * refund instead of making a second one.
 */
import { ApiError } from "./api";

const PREFIX = "freshbos:refund-request:";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The id left by an unanswered refund of this payment, if any. */
export function pendingRefundRequest(paymentSourceId: string, store = storage()): string | null {
  return store?.getItem(PREFIX + paymentSourceId) ?? null;
}

export function rememberRefundRequest(
  paymentSourceId: string,
  requestId: string,
  store = storage(),
): void {
  try {
    store?.setItem(PREFIX + paymentSourceId, requestId);
  } catch {
    // Storage full or blocked: the in-memory id still protects retries from this form.
  }
}

export function forgetRefundRequest(paymentSourceId: string, store = storage()): void {
  store?.removeItem(PREFIX + paymentSourceId);
}

/**
 * Whether a failed refund request may still have refunded. A JSON answer from Freshbos is final
 * unless it says `uncertain` (the gateway didn't answer); a network error, or a 5xx with no JSON
 * (a proxy's error page), may have happened after the refund was made.
 */
export function refundOutcomeUnknown(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  const body = err.body;
  if (body && typeof body === "object") {
    const uncertain = (body as Record<string, unknown>).uncertain;
    if (typeof uncertain === "boolean") return uncertain;
    return err.status >= 500;
  }
  return err.status >= 500 || err.status === 0;
}
