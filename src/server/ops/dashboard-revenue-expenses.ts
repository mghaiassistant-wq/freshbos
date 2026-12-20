/**
 * GET /api/dashboard/revenue-expenses?currency=: the dashboard's Revenue and Expenses widget, as in
 * FreshBooks (#568): for each of the last six months, what its invoices brought in and what is still
 * outstanding on them, and what its bills cost (paid and still outstanding). Invoices count as the
 * receivables rule counts them (src/shared/receivables.ts); only the six months are read.
 */
import { and, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { bills, invoices } from "../../db/schema";
import { toThousandths } from "../../shared/money";
import { isReceivableInvoice, receivableBalance } from "../../shared/receivables";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { filterVisible } from "./record-scope";
import { defineOp } from "./types";

export const RevenueExpensesInput = z.object({
  currency: z
    .string()
    .trim()
    .max(10)
    .regex(/^[A-Za-z]{0,10}$/)
    .optional(),
});

const MONTHS = 6;
const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type RevenueExpensesMonth = {
  /** YYYY-MM. */
  month: string;
  label: string;
  start: string;
  end: string;
  /** Invoiced this month and paid. */
  received: number;
  /** Invoiced this month and still owed. */
  outstanding: number;
  /** Bills dated this month: paid and still owed (null when the member can't see Bills). */
  billsPaid: number | null;
  billsOutstanding: number | null;
};

export const dashboardRevenueExpenses = defineOp({
  access: "session",
  input: RevenueExpensesInput,
  run: (ctx, input) => {
    const { db } = ctx;
    const info = loadReportBusinessInfo(db);
    const base = info.baseCurrency.toUpperCase();
    const currency = (input.currency || base).toUpperCase();
    const today = businessToday(info);
    const y = Number(today.slice(0, 4));
    const m = Number(today.slice(5, 7)) - 1;
    const months = Array.from({ length: MONTHS }, (_, i) => {
      const first = new Date(Date.UTC(y, m - (MONTHS - 1 - i), 1));
      const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
      return {
        month: first.toISOString().slice(0, 7),
        label: SHORT[first.getUTCMonth()],
        start: first.toISOString().slice(0, 10),
        end: last.toISOString().slice(0, 10),
      };
    });
    const from = months[0].start;
    const index = new Map(months.map((mo, i) => [mo.month, i]));
    const received = new Array<number>(MONTHS).fill(0);
    const owed = new Array<number>(MONTHS).fill(0);

    const invoiceRows = filterVisible(
      ctx,
      "invoices",
      db
        .select({
          sourceId: invoices.sourceId,
          clientSourceId: invoices.clientSourceId,
          visibilityState: invoices.visibilityState,
          status: invoices.status,
          v3Status: invoices.v3Status,
          displayStatus: invoices.displayStatus,
          paymentStatus: invoices.paymentStatus,
          outstanding: invoices.outstanding,
          amount: invoices.amount,
          currencyCode: invoices.currencyCode,
          createDate: invoices.createDate,
        })
        .from(invoices)
        .where(
          and(sql`coalesce(${invoices.visibilityState}, 0) <> 1`, gte(invoices.createDate, from)),
        )
        .all(),
    );
    for (const inv of invoiceRows) {
      if ((inv.currencyCode || base).toUpperCase() !== currency) continue;
      if (!isReceivableInvoice(inv)) continue;
      const i = index.get((inv.createDate ?? "").slice(0, 7));
      if (i === undefined) continue;
      // Thousandths: exact for 2- and 3-decimal currencies alike.
      const total = toThousandths(inv.amount ?? 0);
      const balance = toThousandths(receivableBalance(inv));
      owed[i] += balance;
      received[i] += Math.max(0, total - balance);
    }

    // Bills only for members who can open Bills (the dashboard itself doesn't need the module).
    const modules = ctx.session?.member.permissions.modules;
    const seesBills =
      !ctx.session || ctx.session.member.role === "owner" || modules?.bills === true;
    const billsPaid = new Array<number>(MONTHS).fill(0);
    const billsOwed = new Array<number>(MONTHS).fill(0);
    if (seesBills) {
      const billRows = db
        .select({
          amount: bills.amount,
          paidAmount: bills.paidAmount,
          outstandingAmount: bills.outstandingAmount,
          currencyCode: bills.currencyCode,
          issueDate: bills.issueDate,
          status: bills.status,
        })
        .from(bills)
        .where(and(sql`coalesce(${bills.visibilityState}, 0) <> 1`, gte(bills.issueDate, from)))
        .all();
      for (const b of billRows) {
        if ((b.currencyCode || base).toUpperCase() !== currency) continue;
        if (/draft/i.test(b.status ?? "")) continue;
        const i = index.get((b.issueDate ?? "").slice(0, 7));
        if (i === undefined) continue;
        const total = toThousandths(b.amount ?? 0);
        const paid = Math.min(total, Math.max(0, toThousandths(b.paidAmount ?? 0)));
        const left =
          b.outstandingAmount != null && b.outstandingAmount !== ""
            ? Math.max(0, toThousandths(b.outstandingAmount))
            : Math.max(0, total - paid);
        billsPaid[i] += paid;
        billsOwed[i] += left;
      }
    }

    return {
      data: {
        currency,
        months: months.map((mo, i): RevenueExpensesMonth => ({
          ...mo,
          received: received[i] / 1000,
          outstanding: owed[i] / 1000,
          billsPaid: seesBills ? billsPaid[i] / 1000 : null,
          billsOutstanding: seesBills ? billsOwed[i] / 1000 : null,
        })),
      },
    };
  },
});
