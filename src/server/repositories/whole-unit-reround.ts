/**
 * Open invoices in a whole-unit currency (JPY, KRW, UGX, ISK…) made before #459 can still carry a
 * fraction ("1456.12" UGX), which Checkout can't charge exactly: it charges 1,456, leaving 0.12 open,
 * or 1,457, leaving 0.88 as credit. FreshBooks keeps these currencies in whole units, so such an
 * invoice is re-rounded the way a new one is: its lines, discount and taxes are worked out again in
 * whole units (src/shared/document-math.ts), and its balance and status follow.
 *
 * Only open invoices are touched: not deleted, not paid, dated after the lock date (a locked period
 * keeps its numbers), and only when what's already paid still fits the new total. Anything the
 * normal update refuses (a payment schedule that no longer adds up…) is left as it is. Safe to run
 * on every start: once re-rounded, an invoice no longer matches.
 */
import { and, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoices } from "../../db/schema";
import { CURRENCY_CODES, currencyInfo } from "../../shared/currencies";
import { isDateLocked } from "./lock-date";
import { updateTypedResource, withStoredAmounts } from "./resources";

const WHOLE_UNIT_CODES = CURRENCY_CODES.filter((c) => currencyInfo(c)?.decimals === 0);

/** Re-rounds open whole-unit invoices with a fraction. Returns the source ids it changed. */
export function reroundOpenWholeUnitInvoices(db: DatabaseClient): string[] {
  const rows = db
    .select()
    .from(invoices)
    .where(
      and(
        sql`upper(coalesce(${invoices.currencyCode}, '')) in (${sql.join(
          WHOLE_UNIT_CODES.map((c) => sql`${c}`),
          sql`, `,
        )})`,
        sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
        sql`coalesce(${invoices.paymentStatus}, '') <> 'paid'`,
        sql`cast(${invoices.amount} as real) <> round(cast(${invoices.amount} as real))`,
      ),
    )
    .all();
  const changed: string[] = [];
  for (const inv of rows) {
    if (isDateLocked(db, inv.createDate)) continue;
    // Rounding can lower the total by up to half a unit: never below what was already paid.
    const paid = Number(inv.paidAmount ?? 0) || 0;
    if (paid > Math.floor(Number(inv.amount ?? 0))) continue;
    try {
      // Sending the saved discount back re-works the lines, discount and taxes in the invoice's
      // currency (the update path's whole-unit rounding), and its balance with them.
      withStoredAmounts(() =>
        updateTypedResource(db, "invoices", inv.sourceId, {
          discountValue: inv.discountValue ?? "0",
          discountTotal: inv.discountTotal ?? "0",
        }),
      );
      changed.push(inv.sourceId);
    } catch (err) {
      console.warn(
        `[Freshbos] Invoice ${inv.invoiceNumber ?? inv.sourceId} kept its ${inv.currencyCode} fraction:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return changed;
}
