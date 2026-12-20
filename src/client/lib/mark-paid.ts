import { storedMoney } from "../../shared/money";
import { ApiError } from "./api";

export type MarkPaidInvoice = {
  sourceId: string;
  clientSourceId?: string | null;
  currencyCode?: string | null;
  /** The balance the list loaded. */
  outstanding?: string | number | null;
  amount?: string | number | null;
};

export type MarkPaidResult = { status: "paid"; amount: string } | { status: "already_paid" };

type Send = (path: string, method: string, body: unknown) => Promise<unknown>;

function balanceChanged(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body as { code?: unknown; outstanding?: unknown } | null;
  return body && body.code === "balance_changed" ? String(body.outstanding ?? "0") : null;
}

/**
 * Marks one invoice paid in full: records what it owes now, not what the list loaded (#360). The
 * request carries the loaded balance as `expectedOutstanding`; when a payment came in since, the
 * server answers 409 balance_changed with the current balance, and this pays that instead (or
 * nothing, when it's already paid), so no stale amount turns into an Overpayment credit.
 */
export async function markInvoicePaid(
  send: Send,
  inv: MarkPaidInvoice,
  fields: { date: string; type: string; note: string; sendClientNotification?: boolean },
  /** Stop, recording nothing, when the balance has risen above this (bulk Add Payments, #427). */
  atMost?: string,
): Promise<MarkPaidResult | { status: "balance_changed"; outstanding: string }> {
  // At the currency's scale: a KWD balance of 0.002 is 0.002, not 0.00 (#460).
  const cur = inv.currencyCode;
  let amount = storedMoney(inv.outstanding ?? inv.amount ?? 0, cur);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (Number(amount) <= 0) return { status: "already_paid" };
    if (atMost !== undefined && Number(amount) > Number(atMost))
      return { status: "balance_changed", outstanding: amount };
    try {
      await send("/api/resources/payments", "POST", {
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        amount,
        expectedOutstanding: amount,
        currencyCode: inv.currencyCode || undefined,
        ...fields,
      });
      return { status: "paid", amount };
    } catch (err) {
      const current = balanceChanged(err);
      if (current === null) throw err;
      amount = storedMoney(current, cur);
    }
  }
  throw new Error(`Invoice ${inv.sourceId}'s balance keeps changing. Reload and try again.`);
}

export type BulkPaymentEntry = {
  date: string;
  type: string;
  note: string;
  /** The amount to record, as typed. */
  amount: string;
  sendClientNotification?: boolean;
};

export type BulkPaymentResult =
  | { status: "paid"; amount: string }
  | { status: "already_paid" }
  /** The amount was typed against a balance that has moved since: nothing was recorded. */
  | { status: "balance_changed"; outstanding: string };

/**
 * One row of bulk Add a Payment (#360, FreshBooks' bulk payments). A row left at the invoice's full
 * balance pays whatever it owes now (as Mark as Paid), when that hasn't risen above what was shown. An amount the user typed is recorded only if
 * the balance is still the one they saw; otherwise nothing is recorded and the new balance is
 * returned, so a payment that landed meanwhile never turns a typed amount into an overpayment.
 */
export async function recordBulkPayment(
  send: Send,
  inv: MarkPaidInvoice,
  entry: BulkPaymentEntry,
): Promise<BulkPaymentResult> {
  const cur = inv.currencyCode;
  const listed = storedMoney(inv.outstanding ?? inv.amount ?? 0, cur);
  const amount = storedMoney(entry.amount, cur);
  const fields = {
    date: entry.date,
    type: entry.type,
    note: entry.note,
    ...(entry.sendClientNotification ? { sendClientNotification: true } : {}),
  };
  // A row left at the balance pays what the invoice owes now, but only when that is no more than
  // the list showed: a balance that rose (a payment deleted meanwhile) is reported, not paid (#427).
  if (amount === listed) return markInvoicePaid(send, inv, fields, listed);
  try {
    await send("/api/resources/payments", "POST", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount,
      expectedOutstanding: listed,
      currencyCode: inv.currencyCode || undefined,
      ...fields,
    });
    return { status: "paid", amount };
  } catch (err) {
    const current = balanceChanged(err);
    if (current === null) throw err;
    if (Number(current) <= 0) return { status: "already_paid" };
    return { status: "balance_changed", outstanding: storedMoney(current, cur) };
  }
}
