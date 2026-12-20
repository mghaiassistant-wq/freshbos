// Pure helpers for the dashboard widgets. No hardcoded currencies, years or scales.
import { fiscalPeriod, fiscalYearDates } from "../../../shared/fiscal-year";
import { resolvePeriod } from "../../../shared/dashboard-period";
import type { FiscalStart } from "../../../shared/fiscal-year";

const CALENDAR: FiscalStart = { month: 1, day: 1 };

/** Distinct, upper-cased ISO currency codes, always including the base currency first. */
export function currenciesInUse(
  base: string,
  ...lists: Array<Array<string | null | undefined>>
): string[] {
  const set = new Set<string>();
  for (const list of lists) for (const c of list) if (c) set.add(c.toUpperCase());
  set.delete(base.toUpperCase());
  return [base.toUpperCase(), ...Array.from(set).sort()];
}

/** Years (descending) that appear in the given ISO dates, always including the current year. */
export function yearsInData(
  currentYear: string,
  ...lists: Array<Array<string | null | undefined>>
): string[] {
  return fiscalYearsInData(currentYear, CALENDAR, ...lists);
}

/** Fiscal years (by the year they start in, descending) that contain the given ISO dates, always including the current one. */
export function fiscalYearsInData(
  currentYear: string,
  fiscal: FiscalStart,
  ...lists: Array<Array<string | null | undefined>>
): string[] {
  const set = new Set<string>([currentYear]);
  for (const list of lists) {
    for (const d of list) {
      if (d && /^\d{4}-\d{2}/.test(d)) set.add(String(fiscalPeriod(d.slice(0, 10), fiscal).year));
    }
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a));
}

/** A "nice" axis maximum (1, 2, 2.5, 5 × 10^n) at or above `value`. */
export function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * base >= value) return step * base;
  }
  return 10 * base;
}

function defaultTickCount(niceMax: number): number {
  const exp = Math.floor(Math.log10(niceMax));
  const lead = Math.round((niceMax / 10 ** exp) * 10) / 10;
  return lead === 2.5 || lead === 5 ? 5 : 4;
}

/** Evenly spaced axis ticks from 0 to a nice maximum above `max`. */
export function niceTicks(max: number): { max: number; ticks: number[] } {
  const niceMax = niceCeil(max);
  const steps = defaultTickCount(niceMax);
  const step = niceMax / steps;
  return {
    max: niceMax,
    ticks: Array.from({ length: steps + 1 }, (_, i) => Number((i * step).toPrecision(12))),
  };
}

/** Short axis label in the given locale: 0, 500, 1.25K, 20K, 1.2M ... */
export function compactNumber(value: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 2 }).format(
      value,
    );
  } catch {
    return String(Math.round(value));
  }
}

/** Scale markers for the Outstanding Invoices bar; shows only "0" when the total is 0. */
export function outstandingScale(
  total: number,
  locale: string,
): { max: number; markers: Array<{ val: number; pct: number; label: string }> } {
  if (!Number.isFinite(total) || total <= 0) {
    return {
      max: 1,
      markers: [{ val: 0, pct: 0, label: compactNumber(0, locale) }],
    };
  }
  const { max, ticks } = niceTicks(Math.max(total, 1));
  return {
    max,
    markers: ticks.slice(0, -1).map((val) => ({
      val,
      pct: (val / max) * 100,
      label: compactNumber(val, locale),
    })),
  };
}

/** Whole-unit money in the business locale. */
export function moneyWhole(value: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `${Math.round(value).toLocaleString()} ${currency}`;
  }
}

/** Whole days between two ISO calendar dates (b - a). Compares plain dates, no timezones. */
export function daysBetween(a: string, b: string): number {
  const toUtc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

/** Start/end of a period value: a 4-digit (fiscal) year or "all". */
export function periodRange(
  period: string,
  fiscal: FiscalStart = CALENDAR,
): { start: string; end: string } | null {
  if (/^\d{4}$/.test(period)) return fiscalYearDates(period, fiscal);
  return null;
}

export function inPeriod(
  date: string | null | undefined,
  period: string,
  fiscal: FiscalStart = CALENDAR,
): boolean {
  const r = periodRange(period, fiscal);
  if (!r) return true;
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= r.start && d <= r.end;
}

/**
 * GET /api/dashboard/widgets' Spending params for a period (#565): a fiscal year or All Time as
 * `spendingPeriod`, any other range as `spendingStart`/`spendingEnd`. `key` is the `period` the
 * server answers with, to tell its answer for this period from an earlier one.
 */
export function spendingParams(
  period: string,
  today: string,
  fiscal: FiscalStart,
): { spendingPeriod?: string; spendingStart?: string; spendingEnd?: string; key: string } {
  const year = fiscalPeriod(today, fiscal).year;
  const named =
    period === "thisYear"
      ? String(year)
      : period === "lastYear"
        ? String(year - 1)
        : /^(\d{4}|all)$/.test(period)
          ? period
          : null;
  if (named) return { spendingPeriod: named, key: named };
  const range = resolvePeriod(period, today, fiscal) ?? fiscalYearDates(year, fiscal);
  return {
    spendingStart: range.start,
    spendingEnd: range.end,
    key: `${range.start}..${range.end}`,
  };
}

/** Bank connections with a problem first (FreshBooks lists "connections with issues" first, #568). */
export function issuesFirst<T extends { status?: string | null }>(rows: T[]): T[] {
  const bad = (s: string | null | undefined) =>
    /^(error|disconnected|reauth|login_required)$/i.test(s ?? "");
  return [...rows.filter((r) => bad(r.status)), ...rows.filter((r) => !bad(r.status))];
}
