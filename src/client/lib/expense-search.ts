/**
 * URL search params of the /expenses list, so Back from another page and a copied link bring the
 * list back as it was (QA R6 bug 5): the table's search, sort and paging (list-url-state.ts) and
 * Advanced Search.
 *
 *   /expenses?billable=billable&client=<clientSourceId>&from=2026-02-01&to=2026-02-28&page=2
 */
import { validateListUrlState } from "../components/kit/list-url-state";
import type { ListUrlState } from "../components/kit/list-url-state";

export type ExpenseListFilters = {
  /** Category name (or Uncategorized); a parent category includes its sub-categories. */
  category?: string;
  /** "include": list archived expenses with the active ones (the dashboard's Spending links, #566). */
  archived?: "include";
  /** Client source id. */
  client?: string;
  billable?: "billable" | "non-billable";
  receipt?: "with-receipt" | "no-receipt";
  /** Dated on or after (YYYY-MM-DD). */
  from?: string;
  /** Dated on or before (YYYY-MM-DD). */
  to?: string;
  /** Merchant (vendor) contains. */
  merchant?: string;
  /** Currency code: only expenses in that currency (the dashboard's Spending links, #636). */
  currency?: string;
};

export type ExpenseListSearch = ListUrlState & ExpenseListFilters;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function str(value: unknown, max = 200): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

/** Keeps only well-formed params; anything else is dropped rather than rejected. */
export function validateExpenseListSearch(search: Record<string, unknown>): ExpenseListSearch {
  const out: ExpenseListSearch = { ...validateListUrlState(search) };
  const category = str(search.category);
  if (category) out.category = category;
  if (search.archived === "include") out.archived = "include";
  const client = str(search.client, 100);
  if (client) out.client = client;
  if (search.billable === "billable" || search.billable === "non-billable")
    out.billable = search.billable;
  if (search.receipt === "with-receipt" || search.receipt === "no-receipt")
    out.receipt = search.receipt;
  const from = str(search.from);
  if (from && ISO_DATE.test(from)) out.from = from;
  const to = str(search.to);
  if (to && ISO_DATE.test(to)) out.to = to;
  const merchant = str(search.merchant);
  if (merchant) out.merchant = merchant;
  const currency = str(search.currency, 3);
  if (currency && /^[A-Za-z]{3}$/.test(currency)) out.currency = currency.toUpperCase();
  return out;
}
