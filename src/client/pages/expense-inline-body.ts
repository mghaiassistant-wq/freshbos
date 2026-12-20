// The body the inline "+ New Expense" panel on the Expenses page POSTs, to the duplicate check
// (#301) and then to create the expense. Kept apart from the page so a test can check the server
// accepts exactly what the panel sends.

import { storedMoney } from "../../shared/money";

export type InlineExpenseFields = {
  vendor: string;
  category: { id: string; name: string } | null;
  date: string;
  clientId: string;
  projectId: string;
  notes: string;
  amount: number;
  currency: string;
  billable: boolean;
  tax: { name: string; percent: number | null } | null;
  /** The tax amount typed in (0 when blank). */
  taxAmount: number;
  taxInclusive: boolean;
};

export function inlineExpenseBody(f: InlineExpenseFields): Record<string, unknown> {
  const vendor = f.vendor.trim();
  return {
    vendor,
    title: vendor,
    ...(f.category
      ? {
          category_name: f.category.name,
          categorySourceId: f.category.id,
          category_source_id: f.category.id,
        }
      : {}),
    date: f.date,
    client_source_id: f.clientId || null,
    clientSourceId: f.clientId || null,
    projectSourceId: f.projectId || null,
    notes: f.notes.trim(),
    amount: f.amount,
    currency_code: f.currency,
    currencyCode: f.currency,
    billable: f.billable ? 1 : 0,
    ...(f.tax
      ? {
          taxName1: f.tax.name,
          ...(f.tax.percent !== null ? { taxPercent1: String(f.tax.percent) } : {}),
        }
      : {}),
    // An explicit amount wins; with a rate and no amount the server derives it from the rate.
    ...(f.taxAmount > 0 ? { taxAmount1: storedMoney(f.taxAmount, f.currency) } : {}),
    // Pre-tax entry: the server adds the tax on top of the entered amount.
    ...(f.tax || f.taxAmount > 0 ? { taxInclusive: f.taxInclusive } : {}),
  };
}
