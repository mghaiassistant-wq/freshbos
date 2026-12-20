/**
 * URL search params of the /invoices list, so filters can be linked to (the dashboard's
 * outstanding and aging widgets) and survive a reload. Validated by the route's `validateSearch`.
 *
 *   /invoices?bucket=overdue&currency=EUR
 *   /invoices?aging=31-60&currency=EUR
 *   /invoices?status=draft&client=<clientSourceId>&from=2026-01-01&to=2026-03-31
 *   /invoices?q=acme&sort=amount&dir=asc&page=3&per=15&cur=EUR&view=archived
 *
 * The table's search, sort, page and page size (q, sort, dir, page, per) are ListTable's
 * (src/client/components/kit/list-url-state.ts), so Back from an invoice brings the list back.
 */
import { AGING_RANGES } from "../../shared/receivables";
import type { AgingKey } from "../../shared/receivables";
import { validateListUrlState } from "../components/kit/list-url-state";
import type { ListUrlState } from "../components/kit/list-url-state";

// The aging ranges live with the receivables rule (src/shared/receivables.ts).
export { AGING_RANGES, agingRangeFor } from "../../shared/receivables";
export type { AgingKey } from "../../shared/receivables";

export const INVOICE_BUCKETS = ["overdue", "outstanding", "draft"] as const;
export type InvoiceBucket = (typeof INVOICE_BUCKETS)[number];

export type InvoiceListSearch = Omit<ListUrlState, "view"> & {
  /** The archived or deleted invoices instead of the active ones. */
  view?: "archived" | "deleted";
  /** Advanced Search → Currency: only invoices in this currency (not the cards' `currency`). */
  cur?: string;
  /** KPI bucket. Scoped to `currency` (the KPI currency). */
  bucket?: InvoiceBucket;
  /** Outstanding invoices that are this many days past due. Scoped to `currency`. */
  aging?: AgingKey;
  /** ISO 4217 code of the KPI currency. Defaults to the business currency. */
  currency?: string;
  /** Display status, e.g. "overdue", "paid", "draft". */
  status?: string;
  /** Client source id. */
  client?: string;
  /** Created on or after (YYYY-MM-DD). */
  from?: string;
  /** Created on or before (YYYY-MM-DD). */
  to?: string;
  /** Recurring template source id: the invoices it made ("View invoices from this template"). */
  template?: string;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Za-z]{3}$/;

function str(value: unknown, max = 100): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

/** Keeps only well-formed params; anything else is dropped rather than rejected. */
export function validateInvoiceListSearch(search: Record<string, unknown>): InvoiceListSearch {
  const out: InvoiceListSearch = { ...validateListUrlState(search) };
  const cur = str(search.cur);
  if (cur && CURRENCY.test(cur)) out.cur = cur.toUpperCase();
  const bucket = str(search.bucket);
  if (bucket && (INVOICE_BUCKETS as readonly string[]).includes(bucket))
    out.bucket = bucket as InvoiceBucket;
  const aging = str(search.aging);
  if (aging && AGING_RANGES.some((r) => r.key === aging)) out.aging = aging as AgingKey;
  const currency = str(search.currency);
  if (currency && CURRENCY.test(currency)) out.currency = currency.toUpperCase();
  const status = str(search.status, 40);
  if (status) out.status = status.toLowerCase();
  const client = str(search.client);
  if (client) out.client = client;
  const from = str(search.from);
  if (from && ISO_DATE.test(from)) out.from = from;
  const to = str(search.to);
  if (to && ISO_DATE.test(to)) out.to = to;
  const template = str(search.template);
  if (template) out.template = template;
  return out;
}

/** The invoices a recurring template made (`template` search param), or every row without one. */
export function invoicesFromTemplate<T extends { recurringProfileSourceId?: string | null }>(
  rows: T[],
  template: string | undefined,
): T[] {
  return template ? rows.filter((r) => r.recurringProfileSourceId === template) : rows;
}

/**
 * How the list names the template it's filtered to: its number and client ("0000003 · Acme Inc."),
 * else its description, else the id while it loads.
 */
export function templateFilterLabel(
  template: string,
  tpl: { profileNumber?: string | null; description?: string | null } | null | undefined,
  clientName?: string | null,
): string {
  const number = tpl?.profileNumber || template;
  const detail = clientName || tpl?.description || "";
  return detail ? `${number} · ${detail}` : number;
}
