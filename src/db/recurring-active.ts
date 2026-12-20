/**
 * When a recurring template counts toward Monthly Recurring Revenue: not deleted, and its status
 * isn't one that stops billing. Shared by the report (src/server/recurring/mrr-history.ts) and
 * migration 53's backfill of template history (#635).
 */
const INACTIVE_WORDS = ["cancel", "inactive", "ended", "stopped", "paused", "disabled", "complete"];

export const INACTIVE_RECURRING_STATUS = new RegExp(INACTIVE_WORDS.join("|"), "i");

/** The same test in SQL, on `recurring_profiles` columns. */
export const ACTIVE_RECURRING_SQL = `(coalesce(visibility_state, 0) <> 1 AND ${INACTIVE_WORDS.map(
  (w) => `lower(coalesce(status, '')) NOT LIKE '%${w}%'`,
).join(" AND ")})`;
