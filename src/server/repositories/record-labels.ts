/**
 * Short names for money records, shared by the General Ledger, Reconcile and the Bank
 * Reconciliation Summary (QA round 3): a bill payment names its vendor and bill, a payment its
 * client and invoice, a credit refund its client and credit, instead of a bare "Bill payment".
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { billPayments, billVendors, bills, clients } from "../../db/schema";

type ClientRow = typeof clients.$inferSelect;

/** A client's display name (organization, else first and last name), or null. */
export function clientDisplayName(c: Partial<ClientRow> | undefined | null): string | null {
  if (!c) return null;
  const org = (c.organization ?? "").trim();
  if (org) return org;
  const person = [c.firstName, c.lastName]
    .map((x) => (x ?? "").trim())
    .filter(Boolean)
    .join(" ");
  return person || (c.email ?? "").trim() || null;
}

function billPaymentLabelOf(
  vendor: string | null,
  bill: { id: string; number: string | null } | null,
) {
  const billRef = bill ? `Bill #${bill.number || bill.id}` : null;
  const detail = [vendor, billRef].filter(Boolean).join(", ");
  return detail ? `Bill payment — ${detail}` : "Bill payment";
}

/** One bill payment's label (see billPaymentLabels for many). */
export function billPaymentLabel(db: DatabaseClient, sourceId: string): string {
  const p = db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
  if (!p) return "Bill payment";
  const bill = p.billSourceId
    ? db.select().from(bills).where(eq(bills.sourceId, p.billSourceId)).get()
    : undefined;
  const vendorId = p.vendorSourceId ?? bill?.vendorSourceId ?? null;
  const vendor = vendorId
    ? (
        db.select().from(billVendors).where(eq(billVendors.sourceId, vendorId)).get()?.name ?? ""
      ).trim()
    : "";
  return billPaymentLabelOf(
    vendor || null,
    bill ? { id: bill.sourceId, number: bill.billNumber } : null,
  );
}

/** "Bill payment — Example Landlord, Bill #RENT-01" for each bill payment, by source id. */
export function billPaymentLabels(db: DatabaseClient): (sourceId: string) => string {
  let cache: Map<string, string> | null = null;
  return (sourceId: string) => {
    if (!cache) {
      const vendorName = new Map(
        db
          .select({ id: billVendors.sourceId, name: billVendors.name })
          .from(billVendors)
          .all()
          .map((v) => [v.id, (v.name ?? "").trim()]),
      );
      const billById = new Map(
        db
          .select({ id: bills.sourceId, number: bills.billNumber, vendor: bills.vendorSourceId })
          .from(bills)
          .all()
          .map((b) => [b.id, b]),
      );
      cache = new Map();
      for (const p of db
        .select({
          id: billPayments.sourceId,
          bill: billPayments.billSourceId,
          vendor: billPayments.vendorSourceId,
        })
        .from(billPayments)
        .all()) {
        const bill = p.bill ? billById.get(p.bill) : undefined;
        const vendor = vendorName.get(p.vendor ?? bill?.vendor ?? "") || null;
        cache.set(p.id, billPaymentLabelOf(vendor, bill ?? null));
      }
    }
    return cache.get(sourceId) ?? "Bill payment";
  };
}
