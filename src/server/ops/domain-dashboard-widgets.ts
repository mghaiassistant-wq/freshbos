/**
 * GET /api/dashboard/widgets: what the dashboard page used to work out in the browser from every
 * invoice, payment, expense and time entry (a few hundred megabytes in large books): the currencies
 * and fiscal years in use, whether the business is still empty, Outstanding Invoices in a currency
 * and Spending by category for a currency and fiscal year (each expense less its recoverable tax, as
 * the Profit and Loss report counts it). Same rules as before
 * (src/shared/receivables.ts, src/shared/uncategorized.ts), and the same records a member sees.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { clients, invoices } from "../../db/schema";
import { fiscalPeriod, fiscalStartOf, fiscalYearDates } from "../../shared/fiscal-year";
import { fromMinor, toMinor } from "../../shared/business";
import {
  agingRangeFor,
  daysOverdue,
  receivableBalance,
  summarizeReceivables,
} from "../../shared/receivables";
import type { ReceivableInvoiceFields } from "../../shared/receivables";
import { inJsonArray } from "../../db/sql-lists";
import { UNCATEGORIZED_LABEL, isUncategorizedName } from "../../shared/uncategorized";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { expenseCost, loadRecoverableExpenseTaxMinor } from "../repositories/income";
import { filterVisible, scopedExpensesSql } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();

const currency = z
  .string()
  .trim()
  .max(10)
  .regex(/^[A-Za-z]{0,10}$/)
  .optional();

export const DashboardWidgetsInput = z.object({
  /** Outstanding Invoices: in this currency (default: the business currency). */
  outstandingCurrency: currency,
  /** Spending: in this currency (default: the business currency). */
  spendingCurrency: currency,
  /** Spending: a fiscal year ("2026", by the year it starts in) or "all". Default: this year. */
  spendingPeriod: z
    .string()
    .trim()
    .regex(/^(\d{4}|all)$/)
    .optional(),
  /** Spending: a date range (both YYYY-MM-DD) instead of a fiscal year (#565). */
  spendingStart: isoDate,
  spendingEnd: isoDate,
});

/** Invoices listed when hovering an Outstanding Invoices bar or aging range (#568). */
const HOVER_INVOICES = 5;

/** Months (YYYY-MM) that `column` has, in one statement. */
function monthsOf(ctx: OpContext, table: string, column: string): string[] {
  return (
    ctx.sqlite
      .prepare(
        `SELECT DISTINCT substr(${column}, 1, 7) AS m FROM ${table} WHERE ${column} IS NOT NULL`,
      )
      .all() as Array<{ m: string | null }>
  )
    .map((r) => r.m ?? "")
    .filter((m) => /^\d{4}-\d{2}$/.test(m));
}

export const dashboardWidgets = defineOp({
  access: "session",
  input: DashboardWidgetsInput,
  run: (ctx, input) => {
    const { db } = ctx;
    const info = loadReportBusinessInfo(db);
    const base = info.baseCurrency.toUpperCase();
    const today = businessToday(info);
    // The same fiscal year as the reports (shared/fiscal-year.ts), its start day included.
    const fiscal = fiscalStartOf(info);
    const currentYear = String(fiscalPeriod(today, fiscal).year);

    // Invoices not deleted (archived ones are still owed), as the page listed them.
    const invoiceRows = filterVisible(
      ctx,
      "invoices",
      db
        .select({
          sourceId: invoices.sourceId,
          invoiceNumber: invoices.invoiceNumber,
          clientSourceId: invoices.clientSourceId,
          visibilityState: invoices.visibilityState,
          status: invoices.status,
          v3Status: invoices.v3Status,
          displayStatus: invoices.displayStatus,
          paymentStatus: invoices.paymentStatus,
          outstanding: invoices.outstanding,
          amount: invoices.amount,
          currencyCode: invoices.currencyCode,
          dueDate: invoices.dueDate,
          createDate: invoices.createDate,
        })
        .from(invoices)
        .where(sql`coalesce(${invoices.visibilityState}, 0) <> 1`)
        .all(),
    );

    // Expenses not deleted (archived ones still count, as in the Expense Report and Profit and
    // Loss, #352), the ones the member may see, with their parent category (FreshBooks' Spending is
    // "broken down by expense parent category", as the Profit and Loss report rolls them up, #566).
    const own = scopedExpensesSql(ctx, "e");
    const expenseRows = ctx.sqlite
      .prepare(
        `SELECT e.source_id, e.amount, e.currency_code, e.date,
           coalesce(p.source_id, c.source_id) AS category_id,
           coalesce(p.category, c.category) AS category_name
         FROM expenses e
         LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
         LEFT JOIN expense_categories p ON p.source_id = c.parent_source_id
         WHERE coalesce(e.visibility_state, 0) <> 1${own ? ` AND ${own.clause}` : ""}`,
      )
      .all(...(own?.params ?? [])) as Array<{
      source_id: string;
      amount: string | null;
      currency_code: string | null;
      date: string | null;
      category_id: string | null;
      category_name: string | null;
    }>;

    const activeClients = filterVisible(
      ctx,
      "clients",
      db
        .select({ sourceId: clients.sourceId })
        .from(clients)
        .where(sql`coalesce(${clients.visibilityState}, 0) not in (1, 2)`)
        .all(),
    );

    // Currencies and fiscal years in use (base currency first; this year always offered).
    const currencySet = new Set<string>();
    for (const table of ["invoices", "payments", "expenses"])
      for (const r of ctx.sqlite
        .prepare(`SELECT DISTINCT upper(currency_code) AS c FROM ${table}`)
        .all() as Array<{ c: string | null }>)
        if (r.c) currencySet.add(r.c);
    currencySet.delete(base);
    const currencies = [base, ...Array.from(currencySet).sort()];
    const years = new Set<string>([currentYear]);
    for (const [table, column] of [
      ["invoices", "create_date"],
      ["payments", "date"],
      ["expenses", "date"],
      ["time_entries", "started_at"],
    ] as const)
      for (const m of monthsOf(ctx, table, column)) {
        // A month's first and last day: a fiscal year can start mid-month (December 31).
        const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0));
        years.add(String(fiscalPeriod(`${m}-01`, fiscal).year));
        years.add(String(fiscalPeriod(last.toISOString().slice(0, 10), fiscal).year));
      }

    const outstandingCurrency = (input.outstandingCurrency || base).toUpperCase();
    const owed = summarizeReceivables(invoiceRows, {
      currency: outstandingCurrency,
      asOf: today,
      defaultCurrency: base,
    });

    const spendingCurrency = (input.spendingCurrency || base).toUpperCase();
    const explicit =
      input.spendingStart && input.spendingEnd && input.spendingStart <= input.spendingEnd
        ? { start: input.spendingStart, end: input.spendingEnd }
        : null;
    // A date range comes back as "start..end", so the page can tell which answer it is.
    const period = explicit
      ? `${explicit.start}..${explicit.end}`
      : input.spendingPeriod || currentYear;
    const range = explicit ?? (/^\d{4}$/.test(period) ? fiscalYearDates(period, fiscal) : null);
    const byCategory = new Map<string, { name: string; minor: number }>();
    let totalMinor = 0;
    // Each expense at its cost, as the Profit and Loss report counts it: less the tax on it that is
    // recoverable (claimed back), so Spending and the Profit and Loss widget agree (#660).
    const recoverableTaxMinor = loadRecoverableExpenseTaxMinor(db, info.expenseTaxRecoverable);
    for (const e of expenseRows) {
      if ((e.currency_code || base).toUpperCase() !== spendingCurrency) continue;
      const date = (e.date ?? "").slice(0, 10);
      if (range && (!date || date < range.start || date > range.end)) continue;
      const paid = Number(e.amount ?? 0);
      if (!Number.isFinite(paid) || paid <= 0) continue;
      const amount = expenseCost(paid, recoverableTaxMinor.get(e.source_id) ?? 0, spendingCurrency);
      const named = e.category_name || "";
      // Every kind of uncategorized expense is one slice (#430), as in reports.
      const uncategorized = !named || isUncategorizedName(named);
      const id = uncategorized ? "" : (e.category_id ?? "");
      const slice = byCategory.get(id) ?? {
        name: uncategorized ? UNCATEGORIZED_LABEL : named,
        minor: 0,
      };
      // Thousandths: exact for 2- and 3-decimal currencies alike (#481).
      slice.minor += toMinor(amount, 3);
      byCategory.set(id, slice);
      totalMinor += toMinor(amount, 3);
    }

    return {
      data: {
        today,
        currencies,
        years: Array.from(years).sort((a, b) => b.localeCompare(a)),
        // A bill counts as recording an expense too (the getting-started card's last step, #660).
        empty:
          activeClients.length === 0 &&
          invoiceRows.length === 0 &&
          expenseRows.length === 0 &&
          !hasBills(ctx),
        outstanding: {
          currency: outstandingCurrency,
          total: owed.total,
          overdue: owed.overdue,
          notYetOverdue: owed.notYetOverdue,
          aging: owed.aging,
          invoices: owedInvoices(ctx, invoiceRows, outstandingCurrency, base, today),
        },
        spending: {
          currency: spendingCurrency,
          period,
          total: fromMinor(totalMinor, 3),
          // `id` is the parent category's ("" for Uncategorized Expenses).
          categories: Array.from(byCategory, ([id, { name, minor }]) => ({
            id,
            name,
            amount: fromMinor(minor, 3),
          })),
        },
      },
    };
  },
});

/** Whether any bill that isn't deleted is on file. */
function hasBills(ctx: OpContext): boolean {
  return Boolean(
    ctx.sqlite
      .prepare("SELECT 1 AS x FROM bills WHERE coalesce(visibility_state, 0) <> 1 LIMIT 1")
      .get(),
  );
}

type OwedRow = ReceivableInvoiceFields & {
  sourceId: string;
  invoiceNumber: string | null;
  clientSourceId: string | null;
};

export type OwedInvoice = {
  sourceId: string;
  invoiceNumber: string;
  clientName: string;
  amount: number;
  daysOverdue: number;
};

/**
 * The invoices behind each Outstanding Invoices bar (overdue, not yet overdue) and aging range, the
 * largest first: a few of each for the hover list, and how many there are (#568).
 */
function owedInvoices(
  ctx: OpContext,
  rows: OwedRow[],
  currencyCode: string,
  base: string,
  asOf: string,
): Record<string, { count: number; top: OwedInvoice[] }> {
  const groups = new Map<string, Array<{ row: OwedRow; balance: number; days: number }>>();
  const add = (key: string, item: { row: OwedRow; balance: number; days: number }) => {
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  };
  for (const row of rows) {
    if ((row.currencyCode || base).toUpperCase() !== currencyCode) continue;
    const balance = receivableBalance(row);
    if (!(balance > 0)) continue;
    const days = daysOverdue(row, asOf);
    const range = agingRangeFor(days);
    const item = { row, balance, days };
    add(range ? "overdue" : "notYetOverdue", item);
    if (range) add(range, item);
  }
  const out: Record<string, { count: number; top: OwedInvoice[] }> = {};
  const picked = new Map<string, Array<{ row: OwedRow; balance: number; days: number }>>();
  for (const [key, list] of groups) {
    list.sort((a, b) => b.balance - a.balance);
    picked.set(key, list.slice(0, HOVER_INVOICES));
  }
  // Only the listed invoices' clients, in one statement (one JSON parameter, whatever the count).
  const ids = Array.from(
    new Set(Array.from(picked.values()).flatMap((l) => l.map((i) => i.row.clientSourceId ?? ""))),
  ).filter(Boolean);
  const names = new Map(
    ids.length
      ? ctx.db
          .select({
            sourceId: clients.sourceId,
            organization: clients.organization,
            firstName: clients.firstName,
            lastName: clients.lastName,
          })
          .from(clients)
          .where(inJsonArray(clients.sourceId, ids))
          .all()
          .map((c) => [
            c.sourceId,
            c.organization || [c.firstName, c.lastName].filter(Boolean).join(" "),
          ])
      : [],
  );
  for (const [key, list] of groups)
    out[key] = {
      count: list.length,
      top: (picked.get(key) ?? []).map(({ row, balance, days }) => ({
        sourceId: row.sourceId,
        invoiceNumber: row.invoiceNumber ?? "",
        clientName: names.get(row.clientSourceId ?? "") ?? "",
        amount: balance,
        daysOverdue: Math.max(0, days),
      })),
    };
  return out;
}
