/**
 * Recurring invoices, the way FreshBooks recurring templates work:
 *
 * - A template (recurring_profiles) issues an invoice on its next issue date, then moves the date on
 *   by its frequency: "w", "2w", "m", "3m", "y", ... (FreshBooks codes; "d" days also works).
 * - "Send automatically" (sendEmail) emails each invoice to the client, with the PDF when includePdf
 *   is on, and marks it sent. Otherwise the invoice is left as a draft to review and send.
 * - A template can stop after a number of invoices (totalOccurrences; 0 = no end). It is then
 *   marked completed.
 * - FreshBooks date placeholders in lines and notes (::day::, ::month::, ::year::, with offsets such
 *   as ::year+1:: or ::month-1::) are filled in from the issue date.
 *
 * Runs in the Durable Object's alarm (src/server/runtime/database-do.ts). Each issue date is recorded
 * in recurring_runs before anything is sent, so a retried alarm never issues or emails twice.
 * When several issue dates were missed (the Worker was idle, or a date was set in the past), every
 * missed invoice is created, but only the most recent one is emailed: a client never gets a burst.
 *
 * Imported FreshBooks templates have no next issue date (FreshBooks' API doesn't return it), so they
 * do nothing until the owner sets one: FreshBooks keeps billing until then.
 *
 * Auto-bill (autoBill): the client's saved card is charged as soon as the invoice is created
 * (src/server/payments/saved-cards.ts), then the invoice is emailed or marked sent. Like email, only
 * the most recent missed date is charged. A failed charge leaves the invoice unpaid with its pay link.
 *
 * Client credit (Settings → Recurring Templates → "Automatically apply client credit", on by default
 * like FreshBooks): credit the client has (credit notes, overpayments) is applied to each new invoice
 * before it is charged or sent, so the client is only billed for what's left.
 */
import { paymentTermsDaysFor } from "../repositories/payment-terms";
import { trackAutomaticChanges } from "../audit/record-changes";
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { clients, recurringProfiles } from "../../db/schema";
import { autoBillInvoice } from "../payments/saved-cards";
import { oneAtATime } from "../payments/charge-lock";
import type { AutoBillResult } from "../payments/saved-cards";
import { loadReportBusinessInfo, businessToday } from "../repositories/business-info";
import { isDateLocked } from "../repositories/lock-date";
import { addLockedSkip } from "./locked-skips";
import { recordRecurringHistory } from "./mrr-history";
import type { LockedSkip } from "./locked-skips";
import {
  createTypedResource,
  discountCopied,
  executeResourceAction,
  getResource,
  unbilledTimeLinesForClient,
  withStoredAmounts,
} from "../repositories/resources";
import { fromThousandths, toThousandths } from "../../shared/money";
import { unbilledExpenseLines } from "../../shared/project-expenses";
import type { ProjectExpenseRow } from "../../shared/project-expenses";
import { clientDocumentLocale } from "../document-locale";
import { readSettings } from "../settings-store";
import { sendEmail } from "../services/email-service";
import type { StripeConfig } from "../stripe";

type Profile = typeof recurringProfiles.$inferSelect;
/** `stripe`: the Stripe config when online payments are ready (needed to auto-bill). */
export type Deps = { db: DatabaseClient; sqlite: SqliteDatabase; stripe?: StripeConfig | null };
export type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

/** Most invoices one template issues in one run (catch-up after a long idle period). */
const MAX_CATCH_UP = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

function parseISO(date: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}

function iso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function addDays(date: string, days: number): string {
  const p = parseISO(date);
  if (!p) return date;
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Adds months, keeping `anchorDay` (the template's day of month) and clamping to short months. */
export function addMonths(date: string, months: number, anchorDay?: number): string {
  const p = parseISO(date);
  if (!p) return date;
  const total = p.y * 12 + (p.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  return iso(y, m, Math.min(anchorDay ?? p.d, daysInMonth(y, m)));
}

/** Parses a FreshBooks frequency ("m", "2w", "3m", "y", "14d"). Null when it isn't one. */
const FREQUENCY_LABELS: Record<string, string> = {
  daily: "d",
  weekly: "w",
  "every 2 weeks": "2w",
  biweekly: "2w",
  "every 4 weeks": "4w",
  monthly: "m",
  "every 2 months": "2m",
  quarterly: "3m",
  "every 6 months": "6m",
  "semi-annually": "6m",
  yearly: "y",
  annually: "y",
  "every 2 years": "2y",
};

export function parseFrequency(
  frequency: string | null | undefined,
): { count: number; unit: "d" | "w" | "m" | "y" } | null {
  const trimmed = (frequency ?? "").trim();
  const code = FREQUENCY_LABELS[trimmed.toLowerCase()] ?? trimmed;
  const m = /^(\d*)\s*([dwmy])$/i.exec(code);
  if (!m) return null;
  const count = Number(m[1] || 1);
  if (!Number.isFinite(count) || count < 1 || count > 366) return null;
  return { count, unit: m[2].toLowerCase() as "d" | "w" | "m" | "y" };
}

/** The issue date after `date` for a frequency. Monthly and yearly keep the template's day. */
export function nextIssueDate(
  date: string,
  frequency: string | null | undefined,
  anchorDay?: number,
): string | null {
  const f = parseFrequency(frequency);
  if (!f) return null;
  if (f.unit === "d") return addDays(date, f.count);
  if (f.unit === "w") return addDays(date, 7 * f.count);
  return addMonths(date, f.unit === "m" ? f.count : 12 * f.count, anchorDay);
}

// ---------------------------------------------------------------------------
// FreshBooks placeholders: ::day::, ::month::, ::quarter::, ::year::, with +/- offsets
// ---------------------------------------------------------------------------

export function fillDatePlaceholders(text: string, issueDate: string, locale = "en-US"): string {
  if (!text.includes("::")) return text;
  const p = parseISO(issueDate);
  if (!p) return text;
  return text.replaceAll(
    /::(day|month|quarter|year)([+-]\d{1,3})?::/gi,
    (_m, unit: string, offsetRaw?: string) => {
      const offset = offsetRaw ? Number(offsetRaw) : 0;
      const u = unit.toLowerCase();
      if (u === "year") return String(p.y + offset);
      // FreshBooks writes the quarter as Q1-Q4; an offset counts whole quarters (Q1 - 1 is Q4).
      if (u === "quarter") return `Q${((((Math.floor((p.m - 1) / 3) + offset) % 4) + 4) % 4) + 1}`;
      if (u === "month") {
        const shifted = parseISO(addMonths(iso(p.y, p.m, 1), offset))!;
        try {
          return new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
            new Date(Date.UTC(shifted.y, shifted.m - 1, 1)),
          );
        } catch {
          return new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(
            new Date(Date.UTC(shifted.y, shifted.m - 1, 1)),
          );
        }
      }
      return String(parseISO(addDays(issueDate, offset))!.d);
    },
  );
}

// ---------------------------------------------------------------------------
// Which templates are due
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Schedules, shared by recurring invoices and recurring expenses (recurring-expenses.ts)
// ---------------------------------------------------------------------------

/** The schedule part of any recurring template. */
export type Schedule = {
  nextDate: string | null;
  frequency: string | null;
  /** Day of the month monthly and yearly schedules keep (defaults to the next date's day). */
  anchorDay?: number | null;
  /** How many have been created so far, and how many in total (0 = until stopped). */
  occurrences?: number | null;
  totalOccurrences?: number | null;
  /** Last date anything may be created on (inclusive), or null for no end date. */
  endDate?: string | null;
};

/** True when the schedule has an end and has reached it after `created` occurrences / at `next`. */
export function scheduleFinished(s: Schedule, created: number, next: string | null): boolean {
  const total = s.totalOccurrences ?? 0;
  if (total > 0 && created >= total) return true;
  if (!next) return true;
  return Boolean(s.endDate && parseISO(s.endDate) && next > s.endDate);
}

/** Whether a schedule still has a next date to act on (ignores status, which each kind keeps). */
export function scheduleLive(s: Schedule): boolean {
  if (!s.nextDate || !parseISO(s.nextDate)) return false;
  if (!parseFrequency(s.frequency)) return false;
  return !scheduleFinished(s, s.occurrences ?? 0, s.nextDate);
}

export function scheduleAnchorDay(s: Schedule): number | undefined {
  return Number(s.anchorDay) || parseISO(s.nextDate ?? "")?.d;
}

/**
 * Every date due by `today` (oldest first, at most `max`, never past the schedule's end), the
 * date after them, and whether the schedule ends once those dates are created.
 */
export function datesDue(
  s: Schedule,
  today: string,
  max = MAX_CATCH_UP,
): { dates: string[]; next: string | null; finished: boolean } {
  const anchorDay = scheduleAnchorDay(s);
  const created = s.occurrences ?? 0;
  const dates: string[] = [];
  let next: string | null = s.nextDate;
  while (
    next &&
    next <= today &&
    dates.length < max &&
    !scheduleFinished(s, created + dates.length, next)
  ) {
    dates.push(next);
    next = nextIssueDate(next, s.frequency, anchorDay);
  }
  return { dates, next, finished: scheduleFinished(s, created + dates.length, next) };
}

/**
 * When an alarm should run for schedules whose earliest next date is `earliestDate`: now if it's
 * due, otherwise early that morning (06:00 in the business timezone). Null when nothing is pending.
 */
export function scheduleAlarmAt(
  db: DatabaseClient,
  earliestDate: string | null,
  now = Date.now(),
): number | null {
  if (!earliestDate) return null;
  const info = loadReportBusinessInfo(db);
  if (earliestDate <= businessToday(info)) return now + 2_000;
  return Math.max(now + 2_000, zonedMorning(earliestDate, info.timezone));
}

/**
 * Records one run of a template for a date, before anything is created. False when it was already
 * recorded (a retried alarm): the caller must then do nothing. Both run tables share this shape.
 */
export function claimRun(
  sqlite: SqliteDatabase,
  table: "recurring_runs" | "recurring_expense_runs",
  profileSourceId: string,
  issueDate: string,
): boolean {
  const res = sqlite
    .prepare(
      `INSERT OR IGNORE INTO ${table} (profile_source_id, issue_date, created_at) VALUES (?, ?, ?)`,
    )
    .run(profileSourceId, issueDate, new Date().toISOString()) as { changes?: number };
  return (res.changes ?? 0) > 0;
}

/**
 * Source ids of deleted clients (visibility_state 1). A deleted client's templates and retainers are
 * stopped (#342): nothing is issued, emailed or charged to them. Archived clients still bill, as their
 * archived templates do in FreshBooks.
 */
export function deletedClientIds(db: DatabaseClient): Set<string> {
  return new Set(
    db
      .all<{ id: string }>(sql`SELECT source_id AS id FROM clients WHERE visibility_state = 1`)
      .map((r) => r.id),
  );
}

/** Why a client can't be billed by a template or retainer, or null when it can. */
export function clientBillingBlock(db: DatabaseClient, clientSourceId: string): string | null {
  const row = db.get<{ v: number | null }>(
    sql`SELECT visibility_state AS v FROM clients WHERE source_id = ${clientSourceId}`,
  );
  if (!row) return "no longer exists";
  if (Number(row.v ?? 0) === 1) return "was deleted. Restore the client to invoice them again";
  return null;
}

function isActive(p: Profile, deletedClients?: Set<string>): boolean {
  if (p.clientSourceId && deletedClients?.has(p.clientSourceId)) return false;
  // Deleted templates never run. Archived ones still do, as in FreshBooks ("Active and archived
  // recurring templates will continue to generate"); imported ones arrive Paused anyway.
  if ((p.visibilityState ?? 0) === 1) return false;
  const status = (p.status ?? "active").toLowerCase();
  if (status !== "active") return false;
  return scheduleLive(p);
}

/** Active templates whose next issue date is today or earlier (business timezone). */
export function dueProfiles(
  db: DatabaseClient,
  today = businessToday(loadReportBusinessInfo(db)),
): Profile[] {
  const deletedClients = deletedClientIds(db);
  return db
    .select()
    .from(recurringProfiles)
    .all()
    .filter((p) => isActive(p, deletedClients) && p.nextDate! <= today && !failedToday(p, today));
}

/**
 * When the alarm should next run for recurring invoices: now if something is due, otherwise early on
 * the next issue date (06:00 in the business timezone). Null when no template is active.
 */
export function recurringPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  let earliest: string | null = null;
  const today = businessToday(loadReportBusinessInfo(db));
  const deletedClients = deletedClientIds(db);
  for (const p of db.select().from(recurringProfiles).all()) {
    if (!isActive(p, deletedClients)) continue;
    // A date that failed today is tried again tomorrow.
    const date = failedToday(p, today) ? addDays(today, 1) : p.nextDate!;
    if (!earliest || date < earliest) earliest = date;
  }
  return scheduleAlarmAt(db, earliest, now);
}

/** Epoch ms of 06:00 on `date` in `timeZone`. */
export function zonedMorning(date: string, timeZone: string): number {
  return zonedTime(date, timeZone, 6);
}

/**
 * Epoch ms of `hour`:00 on `date` (YYYY-MM-DD) in `timeZone`, e.g. local midnight with hour 0.
 * Falls back to UTC for an unknown timezone.
 */
export function zonedTime(date: string, timeZone: string, hour: number): number {
  const p = parseISO(date)!;
  const wanted = Date.UTC(p.y, p.m - 1, p.d, hour, 0, 0);
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    // The zone's offset at a moment: format it in the zone and compare with UTC.
    const offsetAt = (t: number) => {
      const parts = fmt.formatToParts(new Date(t));
      const get = (k: string) => Number(parts.find((x) => x.type === k)?.value);
      return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - t;
    };
    const first = wanted - offsetAt(wanted);
    // Again at the first answer, in case a daylight-saving change falls in between.
    return wanted - offsetAt(first);
  } catch {
    return wanted;
  }
}

// ---------------------------------------------------------------------------
// Issuing
// ---------------------------------------------------------------------------

export type IssueResult = {
  profileSourceId: string;
  issueDate: string;
  invoiceSourceId: string | null;
  sent: boolean;
  /** Why it wasn't emailed when the template sends automatically (left as a draft). */
  sendError?: string;
  skipped?: "already-issued";
  /** What happened when the template auto-bills the client's saved card. */
  autoBill?: AutoBillResult;
  /** Client credit applied to the new invoice (Settings → Recurring Templates), e.g. "25.00". */
  creditApplied?: string;
  /**
   * A template with an unbilled time and expenses line found nothing to bill: the $0 invoice is
   * made already paid, and isn't emailed or charged (FreshBooks: "a $0.00 paid invoice").
   */
  settledAtZero?: boolean;
  /** Unbilled time the unbilled line left off, and why (no rate, no flat-rate price). */
  unbilledSkipped?: string[];
};

/** Settings → Recurring Templates → "Automatically apply client credit" (default on). */
export function autoApplyCreditsEnabled(db: DatabaseClient): boolean {
  const section = readSettings(db)["recurring-templates"] as Record<string, unknown> | undefined;
  return section?.autoApplyCredits !== false;
}

/**
 * Applies the client's available credit to a new invoice, oldest credit first, until the invoice is
 * paid or the credit runs out (credit in another currency is left alone). Returns the amount applied.
 */
export async function applyClientCredits(
  db: DatabaseClient,
  invoiceSourceId: string,
): Promise<number> {
  let appliedMinor = 0;
  // Each pass uses one credit (or what's left of it); a client rarely has more than a few.
  for (let i = 0; i < 50; i += 1) {
    const before = getResource(db, "invoices", invoiceSourceId) as Record<string, unknown> | null;
    if (!before || !(Number(before.outstanding ?? before.amount ?? 0) > 0)) break;
    const res = (await executeResourceAction(
      db,
      "invoices",
      invoiceSourceId,
      "apply_credit",
      {},
    )) as { ok: boolean; payment?: Record<string, unknown> };
    if (!res.ok) break;
    // In thousandths: exact for a three-decimal currency's fils too.
    const amount = toThousandths(String(res.payment?.amount ?? 0));
    if (!(amount > 0)) break;
    appliedMinor += amount;
  }
  return appliedMinor / 1000;
}

/** The template's own due offset, else its client's payment terms or the business's (#735). */
function dueOffsetDays(db: DatabaseClient, profile: Profile): number {
  const raw = isRecord(profile.rawJson) ? profile.rawJson : {};
  const n = Number(raw.due_offset_days ?? raw.dueOffsetDays);
  return Number.isFinite(n) && n >= 0 && n <= 365
    ? Math.round(n)
    : paymentTermsDaysFor(db, profile.clientSourceId);
}

function templateLines(profile: Profile, issueDate: string, locale: string) {
  const lines = Array.isArray(profile.linesJson)
    ? (profile.linesJson as Array<Record<string, unknown>>)
    : [];
  const fill = (v: unknown) =>
    typeof v === "string" ? fillDatePlaceholders(v, issueDate, locale) : v;
  return lines.map((raw) => {
    // A template bills its own lines each time: never time or an expense an invoice already billed.
    // (Make Recurring on an invoice with imported time used to keep the links, and every issue date
    // then failed with "already billed" (#313). The unbilled line pulls new time instead.)
    const {
      modernTimeEntries: _t,
      modern_time_entries: _u,
      modernTimeEntriesJson: _v,
      expenseSourceId: _e,
      expenseid: _f,
      ...l
    } = raw;
    const unitCost = isRecord(l.unitCost)
      ? l.unitCost.amount
      : isRecord(l.unit_cost)
        ? l.unit_cost.amount
        : (l.unitCost ?? l.unit_cost ?? l.rate);
    return {
      ...l,
      name: fill(l.name),
      description: fill(l.description),
      qty: l.qty ?? l.quantity ?? 1,
      unitCost,
    };
  });
}

/**
 * A template's "unbilled time and expenses" line (FreshBooks: Add a Line → Import Unbilled Time and
 * Expenses on a recurring template): what to pull onto each invoice it makes. Kept in rawJson.unbilled.
 */
export type TemplateUnbilled = {
  time: boolean;
  expenses: boolean;
  /** How time is listed: a line per entry, per project and service, or per project. */
  format: "detailed" | "grouped" | "simple";
};

export function templateUnbilled(raw: unknown): TemplateUnbilled | null {
  const u = isRecord(raw) && isRecord(raw.unbilled) ? raw.unbilled : null;
  if (!u || (!u.time && !u.expenses)) return null;
  const format = u.format === "grouped" || u.format === "simple" ? u.format : "detailed";
  return { time: Boolean(u.time), expenses: Boolean(u.expenses), format };
}

/**
 * The client's unbilled billable time and expenses through the issue date, as invoice lines, for a
 * template with an unbilled line. Each invoice pulls whatever is unbilled when it's made, so nothing
 * is billed twice (the invoice marks them billed). Expenses in another currency are left off.
 */
function unbilledLines(
  deps: Deps,
  profile: Profile,
  issueDate: string,
): { lines: Array<Record<string, unknown>>; skipped: string[] } {
  const u = templateUnbilled(profile.rawJson);
  const clientSourceId = profile.clientSourceId;
  const lines: Array<Record<string, unknown>> = [];
  const skipped: string[] = [];
  if (!u || !clientSourceId) return { lines, skipped };
  const currencyCode = profile.currencyCode ?? loadReportBusinessInfo(deps.db).baseCurrency;
  if (u.time) {
    const time = unbilledTimeLinesForClient(deps.db, {
      clientSourceId,
      currencyCode,
      format: u.format,
      through: issueDate,
    });
    lines.push(...time.lines);
    skipped.push(...time.skipped);
  }
  if (u.expenses) {
    // An expense is the client's when it is assigned to the client or to one of the client's
    // projects (the same rule as the invoice editor's Add Unbilled Time & Expenses).
    const rows = deps.sqlite
      .prepare(
        `SELECT e.*, c.category AS category_name
         FROM expenses e
         LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
         LEFT JOIN projects p ON p.source_id = e.project_source_id
         WHERE COALESCE(e.client_source_id, p.client_source_id) = ? AND (e.date IS NULL OR e.date <= ?)
         ORDER BY e.date, e.id`,
      )
      .all(clientSourceId, issueDate) as ProjectExpenseRow[];
    lines.push(...unbilledExpenseLines(rows, currencyCode).lines);
  }
  return { lines, skipped };
}

/**
 * Who a template's invoices are emailed to and with what message (FreshBooks: the recurring
 * template's recipients and email). Empty fields fall back to the client's email and the invoice
 * email template (Settings → Email). Kept in rawJson.email.
 */
export function templateEmail(
  raw: unknown,
  issueDate: string,
  locale: string,
): { toEmail?: string; ccEmail?: string; subject?: string; body?: string } {
  const e = isRecord(raw) && isRecord(raw.email) ? raw.email : {};
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const fill = (v: unknown) => {
    const t = text(v);
    return t ? fillDatePlaceholders(t, issueDate, locale) : undefined;
  };
  return {
    toEmail: text(e.to),
    ccEmail: text(e.cc),
    subject: fill(e.subject),
    body: fill(e.message),
  };
}

/** Creates the invoice for one issue date of a template. Idempotent per (template, date). */
async function issueOne(
  deps: Deps,
  profile: Profile,
  issueDate: string,
  opts: { send: boolean; autoBill?: boolean; locale: string; recordEvent?: RecordEvent },
): Promise<IssueResult> {
  const base: IssueResult = {
    profileSourceId: profile.sourceId,
    issueDate,
    invoiceSourceId: null,
    sent: false,
  };
  if (!claimRun(deps.sqlite, "recurring_runs", profile.sourceId, issueDate))
    return { ...base, skipped: "already-issued" };

  // Placeholders are filled in the client's language ("Période décembre 2026" for a French client),
  // like the rest of the invoice; otherwise in the business's locale.
  const locale = clientDocumentLocale(deps.db, profile.clientSourceId).locale || opts.locale;
  const fill = (v: string | null) => (v ? fillDatePlaceholders(v, issueDate, locale) : v);
  let invoice: Record<string, unknown> | undefined;
  let unbilled: ReturnType<typeof unbilledLines>;
  try {
    unbilled = unbilledLines(deps, profile, issueDate);
    invoice = createIssuedInvoice(deps, profile, issueDate, locale, fill, unbilled.lines);
  } catch (err) {
    // Nothing was issued for this date: release it, so it is tried again rather than skipped (#313).
    deps.sqlite
      .prepare(
        "DELETE FROM recurring_runs WHERE profile_source_id = ? AND issue_date = ? AND invoice_source_id IS NULL",
      )
      .run(profile.sourceId, issueDate);
    throw err;
  }
  const invoiceSourceId = invoice ? String(invoice.sourceId) : null;
  deps.sqlite
    .prepare(
      "UPDATE recurring_runs SET invoice_source_id = ? WHERE profile_source_id = ? AND issue_date = ?",
    )
    .run(invoiceSourceId, profile.sourceId, issueDate);
  // The template the invoice came from, on the invoice itself (also known from recurring_runs).
  if (invoiceSourceId)
    deps.sqlite
      .prepare(
        "UPDATE invoices SET raw_json = json_set(COALESCE(raw_json, '{}'), '$.recurring_profile_source_id', ?) WHERE source_id = ?",
      )
      .run(profile.sourceId, invoiceSourceId);
  const result: IssueResult = {
    ...base,
    invoiceSourceId,
    ...(unbilled.skipped.length ? { unbilledSkipped: unbilled.skipped } : {}),
  };
  if (!invoiceSourceId) return result;
  // Time the unbilled line couldn't price is left off, not lost: tell the owner why, each time.
  if (unbilled.skipped.length)
    opts.recordEvent?.("recurring.unbilled_skipped", "recurring", {
      profileSourceId: profile.sourceId,
      invoiceSourceId,
      issueDate,
      reasons: unbilled.skipped,
    });
  // The audit trail: the invoice as the template made it, then what delivery changed (sent, credit).
  const audit = trackAutomaticChanges(deps.db);
  audit.created("invoices", invoiceSourceId);
  audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
  audit.watch("invoices", invoiceSourceId);
  if (templateUnbilled(profile.rawJson) && Number(invoice?.amount ?? 0) <= 0) {
    // Issued, so a $0 invoice is settled (Paid); there's nothing to email, credit or charge.
    await executeResourceAction(deps.db, "invoices", invoiceSourceId, "mark_sent", {});
    audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
    opts.recordEvent?.("recurring.settled_at_zero", "recurring", {
      profileSourceId: profile.sourceId,
      invoiceSourceId,
    });
    return { ...result, settledAtZero: true };
  }
  const delivered = await deliverIssuedInvoice(deps, invoiceSourceId, {
    send: opts.send,
    autoBill: opts.autoBill,
    clientSourceId: profile.clientSourceId,
    includePdf: profile.includePdf !== false,
    recurringProfileSourceId: profile.sourceId,
    email: templateEmail(profile.rawJson, issueDate, locale),
    recordEvent: opts.recordEvent,
  });
  audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
  return { ...result, ...delivered };
}

/** The invoice for one issue date: the template's lines, then its unbilled time and expenses. */
function createIssuedInvoice(
  deps: Deps,
  profile: Profile,
  issueDate: string,
  locale: string,
  fill: (v: string | null) => string | null,
  unbilled: Array<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  return withStoredAmounts(() =>
    createTypedResource(deps.db, "invoices", {
      clientSourceId: profile.clientSourceId,
      currencyCode: profile.currencyCode,
      createDate: issueDate,
      dueDate: addDays(issueDate, dueOffsetDays(deps.db, profile)),
      status: "draft",
      lines: [...templateLines(profile, issueDate, locale), ...unbilled],
      ...discountCopied(profile),
      notes: fill(profile.notes),
      terms: fill(profile.terms),
      // FreshBooks fills placeholders wherever they're typed, the PO number included.
      poNumber: fill(profile.poNumber),
      description: fill(profile.description),
      presentation: profile.presentationJson ?? undefined,
      recurringProfileSourceId: profile.sourceId,
      // A template with online payments turned off makes invoices without them (and without AutoPay).
      ...(isRecord(profile.rawJson) && profile.rawJson.onlinePaymentsEnabled === false
        ? { onlinePaymentsEnabled: false }
        : {}),
    }),
  ) as Record<string, unknown> | undefined;
}

/** Who the audit trail names for what the schedule does. */
export const RECURRING_ACTOR = "System (recurring)";

type Delivered = Pick<IssueResult, "sent" | "sendError" | "autoBill" | "creditApplied">;

/**
 * Delivers an invoice issued on schedule: applies the client's credits (when that's on), charges
 * the saved card (autoBill), then emails it and marks it sent (send), or leaves it a draft. A failed
 * email leaves the draft for the owner. Also used by retainer periods (src/server/recurring/retainers.ts),
 * whose events carry retainerSourceId instead of profileSourceId.
 */
export async function deliverIssuedInvoice(
  deps: Deps,
  invoiceSourceId: string,
  opts: {
    send: boolean;
    autoBill?: boolean;
    clientSourceId: string | null;
    includePdf: boolean;
    recurringProfileSourceId?: string;
    retainerSourceId?: string;
    /** The template's own recipients and message (templateEmail). */
    email?: { toEmail?: string; ccEmail?: string; subject?: string; body?: string };
    recordEvent?: RecordEvent;
  },
): Promise<Delivered> {
  const result: Delivered = { sent: false };
  const source = opts.retainerSourceId
    ? { retainerSourceId: opts.retainerSourceId }
    : { profileSourceId: opts.recurringProfileSourceId };

  if (opts.clientSourceId && autoApplyCreditsEnabled(deps.db)) {
    const applied = await applyClientCredits(deps.db, invoiceSourceId);
    if (applied > 0) {
      // To the fils for KWD (#460).
      result.creditApplied = fromThousandths(toThousandths(applied));
      opts.recordEvent?.("recurring.credit_applied", "recurring", {
        ...source,
        invoiceSourceId,
        amount: result.creditApplied,
      });
    }
  }

  if (opts.autoBill) {
    // Held like every other charge on the invoice (src/server/payments/charge-lock.ts).
    result.autoBill = await oneAtATime(deps.db, invoiceSourceId, () =>
      autoBillInvoice(deps.db, deps.stripe ?? null, invoiceSourceId, {
        recurringProfileSourceId: opts.recurringProfileSourceId,
        recordEvent: opts.recordEvent,
        // Not emailed: a failed charge mustn't send the client a pay link for a draft.
        invoiceDraft: !opts.send,
      }),
    );
  }
  if (!opts.send) {
    // A charged invoice has been issued: it isn't a draft waiting for review.
    if (result.autoBill?.status === "charging")
      await executeResourceAction(deps.db, "invoices", invoiceSourceId, "mark_sent", {});
    return result;
  }

  try {
    await sendEmail(deps.db, {
      entityType: "invoice",
      entitySourceId: invoiceSourceId,
      clientSourceId: opts.clientSourceId,
      attachPdf: opts.includePdf,
      ...opts.email,
    });
    await executeResourceAction(deps.db, "invoices", invoiceSourceId, "mark_sent", {});
    result.sent = true;
    opts.recordEvent?.("recurring.invoice_sent", "recurring", { ...source, invoiceSourceId });
  } catch (err) {
    // The invoice stays a draft for the owner to send; the run is never retried by email.
    result.sendError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    opts.recordEvent?.("recurring.send_failed", "recurring", {
      ...source,
      invoiceSourceId,
      message: result.sendError,
    });
  }
  return result;
}

/**
 * Issues every due invoice of one template, then moves its next issue date on. Only the latest
 * missed date is emailed (when the template sends automatically); earlier ones stay drafts.
 */
export async function runProfile(
  deps: Deps,
  profile: Profile,
  opts: { today?: string; recordEvent?: RecordEvent; lockedSkips?: LockedSkip[] } = {},
): Promise<IssueResult[]> {
  const info = loadReportBusinessInfo(deps.db);
  const today = opts.today ?? businessToday(info);
  const settings = readSettings(deps.db) as Record<string, unknown>;
  const business = isRecord(settings.business) ? settings.business : {};
  const locale = typeof business.locale === "string" && business.locale ? business.locale : "en-US";
  const raw = isRecord(profile.rawJson) ? { ...profile.rawJson } : {};
  const schedule: Schedule = { ...profile, anchorDay: Number(raw.anchor_day) || null };
  const anchorDay = scheduleAnchorDay(schedule);

  // Every missed date up to today (bounded), then what's left of the template's run.
  const { dates, next } = datesDue(schedule, today);
  let issued = profile.occurrences ?? 0;
  const total = profile.totalOccurrences ?? 0;
  if (!dates.length) return [];

  const results: IssueResult[] = [];
  // An issue date whose invoice couldn't be made (it threw): the schedule stops there, so that date
  // is tried again (once a day, or as soon as the template is saved) instead of being skipped (#313).
  let failed: { issueDate: string; error: unknown } | null = null;
  for (let i = 0; i < dates.length; i++) {
    const latest = i === dates.length - 1;
    // A missed date in locked books (Settings → Accounting) isn't back-dated into the closed period.
    if (isDateLocked(deps.db, dates[i])) {
      addLockedSkip(
        opts.lockedSkips,
        {
          kind: "recurring_invoice",
          sourceId: profile.sourceId,
          label: profileLabel(deps, profile),
        },
        dates[i],
      );
      continue;
    }
    try {
      results.push(
        await issueOne(deps, profile, dates[i], {
          send: Boolean(profile.sendEmail) && latest,
          autoBill: Boolean(profile.autoBill) && latest,
          locale,
          recordEvent: opts.recordEvent,
        }),
      );
    } catch (error) {
      failed = { issueDate: dates[i], error };
      break;
    }
  }

  issued += results.filter((r) => r.invoiceSourceId).length;
  const finished = !failed && total > 0 && issued >= total;
  const nextDate = failed ? failed.issueDate : finished ? null : next;
  const { issue_error: _previous, ...rest } = raw;
  deps.db
    .update(recurringProfiles)
    .set({
      nextDate,
      occurrences: issued,
      status: finished ? "completed" : profile.status,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      rawJson: {
        ...rest,
        anchor_day: anchorDay,
        next_date: nextDate,
        occurrences_to_date: issued,
        ...(failed
          ? {
              issue_error: {
                issueDate: failed.issueDate,
                failedOn: today,
                message: errorText(failed.error),
              },
            }
          : {}),
      },
    })
    .where(and(eq(recurringProfiles.sourceId, profile.sourceId)))
    .run();
  // A template that issued its last invoice stops counting toward MRR (#635).
  if (finished) recordRecurringHistory(deps.db, [profile.sourceId], today);
  if (failed) throw failed.error;
  return results;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * The issue date that failed today (rawJson.issue_error), so the scheduler waits until tomorrow to
 * try it again rather than retrying every few seconds. Saving the template clears it.
 */
function failedToday(p: Profile, today: string): boolean {
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  const e = isRecord(raw.issue_error) ? raw.issue_error : null;
  return Boolean(e && e.failedOn === today && e.issueDate === p.nextDate);
}

/** The client a template bills, for messages to the owner. */
function profileLabel(deps: Deps, profile: Profile): string {
  const client = profile.clientSourceId
    ? deps.db
        .select({ organization: clients.organization })
        .from(clients)
        .where(eq(clients.sourceId, profile.clientSourceId))
        .get()
    : undefined;
  return (
    client?.organization || profile.description || `Template ${profile.profileNumber ?? ""}`.trim()
  );
}

/**
 * One alarm step: runs every due template. Returns when to run next. Dates skipped because the
 * books are locked are added to `lockedSkips` for the owner's notification.
 */
export async function runRecurringStep(
  deps: Deps & { recordEvent: RecordEvent; lockedSkips?: LockedSkip[] },
): Promise<number | null> {
  // A batch of templates per alarm (each may issue, email and charge several invoices), so many
  // due on one day never run past the Durable Object's CPU limit: the rest go a second later.
  const due = dueProfiles(deps.db);
  for (const profile of due.slice(0, RECURRING_PROFILES_PER_RUN)) {
    try {
      const results = await runProfile(deps, profile, {
        recordEvent: deps.recordEvent,
        lockedSkips: deps.lockedSkips,
      });
      if (results.length) {
        deps.recordEvent("recurring.issued", "recurring", {
          profileSourceId: profile.sourceId,
          invoices: results.filter((r) => r.invoiceSourceId).length,
          invoiceSourceIds: results.map((r) => r.invoiceSourceId).filter(Boolean),
          sent: results.filter((r) => r.sent).length,
          charged: results.filter((r) => r.autoBill?.status === "charging").length,
        });
      }
    } catch (err) {
      deps.recordEvent("recurring.error", "recurring", {
        profileSourceId: profile.sourceId,
        label: profileLabel(deps, profile),
        message: errorText(err),
      });
    }
  }
  if (due.length > RECURRING_PROFILES_PER_RUN) return Date.now() + 1_000;
  return recurringPendingAt(deps.db);
}

/** Recurring templates one alarm runs. */
export const RECURRING_PROFILES_PER_RUN = 25;

/** A template the scheduler bills: Active and not deleted (archived ones still bill, as in FreshBooks). */
function running(p: { status?: unknown; visibilityState?: unknown }): boolean {
  return (
    String(p.status ?? "active").toLowerCase() === "active" && Number(p.visibilityState ?? 0) !== 1
  );
}

/**
 * Resuming a paused template, or restoring a deleted one, picks up at its first scheduled date on or
 * after today (same cadence and day of the month): the dates it missed while stopped aren't billed
 * (#325), as a resumed recurring expense isn't back-filled (#321). An issue date that failed
 * (rawJson.issue_error) is kept, so it's issued on resume. `before` is the template before the
 * change; returns the new next issue date, or null when nothing moved.
 */
export function resumeTemplateSchedule(
  db: DatabaseClient,
  profileSourceId: string,
  before: { status?: unknown; visibilityState?: unknown; rawJson?: unknown } | null | undefined,
): string | null {
  if (!before || running(before)) return null;
  const p = db
    .select()
    .from(recurringProfiles)
    .where(eq(recurringProfiles.sourceId, profileSourceId))
    .get();
  if (!p || !running(p) || !p.nextDate || !parseFrequency(p.frequency)) return null;
  const today = businessToday(loadReportBusinessInfo(db));
  if (p.nextDate >= today) return null;
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  // Read from before the change: saving the template clears the error so the date is retried.
  const failed = isRecord(before.rawJson) ? before.rawJson.issue_error : null;
  if (isRecord(failed) && failed.issueDate === p.nextDate) return null;
  const anchorDay = scheduleAnchorDay({ ...p, anchorDay: Number(raw.anchor_day) || null });
  let next: string | null = p.nextDate;
  // Bounded: a daily schedule stopped for decades is still a few thousand steps.
  for (let i = 0; next && next < today && i < 40_000; i++)
    next = nextIssueDate(next, p.frequency, anchorDay);
  // A date already issued (today's invoice went out before the template was paused or deleted) isn't
  // issued again: the scheduler would skip it, so the template's next date is the one after it.
  const issued = (date: string) =>
    Boolean(
      db.get<{ n: number }>(
        sql`SELECT 1 AS n FROM recurring_runs WHERE profile_source_id = ${profileSourceId} AND issue_date = ${date}`,
      ),
    );
  for (let i = 0; next && issued(next) && i < 1_000; i++) {
    const after = nextIssueDate(next, p.frequency, anchorDay);
    if (!after || after === next) break;
    next = after;
  }
  if (!next || next === p.nextDate) return null;
  db.update(recurringProfiles)
    .set({
      nextDate: next,
      // The day of the month is kept for monthly schedules, not taken from the new date.
      rawJson: { ...raw, next_date: next, anchor_day: anchorDay ?? raw.anchor_day },
    })
    .where(eq(recurringProfiles.sourceId, profileSourceId))
    .run();
  return next;
}

/**
 * A deleted client restored: their templates pick up from today, as a restored template does (#325),
 * without billing the dates missed while the client was deleted (#342).
 */
export function resumeClientTemplates(db: DatabaseClient, clientSourceId: string): void {
  const rows = db
    .select()
    .from(recurringProfiles)
    .where(eq(recurringProfiles.clientSourceId, clientSourceId))
    .all();
  for (const p of rows) {
    if (!running(p)) continue;
    resumeTemplateSchedule(db, p.sourceId, { ...p, visibilityState: 1 });
  }
}

/** The invoice a template already issued for a date, and whether it went out (not a draft). */
function alreadyIssuedToday(
  sqlite: SqliteDatabase,
  profileSourceId: string,
  issueDate: string,
): { invoiceSourceId: string; sent: boolean } | undefined {
  const row = sqlite
    .prepare(
      `SELECT r.invoice_source_id AS id, COALESCE(i.v3_status, i.status) AS status FROM recurring_runs r
       JOIN invoices i ON i.source_id = r.invoice_source_id
       WHERE r.profile_source_id = ? AND r.issue_date = ?`,
    )
    .get(profileSourceId, issueDate) as { id?: string | null; status?: string | null } | undefined;
  if (!row?.id) return undefined;
  return {
    invoiceSourceId: String(row.id),
    sent: (row.status ?? "draft").toLowerCase() !== "draft",
  };
}

/** "Generate now": issues the next invoice of a template immediately (dated today) and advances it. */
export async function generateNow(
  deps: Deps,
  profileSourceId: string,
  recordEvent?: RecordEvent,
): Promise<IssueResult> {
  const profile = deps.db
    .select()
    .from(recurringProfiles)
    .where(eq(recurringProfiles.sourceId, profileSourceId))
    .get();
  if (!profile) throw Object.assign(new Error("Recurring template not found"), { status: 404 });
  const clientBlock = profile.clientSourceId
    ? clientBillingBlock(deps.db, profile.clientSourceId)
    : null;
  if (clientBlock) {
    throw Object.assign(new Error(`This template's client ${clientBlock}.`), { status: 400 });
  }
  const today = businessToday(loadReportBusinessInfo(deps.db));
  const settings = readSettings(deps.db) as Record<string, unknown>;
  const business = isRecord(settings.business) ? settings.business : {};
  const locale = typeof business.locale === "string" && business.locale ? business.locale : "en-US";
  // Delivered as the template says, like a scheduled run: emailed (or left a draft) and, with AutoPay
  // on, charged to the client's saved card. FreshBooks treats an invoice made from a template the same
  // way whether it was due or made by hand.
  const result = await issueOne(deps, profile, today, {
    send: Boolean(profile.sendEmail),
    autoBill: Boolean(profile.autoBill),
    locale,
    recordEvent,
  });
  if (result.skipped)
    throw Object.assign(new Error("An invoice was already issued from this template today"), {
      status: 409,
      // Which invoice: the scheduler can issue today's invoice of a new template between its save and
      // the editor's "issue it now" (#574), and the editor then opens that invoice instead.
      details: alreadyIssuedToday(deps.sqlite, profileSourceId, today),
    });
  // Counts as one of the template's invoices. When the next issue date is today, this is that run,
  // so the schedule moves on to the next date. When it is already past (a template dated in the past,
  // or paused through its dates), this invoice stands in for those missed dates too: the schedule
  // moves on to its first date after today, so the scheduler doesn't also bill them and the client
  // never gets two invoices for one period.
  const raw = isRecord(profile.rawJson) ? { ...profile.rawJson } : {};
  const issued = (profile.occurrences ?? 0) + 1;
  const total = profile.totalOccurrences ?? 0;
  const finished = total > 0 && issued >= total;
  const anchorDay = Number(raw.anchor_day) || parseISO(profile.nextDate ?? "")?.d;
  let next = profile.nextDate;
  for (let i = 0; next && next <= today && i < 100_000; i++) {
    const after = nextIssueDate(next, profile.frequency, anchorDay);
    if (!after || after === next) break;
    next = after;
  }
  deps.db
    .update(recurringProfiles)
    .set({
      occurrences: issued,
      nextDate: finished ? null : next,
      status: finished ? "completed" : profile.status,
    })
    .where(eq(recurringProfiles.sourceId, profileSourceId))
    .run();
  if (finished) recordRecurringHistory(deps.db, [profileSourceId], today);
  return result;
}

export function getInvoiceFor(db: DatabaseClient, invoiceSourceId: string) {
  return getResource(db, "invoices", invoiceSourceId);
}
