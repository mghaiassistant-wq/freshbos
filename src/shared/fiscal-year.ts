/**
 * Fiscal year helpers shared by the server (reports, dashboard aggregate) and the client (dashboard).
 *
 * A fiscal year is identified by the calendar year it STARTS in: with a June 30 year end,
 * fiscal year 2026 runs Jul 1, 2026 to Jun 30, 2027. With the default December 31 year end it is
 * the calendar year.
 */

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/**
 * Month (1-12) a fiscal year END falls in, from any stored form: "June 30" / "Jun 30" / "June",
 * "06", "6", "06-30", "2026-06-30". Null when it can't be read.
 */
export function parseFiscalYearEndMonth(value: unknown): number | null {
  const v = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!v) return null;
  const numeric = /^(?:\d{4}-)?(\d{1,2})(?:-\d{1,2})?$/.exec(v);
  if (numeric) {
    const m = Number(numeric[1]);
    return m >= 1 && m <= 12 ? m : null;
  }
  const named = /^([a-z]+)\.?(?:\s+\d{1,2})?$/.exec(v);
  if (named && named[1].length >= 3) {
    const idx = MONTHS.findIndex((m) => m.startsWith(named[1]));
    if (idx >= 0) return idx + 1;
  }
  return null;
}

/** Day of the month in a fiscal year end ("June 30" → 30, "06-30" → 30), or null. */
export function parseFiscalYearEndDay(value: unknown): number | null {
  const v = String(value ?? "").trim();
  const m = /^(?:\d{4}-)?\d{1,2}-(\d{1,2})$/.exec(v) ?? /^[A-Za-z]+\.?\s+(\d{1,2})$/.exec(v);
  if (!m) return null;
  const d = Number(m[1]);
  return d >= 1 && d <= 31 ? d : null;
}

/** The fiscal year's first day (month and day) from a stored fiscal year end ("December 30"). */
export function fiscalStartFromStored(value: unknown): { month: number; day: number } {
  return fiscalStartFromEnd(parseFiscalYearEndMonth(value), parseFiscalYearEndDay(value));
}

/** Month (1-12) the fiscal year starts in, given its end month. */
export function fiscalStartMonthFromEnd(endMonth: number | null | undefined): number {
  if (!endMonth || endMonth < 1 || endMonth > 12) return 1;
  return (endMonth % 12) + 1;
}

/** Days in a month (1-12) of a common year: February is 28, so Feb 28 is its month end. */
function daysInMonth(month: number): number {
  return new Date(Date.UTC(2001, month, 0)).getUTCDate();
}

/**
 * Whether `day` is a day of the fiscal year end month (1-12). February allows the 29th, which, like
 * the 28th, means the last day of February.
 */
export function isValidFiscalYearEnd(month: number, day: number): boolean {
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day)) return false;
  return day >= 1 && day <= (month === 2 ? 29 : daysInMonth(month));
}

/**
 * The first day of the fiscal year (month and day) from its end. A year that ends on the last
 * day of a month starts on the 1st of the next; one that ends on December 30 starts on December 31.
 */
export function fiscalStartFromEnd(
  endMonth: number | null | undefined,
  endDay?: number | null,
): { month: number; day: number } {
  if (!endMonth || endMonth < 1 || endMonth > 12) return { month: 1, day: 1 };
  if (!endDay || endDay >= daysInMonth(endMonth))
    return { month: fiscalStartMonthFromEnd(endMonth), day: 1 };
  return { month: endMonth, day: endDay + 1 };
}

const pad = (n: number) => String(n).padStart(2, "0");
const validDay = (d: number | undefined) => (d && d >= 1 && d <= 31 ? Math.floor(d) : 1);

/**
 * The fiscal year (identified by its start year) that contains `date` (YYYY-MM-DD). `startDay`
 * is the day of the month the fiscal year starts on (1 unless its end isn't a month end).
 */
export function fiscalYearOf(date: string, startMonth = 1, startDay = 1): number {
  const y = Number(date.slice(0, 4));
  const sm = startMonth >= 1 && startMonth <= 12 ? startMonth : 1;
  const start = `${pad(sm)}-${pad(validDay(startDay))}`;
  return date.slice(5, 10) < start ? y - 1 : y;
}

/** First and last day of fiscal year `year` (YYYY-MM-DD). */
export function fiscalYearRange(
  year: number | string,
  startMonth = 1,
  startDay = 1,
): { start: string; end: string } {
  const y = Number(year);
  const sm = startMonth >= 1 && startMonth <= 12 ? startMonth : 1;
  const sd = validDay(startDay);
  // The day before the next fiscal year starts.
  const end = new Date(Date.UTC(y + 1, sm - 1, sd) - 86_400_000);
  return {
    start: `${y}-${pad(sm)}-${pad(sd)}`,
    end: `${end.getUTCFullYear()}-${pad(end.getUTCMonth() + 1)}-${pad(end.getUTCDate())}`,
  };
}

/** First day of the fiscal year that contains `date` (YYYY-MM-DD). */
export function fiscalYearStartOf(date: string, startMonth = 1, startDay = 1): string {
  return fiscalYearRange(fiscalYearOf(date, startMonth, startDay), startMonth, startDay).start;
}

const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Where the business's fiscal year starts: the month (1-12) and day (1 unless the year end isn't a
 * month end, e.g. December 31 for a December 30 year end). Every fiscal period (the reports'
 * default period, the dashboard's years and charts) comes from this, so they always agree.
 */
export type FiscalStart = { month: number; day: number };

/** The fiscal start of a business profile (BusinessProfile, ReportBusinessInfo). */
export function fiscalStartOf(info: {
  fiscalYearStartMonth?: number | null;
  fiscalYearStartDay?: number | null;
}): FiscalStart {
  const month = Number(info.fiscalYearStartMonth);
  const day = Number(info.fiscalYearStartDay);
  return {
    month: month >= 1 && month <= 12 ? month : 1,
    day: day >= 1 && day <= 31 ? Math.floor(day) : 1,
  };
}

/** The fiscal year (by the year it starts in) containing `date`, and its first and last day. */
export function fiscalPeriod(
  date: string,
  start: FiscalStart,
): { year: number; start: string; end: string } {
  const year = fiscalYearOf(date, start.month, start.day);
  return { year, ...fiscalYearRange(year, start.month, start.day) };
}

/** Fiscal year `year`'s first and last day. */
export function fiscalYearDates(year: number | string, start: FiscalStart) {
  return fiscalYearRange(year, start.month, start.day);
}

const iso = (y: number, m: number, d: number) => {
  // Month m (1-based, may run past 12) of year y, day d clamped to that month's last day.
  const first = new Date(Date.UTC(y, m - 1, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(d, last))}`;
};
const dayBefore = (date: string) => {
  const t = Date.parse(`${date}T00:00:00Z`) - 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
};

export type MonthBucket = {
  /** YYYY-MM of the month it is named after. */
  key: string;
  /** "Jan" … "Dec". */
  label: string;
  year: number;
  month: number;
  /** First and last day (YYYY-MM-DD). */
  start: string;
  end: string;
};

/**
 * The months of a period, for a report's monthly columns: from `start`, a month at a time on
 * `start`'s day of the month (calendar months when it is the 1st). A fiscal year that starts on
 * December 31 has twelve months, December 31 – January 30 ("Jan") to December 1 – 30 ("Dec"); each
 * is named after the calendar month most of its days are in. Null for less than two months or more
 * than twelve.
 */
export function periodMonths(start: string, end: string): MonthBucket[] | null {
  const buckets = monthBuckets(start, end, 12);
  return buckets && buckets.length >= 2 ? buckets : null;
}

/**
 * The months of any period, as periodMonths lays them out (a month at a time on `start`'s day), up
 * to `limit` of them: null when the period is longer (or the dates are invalid). The dashboard's
 * charts use it for periods longer than a year (#565).
 */
export function monthBuckets(start: string, end: string, limit = 120): MonthBucket[] | null {
  const [sy, sm, sd] = start.split("-").map(Number);
  if (!sy || !sm || !sd || !end || end < start) return null;
  const buckets: MonthBucket[] = [];
  for (let i = 0; i <= limit; i++) {
    const from = iso(sy, sm + i, sd);
    if (from > end) break;
    if (i === limit) return null;
    const next = iso(sy, sm + i + 1, sd);
    const to = next > end ? end : dayBefore(next);
    const named = sd <= 16 ? from : dayBefore(next);
    const year = Number(named.slice(0, 4));
    const month = Number(named.slice(5, 7));
    buckets.push({
      key: named.slice(0, 7),
      label: SHORT[month - 1],
      year,
      month,
      start: from,
      end: to,
    });
  }
  return buckets;
}

/** The twelve month labels of a fiscal year in order ("Jul", "Aug", ... "Jun"). */
export function fiscalMonthLabels(startMonth = 1, startDay = 1): string[] {
  const sm = startMonth >= 1 && startMonth <= 12 ? startMonth : 1;
  const range = fiscalYearRange(2001, sm, startDay);
  return (
    periodMonths(range.start, range.end)?.map((b) => b.label) ??
    Array.from({ length: 12 }, (_, i) => SHORT[(sm - 1 + i) % 12])
  );
}

/** Short name of fiscal year `year`: "2026" for a calendar fiscal year, otherwise "2026–27". */
export function fiscalYearLabel(year: number | string, startMonth = 1, startDay = 1): string {
  const y = Number(year);
  if (!(startMonth > 1 && startMonth <= 12) && validDay(startDay) === 1) return String(y);
  return `${y}–${String((y + 1) % 100).padStart(2, "0")}`;
}
