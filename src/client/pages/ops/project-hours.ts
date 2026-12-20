// Project overview → Hours Logged (FreshBooks: the project's hours over its life, billable and
// non-billable). Buckets the project's time entries by week or month, with the empty periods in
// between, so the chart shows gaps as gaps.
import type { GenericRow } from "../../lib/api";
import { entryDate, entryIsBillable, entrySeconds } from "./projects";

export type HoursGranularity = "week" | "month";

export type HoursBucket = {
  /** The period's first day, YYYY-MM-DD. */
  start: string;
  billableSeconds: number;
  nonBillableSeconds: number;
};

const DAY = 86_400_000;

function utc(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The first day of the week or month `date` is in (weeks start on `weekStart`, 0 = Sunday). */
export function periodStart(date: string, granularity: HoursGranularity, weekStart = 0): string {
  if (granularity === "month") return `${date.slice(0, 7)}-01`;
  const ms = utc(date);
  const dow = new Date(ms).getUTCDay();
  return iso(ms - ((dow - weekStart + 7) % 7) * DAY);
}

function nextPeriod(start: string, granularity: HoursGranularity): string {
  if (granularity === "week") return iso(utc(start) + 7 * DAY);
  const [y, m] = start.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/**
 * The entries' hours per week or month, oldest first, from the first period with time to the last
 * (or `through`, when later). At most `limit` periods: the latest ones.
 */
export function bucketProjectHours(
  entries: GenericRow[],
  granularity: HoursGranularity,
  opts: { weekStart?: number; through?: string; limit?: number } = {},
): HoursBucket[] {
  const weekStart = opts.weekStart ?? 0;
  const byStart = new Map<string, HoursBucket>();
  for (const e of entries) {
    const date = entryDate(e);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const secs = entrySeconds(e);
    if (!(secs > 0)) continue;
    const start = periodStart(date, granularity, weekStart);
    const b = byStart.get(start) ?? { start, billableSeconds: 0, nonBillableSeconds: 0 };
    if (entryIsBillable(e)) b.billableSeconds += secs;
    else b.nonBillableSeconds += secs;
    byStart.set(start, b);
  }
  if (!byStart.size) return [];
  const starts = [...byStart.keys()].sort();
  let last = starts[starts.length - 1];
  if (opts.through && /^\d{4}-\d{2}-\d{2}$/.test(opts.through)) {
    const t = periodStart(opts.through, granularity, weekStart);
    if (t > last) last = t;
  }
  const out: HoursBucket[] = [];
  for (let s = starts[0]; s <= last; s = nextPeriod(s, granularity))
    out.push(byStart.get(s) ?? { start: s, billableSeconds: 0, nonBillableSeconds: 0 });
  const limit = opts.limit ?? 0;
  return limit > 0 && out.length > limit ? out.slice(-limit) : out;
}

/** Week when the project's time spans 16 weeks or less, else month. */
export function defaultGranularity(entries: GenericRow[]): HoursGranularity {
  const dates = entries
    .map(entryDate)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  if (dates.length < 2) return "week";
  return utc(dates[dates.length - 1]) - utc(dates[0]) > 16 * 7 * DAY ? "month" : "week";
}
