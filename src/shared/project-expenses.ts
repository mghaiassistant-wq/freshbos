// Billable expenses as invoice lines: for "Generate Invoice" on a project, and for a client's
// unbilled expenses added to any invoice. Shared by the server (src/server/ops/projects.ts) and the
// app, so both bill the same lines.
import { moneyDecimals, parseMinor, withMarkupMinor } from "./money";

/** An expense row as the expenses table (or GET /api/expenses) gives it. */
export type ProjectExpenseRow = {
  source_id?: string | null;
  sourceId?: string | null;
  project_source_id?: string | null;
  invoice_source_id?: string | null;
  billable?: boolean | number | null;
  visibility_state?: number | null;
  status?: number | null;
  currency_code?: string | null;
  amount?: string | number | null;
  markup_percent?: string | number | null;
  vendor?: string | null;
  category_name?: string | null;
  date?: string | null;
  notes?: string | null;
};

/** True for an expense that can still be billed: billable, not deleted, not on an invoice. */
export function isUnbilledBillableExpense(e: ProjectExpenseRow): boolean {
  return (
    Boolean(e.billable) &&
    Number(e.visibility_state ?? 0) === 0 &&
    Number(e.status ?? 0) < 2 &&
    !e.invoice_source_id
  );
}

/**
 * One invoice line per unbilled billable expense in the invoice currency: the expense total plus
 * its markup. The server marks each expense billed when the invoice is saved. `otherCurrency`
 * counts the billable expenses in another currency (left off: FreshBooks only rebills an expense
 * on an invoice in the same currency).
 */
export function unbilledExpenseLines(expenses: ProjectExpenseRow[], currency: string) {
  const rows = expenses.filter(isUnbilledBillableExpense);
  const inCurrency = rows.filter(
    (e) => String(e.currency_code ?? currency).toUpperCase() === currency.toUpperCase(),
  );
  const lines = inCurrency.map((e) => {
    const markup = Number(e.markup_percent ?? 0) || 0;
    return {
      name: e.vendor || e.category_name || "Expense",
      description: [e.date, e.notes, markup > 0 ? `incl. ${markup}% markup` : ""]
        .filter(Boolean)
        .join(" · "),
      qty: 1,
      unitCost: expenseBilledAmount(e, currency),
      modernTimeEntries: [] as string[],
      expenseSourceId: String(e.source_id ?? e.sourceId ?? ""),
    };
  });
  return { lines, otherCurrency: rows.length - inCurrency.length };
}

/**
 * What a billable expense bills: its total plus its markup percent, rounded to the currency's minor
 * unit (the cent, the fils for KWD and the other three-decimal currencies, or the whole yen: #460, #616).
 */
export function expenseBilledAmount(
  e: {
    amount?: string | number | null;
    markup_percent?: string | number | null;
    currency_code?: string | null;
  },
  currency?: string | null,
): number {
  const markup = Number(e.markup_percent ?? 0) || 0;
  // In the decimals the currency keeps, as its invoice line rounds: ¥1,001 + 15% bills ¥1,151 (#616).
  const d = moneyDecimals(e.currency_code || currency);
  return withMarkupMinor(parseMinor(e.amount, d), markup > 0 ? markup : 0) / 10 ** d;
}

/** A project's unbilled billable expenses as invoice lines (Generate Invoice on a project). */
export function billableExpenseLines(
  expenses: ProjectExpenseRow[],
  projectSourceId: string,
  currency: string,
) {
  return unbilledExpenseLines(
    expenses.filter((e) => String(e.project_source_id ?? "") === projectSourceId),
    currency,
  );
}
