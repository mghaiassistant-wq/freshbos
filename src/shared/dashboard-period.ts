/**
 * The dashboard widgets' date ranges (#565), as FreshBooks' dashboard offers them: This Month, Last
 * Month, This Quarter, Last Quarter, This Year, Last Year and Custom, plus each fiscal year and All
 * Time. A period is one string, so a widget's choice is a plain select value:
 *
 *   "thisMonth" | "lastMonth" | "thisQuarter" | "lastQuarter" | "thisYear" | "lastYear"
 *   "2025"                          a fiscal year, by the year it starts in
 *   "all"                           All Time
 *   "custom:2026-01-15:2026-03-31"  a custom range
 *
 * Years and quarters are the business's fiscal ones (shared/fiscal-year.ts), as in the reports.
 */
import { fiscalPeriod, fiscalYearDates, monthBuckets } from "./fiscal-year";
import type { FiscalStart } from "./fiscal-year";

export const PERIOD_PRESETS = [
  { value: "thisMonth", label: "This Month" },
  { value: "lastMonth", label: "Last Month" },
  { value: "thisQuarter", label: "This Quarter" },
  { value: "lastQuarter", label: "Last Quarter" },
  { value: "thisYear", label: "This Year" },
  { value: "lastYear", label: "Last Year" },
] as const;

export type DateRange = { start: string; end: string };

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (d: string) =>
  ISO.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** Longest custom range the charts lay out month by month (ten years). */
export const MAX_RANGE_MONTHS = 120;

export function customPeriod(start: string, end: string): string {
  return `custom:${start}:${end}`;
}

/** A custom period's dates, or null when it isn't a valid custom period. */
export function parseCustomPeriod(period: string): DateRange | null {
  const m = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(period);
  if (!m || !realDate(m[1]) || !realDate(m[2]) || m[2] < m[1]) return null;
  return { start: m[1], end: m[2] };
}

/** Whether `period` is one this module understands. */
export function isPeriod(period: string): boolean {
  return (
    period === "all" ||
    /^\d{4}$/.test(period) ||
    PERIOD_PRESETS.some((p) => p.value === period) ||
    parseCustomPeriod(period) !== null
  );
}

const monthStart = (date: string, delta = 0) => {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)) - 1 + delta;
  const d = new Date(Date.UTC(y, m, 1));
  return d.toISOString().slice(0, 10);
};
const monthEnd = (date: string, delta = 0) => {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)) + delta;
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/** The fiscal quarter (0-3) of fiscal year `year` that `date` is in, with its dates. */
function fiscalQuarter(year: number, fiscal: FiscalStart, quarter: number): DateRange {
  const fy = fiscalYearDates(year, fiscal);
  const months = monthBuckets(fy.start, fy.end, 12) ?? [];
  const q = months.slice(quarter * 3, quarter * 3 + 3);
  return q.length ? { start: q[0].start, end: q[q.length - 1].end } : fy;
}

function quarterOf(date: string, fiscal: FiscalStart): { year: number; quarter: number } {
  const fy = fiscalPeriod(date, fiscal);
  for (let q = 0; q < 4; q++) {
    const r = fiscalQuarter(fy.year, fiscal, q);
    if (date >= r.start && date <= r.end) return { year: fy.year, quarter: q };
  }
  return { year: fy.year, quarter: 0 };
}

/** The dates of `period` on `today` (YYYY-MM-DD), or null for All Time (or an unknown period). */
export function resolvePeriod(
  period: string,
  today: string,
  fiscal: FiscalStart,
): DateRange | null {
  if (/^\d{4}$/.test(period)) return fiscalYearDates(period, fiscal);
  const custom = parseCustomPeriod(period);
  if (custom) return custom;
  switch (period) {
    case "thisMonth":
      return { start: monthStart(today), end: monthEnd(today) };
    case "lastMonth":
      return { start: monthStart(today, -1), end: monthEnd(today, -1) };
    case "thisYear":
      return fiscalYearDates(fiscalPeriod(today, fiscal).year, fiscal);
    case "lastYear":
      return fiscalYearDates(fiscalPeriod(today, fiscal).year - 1, fiscal);
    case "thisQuarter": {
      const { year, quarter } = quarterOf(today, fiscal);
      return fiscalQuarter(year, fiscal, quarter);
    }
    case "lastQuarter": {
      const { year, quarter } = quarterOf(today, fiscal);
      return quarter === 0
        ? fiscalQuarter(year - 1, fiscal, 3)
        : fiscalQuarter(year, fiscal, quarter - 1);
    }
    default:
      return null;
  }
}

/** The preset's name ("This Quarter"), or null for a fiscal year, All Time or a custom range. */
export function presetLabel(period: string): string | null {
  return PERIOD_PRESETS.find((p) => p.value === period)?.label ?? null;
}

export type ChartBucket = { label: string; start: string; end: string };

/**
 * The bars of a chart over `range`: one per month (from the range's first day, as the reports'
 * monthly columns), or per three months with `group` "quarter". Labels carry the year ("Jan 25")
 * when the range spans years. Empty when the range is longer than MAX_RANGE_MONTHS.
 */
export function chartBuckets(range: DateRange, group: "month" | "quarter"): ChartBucket[] {
  const months = monthBuckets(range.start, range.end, MAX_RANGE_MONTHS) ?? [];
  if (!months.length) return [];
  const multiYear = months[0].year !== months[months.length - 1].year;
  const name = (m: (typeof months)[number]) =>
    multiYear ? `${m.label} ${String(m.year).slice(2)}` : m.label;
  if (group === "month") return months.map((m) => ({ label: name(m), start: m.start, end: m.end }));
  const out: ChartBucket[] = [];
  for (let i = 0; i < months.length; i += 3) {
    const q = months.slice(i, i + 3);
    const first = q[0];
    const last = q[q.length - 1];
    out.push({
      label: q.length === 1 ? name(first) : `${first.label}–${name(last)}`,
      start: first.start,
      end: last.end,
    });
  }
  return out;
}
