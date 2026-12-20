// Dashboard figures that come from the server's report engine, so the dashboard and
// the reports always agree (income net of tax, same expense rules, same periods).
import { useQuery } from "@tanstack/react-query";
import { apiGet } from "../../lib/api";
import { fiscalYearDates, monthBuckets, periodMonths } from "../../../shared/fiscal-year";
import type { FiscalStart } from "../../../shared/fiscal-year";
import { chartBuckets, MAX_RANGE_MONTHS } from "../../../shared/dashboard-period";
import type { DateRange } from "../../../shared/dashboard-period";

type ReportRowLite = {
  label: string;
  cells: Array<string | number>;
  kind?: string;
  clickable?: boolean;
};
export type ReportLite = { rows: ReportRowLite[]; currency: string };

/** Query string for a report over `range`. */
function rangeQuery(range: DateRange, currency: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({ start: range.start, end: range.end, currency, ...extra }).toString();
}

const num = (v: unknown) => {
  const x = typeof v === "number" ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** `count` column values plus the total of a report row (zeros when missing). */
function columns(row: ReportRowLite | undefined, count: number): { cols: number[]; total: number } {
  if (!row) return { cols: new Array(count).fill(0), total: 0 };
  const total = num(row.cells[row.cells.length - 1]);
  // A one-month report has only its total column.
  if (count === 1) return { cols: [total], total };
  const cols = row.cells.slice(0, count).map(num);
  while (cols.length < count) cols.push(0);
  return { cols, total };
}

/** The twelve months of fiscal year `year`, as the Profit and Loss report's columns. */
export function fiscalMonths(year: string | number, fiscal: FiscalStart) {
  const r = fiscalYearDates(year, fiscal);
  return periodMonths(r.start, r.end) ?? [];
}

export type DashboardProfitLoss = {
  months: Array<{
    label: string;
    start: string;
    end: string;
    income: number;
    expenses: number;
    net: number;
  }>;
  totalIncome: number;
  totalExpenses: number;
  netProfit: number;
};

const sumBy = (values: number[]) => Math.round(values.reduce((s, v) => s + v * 1000, 0)) / 1000;

/**
 * Profit and Loss over any range, by month or quarter (#565): the Profit and Loss report's monthly
 * columns, a year of months per request (a report has monthly columns for up to twelve months), so
 * the chart and the report agree for any range, not only fiscal years.
 */
export function useProfitLossRange(
  range: DateRange,
  currency: string,
  method: "accrual" | "cash",
  group: "month" | "quarter" = "month",
) {
  return useQuery({
    queryKey: ["dashboard-pl", range.start, range.end, currency, method, group],
    enabled: Boolean(range.start && range.end && currency),
    queryFn: async (): Promise<DashboardProfitLoss> => {
      const months = monthBuckets(range.start, range.end, MAX_RANGE_MONTHS) ?? [];
      const chunks: (typeof months)[] = [];
      for (let i = 0; i < months.length; i += 12) chunks.push(months.slice(i, i + 12));
      const parts = await Promise.all(
        chunks.map(async (chunk) => {
          const report = await apiGet<ReportLite>(
            `/api/reports/profit-loss?${rangeQuery(
              { start: chunk[0].start, end: chunk[chunk.length - 1].end },
              currency,
              { method },
            )}`,
          );
          const find = (pred: (r: ReportRowLite) => boolean) => report.rows.find(pred);
          const n = chunk.length;
          return {
            income: columns(
              find((r) => r.label === "Total Income"),
              n,
            ),
            cogs: columns(
              find((r) => r.label === "Cost of Goods Sold"),
              n,
            ),
            expenses: columns(
              find((r) => r.label === "Total Expenses"),
              n,
            ),
            net: columns(
              find((r) => r.kind === "total" && r.label.startsWith("Net Profit")),
              n,
            ),
          };
        }),
      );
      const income = parts.flatMap((p) => p.income.cols);
      const expenses = parts.flatMap((p) => p.cogs.cols.map((c, i) => c + p.expenses.cols[i]));
      const net = parts.flatMap((p) => p.net.cols);
      const bars = chartBuckets(range, group);
      const per = group === "quarter" ? 3 : 1;
      return {
        months: bars.map((b, i) => ({
          label: b.label,
          start: b.start,
          end: b.end,
          income: sumBy(income.slice(i * per, i * per + per)),
          expenses: sumBy(expenses.slice(i * per, i * per + per)),
          net: sumBy(net.slice(i * per, i * per + per)),
        })),
        totalIncome: sumBy(parts.map((p) => p.income.total)),
        totalExpenses: sumBy(parts.map((p) => p.cogs.total + p.expenses.total)),
        netProfit: sumBy(parts.map((p) => p.net.total)),
      };
    },
  });
}

export type RevenueStream = { name: string; amount: number; pct: number; other?: boolean };

/**
 * The top `count` rows by amount, then one "Other" row for the rest, so the rows add up to `total`
 * (a donut has no gap, and the percentages are of the report's total). `pct` is of `total`.
 */
export function topWithOther<T extends { name: string; amount: number }>(
  rows: T[],
  total: number,
  count: number,
): Array<{ name: string; amount: number; pct: number; other?: boolean }> {
  const sorted = [...rows].sort((a, b) => b.amount - a.amount);
  const top = sorted.slice(0, count);
  const pct = (amount: number) => (total > 0 ? (amount / total) * 100 : 0);
  const out: Array<{ name: string; amount: number; pct: number; other?: boolean }> = top.map(
    (r) => ({ name: r.name, amount: r.amount, pct: pct(r.amount) }),
  );
  const topMinor = top.reduce((sum, r) => sum + Math.round(r.amount * 1000), 0);
  const restMinor = Math.round(total * 1000) - topMinor;
  if (sorted.length > count && restMinor !== 0) {
    const rest = restMinor / 1000;
    out.push({ name: "Other", amount: rest, pct: pct(rest), other: true });
  }
  return out;
}

/**
 * Revenue Streams: the Revenue by Client report for the widget's own range and currency (#565), on
 * the Profit and Loss card's accounting method; All Time when `range` is null. See revenueStreamsOf
 * for the rows and their percentages.
 */
export function useRevenueStreams(
  range: DateRange | null,
  currency: string,
  method: "accrual" | "cash" = "accrual",
) {
  return useQuery({
    queryKey: ["dashboard-revenue-streams", range?.start, range?.end, currency, method],
    enabled: Boolean(currency),
    queryFn: async (): Promise<{ list: RevenueStream[]; total: number }> => {
      // All Time as the Reports page asks for it.
      const qs = rangeQuery(range ?? { start: "1900-01-01", end: "9999-12-31" }, currency, {
        method,
      });
      const report = await apiGet<ReportLite>(`/api/reports/revenue-by-client?${qs}`);
      return revenueStreamsOf(report);
    },
  });
}

/**
 * Revenue Streams from a Revenue by Client report (see useRevenueStreams).
 *
 * The rows: the five clients with the most revenue, one "Other" row for the rest of the clients above
 * zero (#352), then each client below zero (credit notes that bill back more than was invoiced) as a
 * row of its own (#660). Every percentage is of the sum of those rows, which is the report's Total
 * Revenue, so the percentages shown add up to 100% (a client below zero has a negative one).
 */
export function revenueStreamsOf(report: ReportLite): { list: RevenueStream[]; total: number } {
  const clients = report.rows
    // Each client, and the report's Other Income row (income with no client).
    .filter((r) => r.kind === "line")
    .map((r) => ({ name: r.label, amount: num(r.cells[r.cells.length - 1]) }));
  const above = clients.filter((r) => r.amount > 0);
  const below = clients.filter((r) => r.amount < 0).sort((a, b) => b.amount - a.amount);
  // In thousandths, so the sum is exact for cents and fils alike.
  const mills = (rows: Array<{ amount: number }>) =>
    rows.reduce((sum, r) => sum + Math.round(r.amount * 1000), 0);
  const total = (mills(above) + mills(below)) / 1000;
  const pct = (amount: number) => (total > 0 ? (amount / total) * 100 : 0);
  const list = [
    ...topWithOther(above, mills(above) / 1000, 5),
    ...below.map((r) => ({ name: r.name, amount: r.amount, pct: 0 })),
  ].map((r) => ({ ...r, pct: pct(r.amount) }));
  return { list, total };
}
