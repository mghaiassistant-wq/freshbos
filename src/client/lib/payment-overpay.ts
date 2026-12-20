import { toThousandths } from "../../shared/money";

/**
 * How much of a payment would become Overpayment credit, in thousandths (0 when none; exact for
 * KWD's fils too), for the Payments
 * page's "Record it anyway?" confirm. A new payment can cover the invoice's balance. An edited
 * payment can also cover what it already pays on that invoice (it's part of the balance already
 * taken), so editing $1,000 to $1,200 on a $1,000 invoice is $200 of credit (#360).
 */
export function overpaymentThousandths(input: {
  amount: number | string;
  invoiceSourceId: string;
  invoiceOutstanding: number | string | null | undefined;
  /** The payment as the edit form loaded it; null for a new payment. */
  editing: { invoiceSourceId: string | null; amount: number | string | null } | null;
}): { owedThousandths: number; extraThousandths: number } {
  const already =
    input.editing && input.editing.invoiceSourceId === input.invoiceSourceId
      ? toThousandths(input.editing.amount ?? 0)
      : 0;
  const owedThousandths = Math.max(0, toThousandths(input.invoiceOutstanding ?? 0)) + already;
  return {
    owedThousandths,
    extraThousandths: Math.max(0, toThousandths(input.amount) - owedThousandths),
  };
}
