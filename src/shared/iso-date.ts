/**
 * Calendar-date checks shared by the API and the client. `Date.parse("2026-02-30")` rolls over to
 * March 2, so a regex plus Date.parse lets impossible dates through: these check the day exists.
 */

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** Days in `month` (1-12) of `year`, leap years included. */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** True when `value` starts with a YYYY-MM-DD date that exists on the calendar (2024-02-29 yes, 2026-02-30 no). */
export function isRealIsoDay(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_DAY.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** True for exactly YYYY-MM-DD, and a real calendar day. */
export function isRealIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && isRealIsoDay(value);
}

/** The message the API returns for a date that doesn't exist. */
export function invalidDateMessage(value: string): string {
  return `${value.slice(0, 10)} isn't a real date`;
}
