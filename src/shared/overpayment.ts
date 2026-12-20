/**
 * An invoice's payments split into what paid the invoice and what went over (FreshBooks: an
 * overpayment becomes the client's credit, and the invoice shows the total as paid, not more).
 * `applied` is never more than the total; `overpaid` is the rest. Worked in cents.
 */
export function splitInvoicePayments(
  paid: number,
  total: number,
): { applied: number; overpaid: number } {
  const paidCents = Math.round((Number.isFinite(paid) ? paid : 0) * 100);
  const totalCents = Math.max(0, Math.round((Number.isFinite(total) ? total : 0) * 100));
  const appliedCents = Math.min(paidCents, totalCents);
  return { applied: appliedCents / 100, overpaid: Math.max(0, paidCents - appliedCents) / 100 };
}
