/**
 * Mark as Bill Payment (#303): expenses can only pay a bill from their own vendor. FreshBooks offers
 * it "for the selected expenses of one vendor and currency". An expense names its vendor as text
 * (the merchant); a bill links a vendor record. They match by the vendor's id when the expense
 * carries one, or by the exact name (ignoring case and repeated spaces).
 */

const normalize = (name: string | null | undefined) =>
  (name ?? "").trim().replaceAll(/\s+/g, " ").toLowerCase();

export type ExpenseVendorRef = { vendor?: string | null; vendorSourceId?: string | null };
export type BillVendorRef = { vendorSourceId?: string | null; vendorName?: string | null };

/** The vendor an expense is from, as a comparable key ("" when it names none). */
export function expenseVendorKey(e: ExpenseVendorRef): string {
  return normalize(e.vendor);
}

/** True when the bill is from the expense's vendor. */
export function isSameVendor(expense: ExpenseVendorRef, bill: BillVendorRef): boolean {
  const expenseVendorId = (expense.vendorSourceId ?? "").trim();
  const billVendorId = (bill.vendorSourceId ?? "").trim();
  if (expenseVendorId && expenseVendorId === billVendorId) return true;
  const name = normalize(expense.vendor);
  return name !== "" && name === normalize(bill.vendorName);
}
