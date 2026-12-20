/**
 * "Start importing from" for bank feeds and statement imports (#286). Like FreshBooks, connecting a
 * bank asks how far back to import (Today, This month, This year or a custom date), so transactions
 * that are already in the books aren't pulled in again. The date is kept on each bank connection
 * (raw_json.importFrom, YYYY-MM-DD): Plaid and SimpleFIN syncs skip anything dated before it, and a
 * statement import into the account skips those rows too.
 */

export const IMPORT_FROM_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type ImportFromPreset = "all" | "today" | "month" | "year" | "custom";

/** A valid YYYY-MM-DD start date, or null. */
export function normalizeImportFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!IMPORT_FROM_PATTERN.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? null : v;
}

/** True when a transaction dated `date` is before the start date (and so isn't imported). */
export function isBeforeImportFrom(
  date: string | null | undefined,
  importFrom: string | null | undefined,
): boolean {
  if (!importFrom || !date) return false;
  return date.slice(0, 10) < importFrom;
}

/** The start date a preset means on `today` (YYYY-MM-DD); null for everything the bank sends. */
export function importFromForPreset(
  preset: ImportFromPreset,
  today: string,
  custom?: string | null,
): string | null {
  switch (preset) {
    case "today":
      return today;
    case "month":
      return `${today.slice(0, 7)}-01`;
    case "year":
      return `${today.slice(0, 4)}-01-01`;
    case "custom":
      return normalizeImportFrom(custom);
    default:
      return null;
  }
}

/**
 * Days of history to ask Plaid for when a login is first connected (Link's
 * `transactions.days_requested`: 1 to 730, Plaid's default is 90). Enough to reach the start date;
 * undefined (Plaid's default) without one.
 */
export function plaidDaysRequested(importFrom: string | null | undefined, today: string) {
  const from = normalizeImportFrom(importFrom);
  if (!from) return undefined;
  const days =
    Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) +
    1;
  return Math.min(730, Math.max(1, days));
}
