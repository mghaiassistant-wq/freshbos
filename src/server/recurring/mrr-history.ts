/**
 * Recurring template history for Monthly Recurring Revenue by month (#635).
 *
 * A template (recurring_profiles) only holds its state today. Each change that moves its MRR (it
 * starts, its amount, frequency or currency changes, it is paused, resumed, stopped, completed or
 * deleted) appends one row to recurring_profile_events with the template's state from that date.
 * MRR at a month end is then each template's last state on or before that date, worked out in one
 * pass over the events.
 *
 * Templates from before the history (migration 53) or from a FreshBooks import are backfilled: they
 * started at their create date with their current amount, and an inactive one stopped at its last
 * update. The report also reads a template whose history is missing or behind (a write path that
 * didn't record) the same way, so today's figure always matches the template.
 */
import { sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { ACTIVE_RECURRING_SQL, INACTIVE_RECURRING_STATUS } from "../../db/recurring-active";

export { ACTIVE_RECURRING_SQL, INACTIVE_RECURRING_STATUS };

export type RecurringState = {
  active: boolean;
  status: string | null;
  amount: string | null;
  frequency: string | null;
  currencyCode: string | null;
};

export type RecurringProfileNow = RecurringState & {
  sourceId: string;
  createDate: string | null;
  updatedAt: string | null;
};

export type RecurringEvent = RecurringState & {
  id: number;
  profileSourceId: string;
  date: string;
  kind: string;
};

export function isRecurringActive(p: {
  status: string | null;
  visibilityState: number | null;
}): boolean {
  return p.visibilityState !== 1 && !INACTIVE_RECURRING_STATUS.test(p.status ?? "");
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;
/** The YYYY-MM-DD at the start of a stored date or timestamp, or null. */
function day(value: string | null | undefined): string | null {
  return value && ISO_DAY.test(value) ? value.slice(0, 10) : null;
}

export const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

export function sameRecurringState(a: RecurringState, b: RecurringState): boolean {
  const amount = (v: string | null) => (v === null || v === "" ? Number.NaN : Number(v));
  return (
    a.active === b.active &&
    (amount(a.amount) === amount(b.amount) || (a.amount ?? "") === (b.amount ?? "")) &&
    (a.frequency ?? "") === (b.frequency ?? "") &&
    (a.currencyCode ?? "").toUpperCase() === (b.currencyCode ?? "").toUpperCase()
  );
}

/** What happened between two states: started, changed, paused, resumed or stopped. */
export function eventKind(prev: RecurringState | null, next: RecurringState): string {
  if (!prev)
    return next.active ? "started" : /paus/i.test(next.status ?? "") ? "paused" : "stopped";
  if (prev.active && !next.active) return /paus/i.test(next.status ?? "") ? "paused" : "stopped";
  if (!prev.active && next.active) return "resumed";
  return "changed";
}

/**
 * A template's history as dated states, oldest first: its recorded events, else the backfill
 * (started at its create date, then stopped at its last update if it's inactive now). When the
 * template today differs from its last recorded state, today's state is added from its last update.
 */
export function recurringTimeline(
  profile: RecurringProfileNow,
  events: RecurringEvent[],
  today: string,
): Array<{ date: string; state: RecurringState }> {
  const updated = day(profile.updatedAt);
  const now: RecurringState = {
    active: profile.active,
    status: profile.status,
    amount: profile.amount,
    frequency: profile.frequency,
    currencyCode: profile.currencyCode,
  };
  if (events.length === 0) {
    const start = day(profile.createDate) ?? (updated ? minDay(updated, today) : today);
    const out = [{ date: start, state: { ...now, active: true } }];
    if (!now.active) out.push({ date: maxDay(start, minDay(updated ?? today, today)), state: now });
    return out;
  }
  const out = events.map((e) => ({ date: e.date, state: e as RecurringState }));
  const last = out[out.length - 1];
  if (!sameRecurringState(last.state, now))
    out.push({ date: maxDay(last.date, minDay(updated ?? today, today)), state: now });
  return out;
}

const SHORT_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** "Jan 2026" for a date in January 2026. */
export function monthLabel(date: string): string {
  return `${SHORT_MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

/** The last day of each month from `start`'s month to `end`'s month, at most `max` (the latest). */
export function monthEnds(start: string, end: string, max = 24): string[] {
  const out: string[] = [];
  let y = Number(start.slice(0, 4));
  let m = Number(start.slice(5, 7));
  const endY = Number(end.slice(0, 4));
  const endM = Number(end.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    out.push(`${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out.slice(-max);
}

/**
 * Each template's state at each date in `dates` (ascending): null before it started. One pass over
 * each timeline.
 */
export function statesAt(
  timeline: Array<{ date: string; state: RecurringState }>,
  dates: string[],
): Array<RecurringState | null> {
  const out: Array<RecurringState | null> = [];
  let i = -1;
  for (const d of dates) {
    while (i + 1 < timeline.length && timeline[i + 1].date <= d) i += 1;
    out.push(i >= 0 ? timeline[i].state : null);
  }
  return out;
}

/** Every recorded event, grouped by template, oldest first. */
export function loadRecurringEvents(db: DatabaseClient): Map<string, RecurringEvent[]> {
  const rows = db.all<{
    id: number;
    profile_source_id: string;
    event_date: string;
    kind: string;
    active: number;
    status: string | null;
    amount: string | null;
    frequency: string | null;
    currency_code: string | null;
  }>(
    sql`SELECT id, profile_source_id, event_date, kind, active, status, amount, frequency, currency_code
        FROM recurring_profile_events ORDER BY profile_source_id, event_date, id`,
  );
  const out = new Map<string, RecurringEvent[]>();
  for (const r of rows) {
    const list = out.get(r.profile_source_id) ?? [];
    list.push({
      id: r.id,
      profileSourceId: r.profile_source_id,
      date: r.event_date,
      kind: r.kind,
      active: Boolean(r.active),
      status: r.status,
      amount: r.amount,
      frequency: r.frequency,
      currencyCode: r.currency_code,
    });
    out.set(r.profile_source_id, list);
  }
  return out;
}

function insertEvent(
  db: DatabaseClient,
  profileSourceId: string,
  date: string,
  kind: string,
  s: RecurringState,
) {
  db.run(
    sql`INSERT INTO recurring_profile_events
          (profile_source_id, event_date, kind, active, status, amount, frequency, currency_code, created_at)
        VALUES (${profileSourceId}, ${date}, ${kind}, ${s.active ? 1 : 0}, ${s.status}, ${s.amount},
          ${s.frequency}, ${s.currencyCode}, ${new Date().toISOString()})`,
  );
}

/**
 * Records the templates' current state when it changed since their last event (dated `today`, the
 * business's date). A template with no history yet gets it: from a Freshbos create that is its
 * state from its create date; with `backfill` (a FreshBooks import) it's the backfill above, with
 * `inactiveSince` as the date an inactive one stopped (else its last update).
 */
export function recordRecurringHistory(
  db: DatabaseClient,
  sourceIds: string[],
  today: string,
  opts: { backfill?: boolean; inactiveSince?: string } = {},
): void {
  for (const sourceId of new Set(sourceIds)) {
    const p = db.get<{
      status: string | null;
      amount: string | null;
      frequency: string | null;
      currency_code: string | null;
      visibility_state: number | null;
      create_date: string | null;
      updated_at: string | null;
    }>(
      sql`SELECT status, amount, frequency, currency_code, visibility_state, create_date, updated_at
          FROM recurring_profiles WHERE source_id = ${sourceId}`,
    );
    if (!p) continue;
    const now: RecurringState = {
      active: isRecurringActive({ status: p.status, visibilityState: p.visibility_state }),
      status: p.status,
      amount: p.amount,
      frequency: p.frequency,
      currencyCode: p.currency_code,
    };
    const last = db.get<{
      event_date: string;
      active: number;
      status: string | null;
      amount: string | null;
      frequency: string | null;
      currency_code: string | null;
    }>(
      sql`SELECT event_date, active, status, amount, frequency, currency_code
          FROM recurring_profile_events WHERE profile_source_id = ${sourceId}
          ORDER BY event_date DESC, id DESC LIMIT 1`,
    );
    if (!last) {
      const start = day(p.create_date) ?? today;
      if (opts.backfill && !now.active) {
        insertEvent(db, sourceId, start, "started", { ...now, active: true });
        const stopped = maxDay(
          start,
          minDay(opts.inactiveSince ?? day(p.updated_at) ?? today, today),
        );
        insertEvent(db, sourceId, stopped, eventKind({ ...now, active: true }, now), now);
      } else insertEvent(db, sourceId, start, eventKind(null, now), now);
      continue;
    }
    const prev: RecurringState = {
      active: Boolean(last.active),
      status: last.status,
      amount: last.amount,
      frequency: last.frequency,
      currencyCode: last.currency_code,
    };
    if (sameRecurringState(prev, now)) continue;
    insertEvent(db, sourceId, maxDay(last.event_date, today), eventKind(prev, now), now);
  }
}
