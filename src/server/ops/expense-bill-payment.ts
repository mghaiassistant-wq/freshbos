/**
 * Expenses → Bulk Actions → Mark as Bill Payment (#303, FreshBooks parity): the selected expenses
 * become payments of one bill. Each expense's amount is recorded as a payment on the bill, the bill's
 * balance goes down, and the expense is removed from the expense list, so the purchase is counted
 * once, through the bill. A bank transaction matched to the expense is matched to its payment.
 *
 * FreshBooks: https://support.freshbooks.com/hc/en-us/articles/4404624622349-How-do-I-manage-my-expenses
 * and https://support.freshbooks.com/hc/en-us/articles/360049021951-How-do-bills-work
 *
 * All or nothing: an expense outside the member's scope (404), on an invoice, in the locked period,
 * in another currency, from another vendor than the bill's, or a selection larger than what the bill
 * still owes refuses the whole batch.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { bankTransactions, bills, billVendors, expenses } from "../../db/schema";
import { isSameVendor } from "../../shared/bill-vendor-match";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { fromThousandths, storedMoney, toThousandths } from "../../shared/money";
import { auditSnapshot, recordAudit } from "../audit/record-changes";
import { replaceMatchedRecord } from "../repositories/bank-match-records";
import { assertTransactionUnlocked, BooksLockedError } from "../repositories/lock-date";
import { assertRecordDeletable } from "../repositories/reconciliation-lock";
import {
  createTypedResource,
  deleteTypedResource,
  getResource,
  inTransaction,
  withStoredAmounts,
} from "../repositories/resources";
import { matchBankTransaction } from "../services/reconciliation-service";
import { getBusinessProfile } from "../settings-store";
import { asClientError } from "./domain-shared";
import { MAX_BULK_EXPENSES } from "./domain-expenses";
import { assertMayDelete, scopedExpensesSql } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const MarkExpensesAsBillPaymentInput = z.object({
  sourceIds: z
    .array(z.string().trim().min(1).max(100))
    .min(1, "Select at least one expense")
    .max(MAX_BULK_EXPENSES, `Select up to ${MAX_BULK_EXPENSES} expenses at a time`),
  billSourceId: z.string().trim().min(1, "Choose the bill these expenses paid").max(100),
});

function scopedExpense(ctx: OpContext, sourceId: string): Record<string, unknown> {
  const own = scopedExpensesSql(ctx, "e");
  const row = ctx.sqlite
    .prepare(`SELECT e.* FROM expenses e WHERE e.source_id = ?${own ? ` AND ${own.clause}` : ""}`)
    .get(sourceId, ...(own?.params ?? [])) as Record<string, unknown> | undefined;
  if (!row) throw new OpError(404, "Expense not found");
  if (Number(row.visibility_state ?? 0) === 1) {
    // Moved to a bill earlier: say so rather than "not found".
    if (rawOf(row).bill_payment_source_id)
      throw new OpError(409, `${label(row)} is already recorded as a bill payment`);
    throw new OpError(404, "Expense not found");
  }
  return row;
}

function rawOf(row: Record<string, unknown>): Record<string, unknown> {
  const raw = row.raw_json;
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function label(row: Record<string, unknown>): string {
  return `${String(row.vendor || "An expense")} (${String(row.date ?? "").slice(0, 10)})`;
}

/** POST /api/expenses/mark-bill-payment { sourceIds, billSourceId } */
export const markAsBillPayment = defineOp({
  access: "session",
  input: MarkExpensesAsBillPaymentInput,
  run: async (ctx, { sourceIds, billSourceId }) => {
    // It records bill payments, so it needs the Bills permission as well as Expenses.
    const perms = ctx.session?.member.permissions;
    if (!perms) throw new OpError(401, "unauthorized");
    const billCheck = checkApiEndpointPermission("POST", "/api/resources/billPayments", perms);
    if (!billCheck.allowed)
      throw new OpError(
        403,
        billCheck.reason || "Recording bill payments isn't allowed for your role",
      );

    const ids = [...new Set(sourceIds)];
    const rows = ids.map((id) => scopedExpense(ctx, id));
    const baseCurrency = getBusinessProfile(ctx.db).currency;

    const bill = ctx.db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
    if (!bill || bill.visibilityState === 1) throw new OpError(404, "Bill not found");
    if ((bill.status ?? "").toLowerCase() === "draft" || !bill.issueDate)
      throw new OpError(400, "This bill is a draft. Open it before recording a payment.");
    if ((bill.status ?? "").toLowerCase() === "paid")
      throw new OpError(400, "This bill is already paid in full");
    const billCurrency = (bill.currencyCode || baseCurrency).toUpperCase();
    const billVendorName = bill.vendorSourceId
      ? (ctx.db
          .select({ name: billVendors.name })
          .from(billVendors)
          .where(eq(billVendors.sourceId, bill.vendorSourceId))
          .get()?.name ?? null)
      : null;

    let totalMinor = 0;
    for (const row of rows) {
      // Moving it to the bill takes the expense off the list: the same rule as deleting it.
      assertMayDelete(ctx, "expenses", row);
      if (row.invoice_source_id || Number(row.status ?? 0) >= 2)
        throw new OpError(
          400,
          `${label(row)} is billed on an invoice, so it can't become a bill payment`,
        );
      // Only the vendor's own bills (FreshBooks: "the selected expenses of one vendor").
      const raw = rawOf(row);
      const expenseVendorId = raw.vendorSourceId ?? raw.vendor_source_id ?? null;
      if (
        !isSameVendor(
          {
            vendor: row.vendor as string | null,
            vendorSourceId: typeof expenseVendorId === "string" ? expenseVendorId : null,
          },
          { vendorSourceId: bill.vendorSourceId, vendorName: billVendorName },
        )
      )
        throw new OpError(
          400,
          `${label(row)} is from ${String(row.vendor || "no vendor")}, and the bill is from ${billVendorName || "no vendor"}. Expenses can only pay their own vendor's bills.`,
        );
      const currency = String(row.currency_code || baseCurrency).toUpperCase();
      if (currency !== billCurrency)
        throw new OpError(
          400,
          `${label(row)} is in ${currency} and the bill in ${billCurrency}. Only expenses in the bill's currency can pay it.`,
        );
      try {
        assertTransactionUnlocked(ctx.db, "expenses", String(row.source_id));
      } catch (err) {
        // The lock-date message is for the user; anything else is logged and hidden.
        if (err instanceof BooksLockedError) throw new OpError(400, err.message);
        throw err;
      }
      totalMinor += toThousandths(Number(row.amount ?? 0));
    }
    // In thousandths: a KWD bill owes to the fils (#460).
    const owedMinor = toThousandths(Number(bill.outstandingAmount ?? bill.amount ?? 0));
    if (totalMinor > owedMinor)
      throw new OpError(
        400,
        `The selected expenses add up to ${storedMoney(fromThousandths(totalMinor), billCurrency)} ${billCurrency}, more than the ${storedMoney(fromThousandths(owedMinor), billCurrency)} ${billCurrency} this bill still owes`,
      );

    const before = new Map(ids.map((id) => [id, auditSnapshot(ctx.db, "expenses", id)]));
    const made = await asClientError(() =>
      inTransaction(ctx.db, () =>
        rows.map((row) => {
          const expenseSourceId = String(row.source_id);
          const payment = withStoredAmounts(() =>
            createTypedResource(ctx.db, "billPayments", {
              billSourceId,
              amount: String(row.amount),
              currencyCode: billCurrency,
              date: String(row.date ?? "").slice(0, 10) || undefined,
              type: "Other",
              note: `From expense: ${label(row)}`,
            }),
          ) as Record<string, unknown>;
          const paymentSourceId = String(payment.sourceId);
          // A bank transaction matched to the expense now matches its payment.
          const tx = ctx.db
            .select({ sourceId: bankTransactions.sourceId })
            .from(bankTransactions)
            .where(eq(bankTransactions.matchedExpenseSourceId, expenseSourceId))
            .get();
          if (tx)
            matchBankTransaction(ctx.db, tx.sourceId, {
              type: "bill_payment",
              sourceId: paymentSourceId,
            });
          else {
            assertRecordDeletable(ctx.db, "expenses", expenseSourceId);
            replaceMatchedRecord(
              ctx.db,
              { type: "expense", sourceId: expenseSourceId },
              { type: "bill_payment", sourceId: paymentSourceId },
            );
          }
          const current = ctx.db
            .select({ v: expenses.visibilityState, raw: expenses.rawJson })
            .from(expenses)
            .where(eq(expenses.sourceId, expenseSourceId))
            .get();
          if (current && current.v !== 1) deleteTypedResource(ctx.db, "expenses", expenseSourceId);
          // Remember which payment it became, so the record shows where the money went.
          const raw =
            current?.raw && typeof current.raw === "object" && !Array.isArray(current.raw)
              ? (current.raw as Record<string, unknown>)
              : {};
          ctx.db
            .update(expenses)
            .set({ rawJson: { ...raw, vis_state: 1, bill_payment_source_id: paymentSourceId } })
            .where(eq(expenses.sourceId, expenseSourceId))
            .run();
          return { expenseSourceId, billPaymentSourceId: paymentSourceId };
        }),
      ),
    );

    for (const m of made) {
      ctx.services.recordEvent("expenses.mark_bill_payment", "domain-api", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: m.expenseSourceId,
        billSourceId,
        billPaymentSourceId: m.billPaymentSourceId,
        ...recordAudit(
          ctx.db,
          "expenses",
          m.expenseSourceId,
          before.get(m.expenseSourceId),
          "delete",
        ),
      });
      ctx.services.recordEvent("billPayments.create", "domain-api", {
        userSourceId: ctx.session?.userSourceId ?? null,
        resource: "billPayments",
        sourceId: m.billPaymentSourceId,
        ...recordAudit(ctx.db, "billPayments", m.billPaymentSourceId, null),
      });
    }
    return {
      ok: true as const,
      paid: made.length,
      payments: made,
      bill: getResource(ctx.db, "bills", billSourceId),
    };
  },
});
