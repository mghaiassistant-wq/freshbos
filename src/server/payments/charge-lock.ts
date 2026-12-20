/**
 * One charge at a time per invoice, across every path that can take money for it: the share page's
 * and the portal's Stripe Checkout, PayPal, the portal's saved-method charge (one invoice or several),
 * staff's Charge Card (a typed card or the saved method) and AutoPay (its first charge and its
 * retries). Each runs its checks, closes whatever else could be paid (an open Checkout, an open Charge
 * Card PaymentIntent) and starts its own charge while holding the invoice, so no other path can start
 * one in between (tommyent's reviews of #558, #597 and #619).
 *
 * The Durable Object runs every request and its alarm in one isolate, so an in-memory queue is enough
 * for the awaits; what outlives a request (a pending saved charge, an open Checkout, an open Charge
 * Card PaymentIntent) is kept on the invoice and read again inside the hold. The queue is kept per
 * database (perDatabase): another business's object in the same isolate has its own, and an invoice
 * id in one business never holds up the other's.
 */
import { perDatabase } from "../runtime/per-database";

const queueOf = perDatabase(() => new Map<string, Promise<unknown>>());

/** Runs `fn` once every earlier call for `key` in this database has settled. */
export function oneAtATime<T>(db: object, key: string, fn: () => Promise<T>): Promise<T> {
  const queue = queueOf(db);
  const next = (queue.get(key) ?? Promise.resolve()).then(fn, fn);
  const done = next.catch(() => undefined);
  queue.set(key, done);
  void done.then(() => {
    if (queue.get(key) === done) queue.delete(key);
  });
  return next;
}

/** Holds every key (sorted, so two callers can't wait on each other) while `fn` runs. */
export function oneAtATimeAll<T>(db: object, keys: string[], fn: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  const run = (i: number): Promise<T> =>
    i >= sorted.length ? fn() : oneAtATime(db, sorted[i], () => run(i + 1));
  return run(0);
}
