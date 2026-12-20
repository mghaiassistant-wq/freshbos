// The amount Add a Payment starts with. FreshBooks: "the Amount will be populated with the full
// outstanding total, the full deposit, or the next available payment schedule"
// (support.freshbooks.com, "How do I add, edit, or delete a payment?").
import { depositProgress, requestedDepositMinor } from "../../../shared/deposit";
import { currencyMinor, formatCurrencyMinor } from "../../../shared/money";
import type { PaperLineItem } from "../../components/kit/PaperDocument";
import { invoiceScheduleRows, lateFeeMinorOf } from "./schedule";

export type PaymentPrefill = {
  amount: number;
  /** Why this amount: the whole balance, the deposit still due, or the next installment. */
  kind: "balance" | "deposit" | "installment";
  /** For "installment": its number (1-based) and how many there are. */
  position?: number;
  count?: number;
};

export function paymentPrefill(input: {
  rawJson: unknown;
  lines?: PaperLineItem[];
  amount: unknown;
  outstanding: unknown;
  today: string;
  currency?: string | null;
}): PaymentPrefill {
  const totalMinor = currencyMinor(String(input.amount ?? 0), input.currency);
  const outstandingMinor = Math.max(
    0,
    currencyMinor(String(input.outstanding ?? input.amount ?? 0), input.currency),
  );
  const balance: PaymentPrefill = {
    amount: Number(formatCurrencyMinor(outstandingMinor, input.currency)),
    kind: "balance",
  };
  if (outstandingMinor <= 0) return balance;

  // A payment schedule: what is still owed on its next installment.
  const rows = invoiceScheduleRows({
    rawJson: input.rawJson,
    lines: input.lines ?? [],
    amount: input.amount,
    outstanding: input.outstanding,
    today: input.today,
    currency: input.currency,
  });
  if (rows?.length) {
    const next = rows.find((r) => currencyMinor(r.due, input.currency) > 0);
    if (!next) return balance;
    const dueMinor = Math.min(currencyMinor(next.due, input.currency), outstandingMinor);
    return {
      amount: Number(formatCurrencyMinor(dueMinor, input.currency)),
      kind: dueMinor < outstandingMinor ? "installment" : "balance",
      position: next.position,
      count: rows.length,
    };
  }

  // A deposit not yet paid in full: the rest of the deposit (payments count toward it first). A
  // percentage deposit is of the total without late fees, as the client portal has it (#427).
  const deposit = requestedDepositMinor(
    input.rawJson,
    totalMinor - lateFeeMinorOf(input.lines ?? [], input.currency),
    { currencyCode: input.currency },
  );
  const paidMinor = Math.max(0, totalMinor - outstandingMinor);
  const { dueMinor } = depositProgress(deposit.amountMinor, paidMinor);
  if (dueMinor > 0 && dueMinor < outstandingMinor)
    return { amount: Number(formatCurrencyMinor(dueMinor, input.currency)), kind: "deposit" };
  return balance;
}
