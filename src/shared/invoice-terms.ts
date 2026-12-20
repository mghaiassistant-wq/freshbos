/**
 * Payment terms (#735, FreshBooks' "Payment Due"): how many days after it's issued a new invoice is
 * due. The business sets a default (Settings → Invoices: Due on receipt, Net 15, Net 30, or any
 * number of days up to a year), and a client can have their own. Every place that picks a due date
 * for a new invoice uses it: New Invoice, Convert to Invoice, Generate Invoice from time, new
 * recurring templates, and the API and MCP when no due date is sent.
 */
import { addIsoDays, isIsoDate } from "./late-payments";

/** Net 30: the default until the business chooses another. */
export const DEFAULT_INVOICE_DUE_DAYS = 30;
export const MAX_PAYMENT_TERMS_DAYS = 365;

/** The terms offered in pickers (days); any other whole number of days up to a year is allowed too. */
export const PAYMENT_TERMS_CHOICES = [0, 7, 10, 15, 30, 45, 60, 90] as const;

/** Where a client keeps their own terms (in the client's raw record). */
export const CLIENT_PAYMENT_TERMS_KEY = "payment_terms_days";

/** Whole days from 0 to 365, or null when the value isn't one (empty means "not set"). */
export function normalizePaymentTermsDays(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_PAYMENT_TERMS_DAYS) return null;
  return n;
}

/** "Due on receipt", "Net 30". */
export function paymentTermsLabel(days: number): string {
  return days === 0 ? "Due on receipt" : `Net ${days}`;
}

/** A client's own terms, from their raw record, or null when they use the business's. */
export function clientPaymentTermsDays(clientRaw: unknown): number | null {
  if (typeof clientRaw !== "object" || clientRaw === null) return null;
  return normalizePaymentTermsDays(
    (clientRaw as Record<string, unknown>)[CLIENT_PAYMENT_TERMS_KEY],
  );
}

/** The terms a new invoice for this client gets: the client's own, else the business's, else Net 30. */
export function effectivePaymentTermsDays(businessDays: unknown, clientRaw?: unknown): number {
  return (
    clientPaymentTermsDays(clientRaw) ??
    normalizePaymentTermsDays(businessDays) ??
    DEFAULT_INVOICE_DUE_DAYS
  );
}

/** The default due date for an invoice issued on `issueDate` (YYYY-MM-DD), `days` later. */
export function defaultInvoiceDueDate(
  issueDate: string,
  days: number = DEFAULT_INVOICE_DUE_DAYS,
): string {
  const day = issueDate.slice(0, 10);
  return isIsoDate(day) ? addIsoDays(day, days) : issueDate;
}
