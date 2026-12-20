// Expenses → Bulk Actions → Generate Invoice (FreshBooks: select expenses, then Bulk Actions →
// Generate Invoice, https://support.freshbooks.com/hc/en-us/articles/231963968). The selected
// expenses become the lines of one new invoice for their client, each at its total plus markup.
import { isUnbilledBillableExpense, unbilledExpenseLines } from "../../shared/project-expenses";
import type { ProjectExpenseRow } from "../../shared/project-expenses";

type Row = ProjectExpenseRow & { client_source_id?: string | null };

/** The new invoice's body for the selected expenses, or why they can't go on one invoice. */
export function bulkExpenseInvoice(
  rows: Row[],
  baseCurrency: string,
): { error: string } | { body: Record<string, unknown> } {
  if (rows.length === 0) return { error: "Select the expenses to invoice." };
  if (!rows.every(isUnbilledBillableExpense))
    return {
      error:
        "Only billable expenses that aren't on an invoice yet can be invoiced. Mark them billable first.",
    };
  const clients = new Set(rows.map((r) => String(r.client_source_id ?? "")));
  if (clients.has("")) return { error: "Assign the selected expenses to a client first." };
  if (clients.size > 1) return { error: "Select expenses for one client at a time." };
  const currencies = new Set(
    rows.map((r) => String(r.currency_code || baseCurrency).toUpperCase()),
  );
  if (currencies.size > 1) return { error: "Select expenses in one currency at a time." };
  const currencyCode = [...currencies][0];
  const { lines } = unbilledExpenseLines(rows, currencyCode);
  return {
    body: {
      clientSourceId: [...clients][0],
      currencyCode,
      lines: lines.map(({ modernTimeEntries: _unused, ...l }) => l),
    },
  };
}
