/**
 * After a FreshBooks re-import marks records deleted in FreshBooks as deleted here (#389), the
 * balances that depend on them are worked out again: an invoice's paid and outstanding amounts
 * once a payment goes, a credit's remaining amount, a bill's paid amount, and the client's totals.
 */
import type { DatabaseClient } from "../../db/client";
import type { JsonRecord } from "../../importers/context";
import {
  recomputeBillPaid,
  recomputeClientBalances,
  recomputeCreditNoteBalance,
  recomputeInvoiceBalances,
} from "../repositories/resources";

const idOf = (v: unknown): string | null =>
  v === undefined || v === null || v === "" || v === 0 || v === "0" ? null : String(v);

export function refreshAfterFreshBooksDeletions(
  db: DatabaseClient,
  endpointId: string,
  records: JsonRecord[],
): void {
  const invoices = new Set<string>();
  const credits = new Set<string>();
  const bills = new Set<string>();
  const clients = new Set<string>();
  for (const raw of records) {
    const client = idOf(raw.clientid ?? raw.customerid);
    if (client) clients.add(client);
    if (endpointId === "payments") {
      const invoice = idOf(raw.invoiceid);
      if (invoice) invoices.add(invoice);
      const credit = idOf(raw.creditid);
      if (credit) credits.add(credit);
    }
    if (endpointId === "billPayments") {
      const bill = idOf(raw.billid);
      if (bill) bills.add(bill);
    }
  }
  for (const id of invoices) recomputeInvoiceBalances(db, id);
  for (const id of credits) recomputeCreditNoteBalance(db, id);
  for (const id of bills) recomputeBillPaid(db, id);
  for (const id of clients) recomputeClientBalances(db, id);
}
