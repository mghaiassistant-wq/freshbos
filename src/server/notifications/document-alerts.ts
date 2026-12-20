/**
 * The daily document alerts, as FreshBooks notifies them (#570):
 * - "[Client] still hasn't viewed the invoice you sent last week. Follow-up" (and estimates):
 *   `invoice.not_viewed` / `estimate.not_viewed`, for a document last emailed 7 to 14 days ago that
 *   the client hasn't opened.
 * - "[Client] is now late to pay invoice [number] ([amount])": `invoice.overdue`, the day after the
 *   due date (business time zone), with a balance left.
 *
 * Runs once a day in the Durable Object alarm (src/server/runtime/database-do.ts). Each alert is
 * claimed in `notification_alerts` before it is recorded, so it is told once: per send for "not
 * viewed", per due date for "overdue" (a new due date that passes is told again). The events reach
 * the bell, and the owners' and admins' email and push by their own switches
 * (src/server/notifications/notification-emails.ts).
 *
 * Cheap on large books: both reads filter in SQL on an index (migration 51) and read only the last
 * two weeks of sent emails and the invoices due in the last few days; at most ALERTS_PER_RUN are
 * recorded per run, the rest in the next run a second later.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { APP_NAME } from "../../shared/app-info";
import { zonedMorning } from "../recurring/recurring";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { getMeta, setMeta } from "../services/auth-store";
import { claimNotificationAlert } from "./preferences";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

const DAY_MS = 24 * 60 * 60 * 1000;
/** "The invoice you sent last week": the last email went out at least this long ago... */
export const NOT_VIEWED_AFTER_DAYS = 7;
/** ...and not longer ago than this (older sends were never alerted: turning this on stays quiet). */
const NOT_VIEWED_WINDOW_DAYS = 14;
/** An invoice that went overdue while the alarm didn't run is still told, up to this many days late. */
const OVERDUE_CATCH_UP_DAYS = 3;
/** Alerts recorded per alarm run. */
export const ALERTS_PER_RUN = 100;
/** The business day the alerts last ran for (app_meta). */
const LAST_RUN_KEY = "notification_alerts_day";

const lc = (col: string) => `lower(coalesce(${col}, ''))`;
const rawJsonNull = (table: string, path: string) =>
  `(CASE WHEN json_valid(${table}.raw_json) THEN json_extract(${table}.raw_json, '${path}') END) IS NULL`;

type NotViewedRow = {
  entity: "invoice" | "estimate";
  source_id: string;
  number: string | null;
  client_source_id: string | null;
  organization: string | null;
  amount: string | null;
  currency_code: string | null;
  sent_at: string;
};

type OverdueRow = {
  source_id: string;
  invoice_number: string | null;
  client_source_id: string | null;
  organization: string | null;
  outstanding: string | null;
  amount: string | null;
  currency_code: string | null;
  due_date: string;
};

function addDays(date: string, days: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

/** Documents last emailed a week or two ago that the client hasn't opened (newest send per document). */
function notViewedDocuments(sqlite: SqliteDatabase, now: Date): NotViewedRow[] {
  const before = new Date(now.getTime() - NOT_VIEWED_AFTER_DAYS * DAY_MS).toISOString();
  const after = new Date(now.getTime() - NOT_VIEWED_WINDOW_DAYS * DAY_MS).toISOString();
  const sends = `SELECT entity_type, entity_source_id, max(sent_at) AS sent_at
      FROM sent_emails
     WHERE sent_at >= ? AND entity_type IN ('invoice', 'estimate')
       AND coalesce(status, 'sent') = 'sent'
     GROUP BY entity_type, entity_source_id
    HAVING max(sent_at) < ?`;
  const invoiceSql = `SELECT 'invoice' AS entity, i.source_id, i.invoice_number AS number,
        i.client_source_id, i.organization, i.amount, i.currency_code, s.sent_at
      FROM (${sends}) s JOIN invoices i ON i.source_id = s.entity_source_id
     WHERE s.entity_type = 'invoice'
       AND coalesce(i.visibility_state, 0) = 0
       AND coalesce(i.payment_status, '') <> 'paid'
       AND 'sent' IN (${lc("i.status")}, ${lc("i.display_status")}, ${lc("i.v3_status")})
       AND 'viewed' NOT IN (${lc("i.status")}, ${lc("i.display_status")}, ${lc("i.v3_status")})
       AND ${rawJsonNull("i", "$.last_viewed_at")}`;
  const estimateSql = `SELECT 'estimate' AS entity, e.source_id, e.estimate_number AS number,
        e.client_source_id, e.organization, e.amount, e.currency_code, s.sent_at
      FROM (${sends}) s JOIN estimates e ON e.source_id = s.entity_source_id
     WHERE s.entity_type = 'estimate'
       AND coalesce(e.visibility_state, 0) = 0
       AND coalesce(e.accepted, 0) = 0 AND coalesce(e.invoiced, 0) = 0
       AND 'sent' IN (${lc("e.status")}, ${lc("e.ui_status")}, ${lc("e.display_status")})
       AND 'viewed' NOT IN (${lc("e.status")}, ${lc("e.ui_status")}, ${lc("e.display_status")}, ${lc("e.v3_status")})
       AND ${rawJsonNull("e", "$.last_viewed_at")}`;
  return [
    ...(sqlite.prepare(invoiceSql).all(after, before) as NotViewedRow[]),
    ...(sqlite.prepare(estimateSql).all(after, before) as NotViewedRow[]),
  ];
}

/** Invoices whose due date passed in the last few days with a balance left. */
function overdueInvoices(sqlite: SqliteDatabase, today: string): OverdueRow[] {
  return sqlite
    .prepare(
      `SELECT source_id, invoice_number, client_source_id, organization, outstanding, amount,
              currency_code, due_date
         FROM invoices
        WHERE due_date >= ? AND due_date < ?
          AND coalesce(visibility_state, 0) = 0
          AND coalesce(payment_status, '') <> 'paid'
          AND ${lc("status")} <> 'draft' AND ${lc("v3_status")} <> 'draft'
          AND ${lc("display_status")} <> 'draft'
          AND coalesce(CAST(outstanding AS REAL), CAST(amount AS REAL), 0) > 0`,
    )
    .all(addDays(today, -OVERDUE_CATCH_UP_DAYS), today) as OverdueRow[];
}

/**
 * One alarm step: records the day's alerts once per business day. Returns when to run next: the
 * next business morning, or a second from now when more alerts are waiting. Never throws.
 */
export function runDocumentAlertsStep(deps: {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  recordEvent: RecordEvent;
  now?: Date;
}): number | null {
  const now = deps.now ?? new Date();
  try {
    const info = loadReportBusinessInfo(deps.db);
    const today = businessToday(info);
    if (getMeta(deps.sqlite, LAST_RUN_KEY) === today) return documentAlertsPendingAt(deps);
    let recorded = 0;
    for (const row of notViewedDocuments(deps.sqlite, now)) {
      if (recorded >= ALERTS_PER_RUN) return now.getTime() + 1_000;
      if (
        !claimNotificationAlert(
          deps.sqlite,
          `not_viewed:${row.entity}:${row.source_id}:${row.sent_at}`,
        )
      )
        continue;
      recorded++;
      deps.recordEvent(`${row.entity}.not_viewed`, "alerts", {
        [`${row.entity}SourceId`]: row.source_id,
        [`${row.entity}Number`]: row.number,
        clientSourceId: row.client_source_id,
        organization: row.organization,
        amount: row.amount,
        currencyCode: row.currency_code,
        sentAt: row.sent_at,
      });
    }
    for (const row of overdueInvoices(deps.sqlite, today)) {
      if (recorded >= ALERTS_PER_RUN) return now.getTime() + 1_000;
      if (!claimNotificationAlert(deps.sqlite, `overdue:${row.source_id}:${row.due_date}`))
        continue;
      recorded++;
      deps.recordEvent("invoice.overdue", "alerts", {
        invoiceSourceId: row.source_id,
        invoiceNumber: row.invoice_number,
        clientSourceId: row.client_source_id,
        organization: row.organization,
        outstanding: row.outstanding ?? row.amount,
        currencyCode: row.currency_code,
        dueDate: row.due_date,
      });
    }
    setMeta(deps.sqlite, LAST_RUN_KEY, today);
    return zonedMorning(addDays(today, 1), info.timezone);
  } catch (err) {
    console.error(`[${APP_NAME}] Notification alerts step failed`, err);
    return null;
  }
}

/** When the alerts next run: now if today's haven't, else the next business morning. Never throws. */
export function documentAlertsPendingAt(deps: {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
}): number | null {
  try {
    const info = loadReportBusinessInfo(deps.db);
    const today = businessToday(info);
    if (getMeta(deps.sqlite, LAST_RUN_KEY) !== today) return Date.now();
    return zonedMorning(addDays(today, 1), info.timezone);
  } catch {
    return null;
  }
}
