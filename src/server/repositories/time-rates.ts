/**
 * Server side of the time-rate rule (src/shared/time-rates.ts): loads the project, service, task,
 * team member and business default rates once and values time entries with `rateForEntry`.
 * Used by generate_invoice, the dashboard's unbilled time and the Time Entry Details report.
 */
import { lineTimeEntryIds } from "../../shared/line-time-entries";
import { isRealIsoDate } from "../../shared/iso-date";
import { sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  clients,
  invoiceLines,
  invoices,
  projects,
  serviceRates,
  tasks,
  timeEntries,
} from "../../db/schema";
import {
  entryHours,
  isFlatRateProject,
  rateForEntry,
  roundingMinutes,
  roundTimeSeconds,
  timeEntryValue,
} from "../../shared/time-rates";
import { readSettings } from "../settings-store";
import { timeInvoiceLines } from "../../shared/time-invoice-lines";
import type { TimeInvoiceEntry } from "../../shared/time-invoice-lines";
import type { TimeInvoiceFormat } from "../../shared/time-entry-times";
import type { EntryRate } from "../../shared/time-rates";
import { loadReportBusinessInfo } from "./business-info";
import { lineAmountIn, toThousandths } from "../../shared/money";
import { entryCurrencyResolver, memberRateBook } from "./project-member-rates";

export type RateEntry = {
  projectSourceId?: string | null;
  serviceSourceId?: string | null;
  taskSourceId?: string | null;
  identitySourceId?: string | null;
  /** The entry's client: with its project's, the currency it bills in (#756). */
  clientSourceId?: string | null;
};

type ProjectRow = typeof projects.$inferSelect;

export type TimeRateResolver = {
  rateFor: (te: RateEntry, explicitRate?: number | null) => EntryRate;
  project: (id: string | null | undefined) => ProjectRow | undefined;
  /** The seconds an entry bills: its logged time, rounded up per Settings → Time Tracking. */
  billedSeconds: (seconds: number) => number;
  /** The currency an entry bills in (its client's, else its project's client's, else base). */
  currencyOf: (te: RateEntry) => string;
  /** The business's base currency: the default hourly rate's and task rates' currency. */
  baseCurrency: string;
};

/** Settings → Time Tracking → Round time, in minutes (0 = exact time). */
export function timeRoundingMinutes(db: DatabaseClient): number {
  const section = readSettings(db)["time-tracking"] as Record<string, unknown> | undefined;
  return roundingMinutes(section?.roundTo);
}

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(x) ? x : 0;
}

/**
 * What to do about time with no hourly rate (#788): for time billed in the base currency, set a
 * rate somewhere; for time billed in another currency, say that rates aren't converted, so the
 * default hourly rate and rates in other currencies aren't used, and where to set one in it.
 */
export function noRateAdvice(currencies: Iterable<string>, baseCurrency: string): string {
  const base = baseCurrency.toUpperCase();
  const foreign = [...new Set([...currencies].map((c) => c.toUpperCase()))]
    .filter((c) => c !== base)
    .sort();
  if (foreign.length === 0)
    return "Set a rate on the project, service or team member, or a default hourly rate in Settings.";
  const list = foreign.join(", ");
  return `Time billed in ${list} needs a rate in ${list}: rates aren't converted, so the default hourly rate and ${base} service, task and team member rates aren't used for it. Set a ${list} rate on the project, a ${list} service rate, or the member's rate in the project's Team Rates.`;
}

/** Loads every rate once; `rateFor` then values entries without more queries. */
export function timeRateResolver(db: DatabaseClient): TimeRateResolver {
  const info = loadReportBusinessInfo(db);
  const base = info.baseCurrency.toUpperCase();
  const businessRate = info.defaultHourlyRate ?? 0;
  // Every rate keeps its currency (#756, #788): it values only time billed in that currency, and is
  // never billed as a plain number in another (a USD rate is never billed as yen).
  // Service rates: per service, by currency (a rate with no currency is in the base currency).
  const serviceRate = new Map<string, Map<string, number>>();
  for (const r of db.select().from(serviceRates).all()) {
    const byCurrency = serviceRate.get(r.serviceSourceId) ?? new Map<string, number>();
    serviceRate.set(r.serviceSourceId, byCurrency);
    const code = (r.currencyCode || base).toUpperCase();
    if (!byCurrency.has(code)) byCurrency.set(code, n(r.amount));
  }
  const projectById = new Map(
    db
      .select()
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  // Task rates: in the currency FreshBooks sent with them (raw rate.code), else the base currency.
  const taskRate = new Map(
    db
      .select()
      .from(tasks)
      .all()
      .map((t) => {
        const raw = (t.rawJson ?? {}) as Record<string, unknown>;
        const rate =
          raw.rate && typeof raw.rate === "object" ? (raw.rate as Record<string, unknown>) : {};
        const code = typeof rate.code === "string" && rate.code ? rate.code.toUpperCase() : base;
        return [t.sourceId, { rate: n(t.rateAmount), code }] as const;
      }),
  );
  // The member's rate on the entry's project (#559), else their profile rate.
  const memberRates = memberRateBook(db);
  const currencyOf = entryCurrencyResolver(db);
  const project = (id: string | null | undefined) => (id ? projectById.get(id) : undefined);
  const roundTo = timeRoundingMinutes(db);
  return {
    project,
    billedSeconds: (seconds) => roundTimeSeconds(seconds, roundTo),
    currencyOf,
    baseCurrency: base,
    rateFor: (te, explicitRate) => {
      const p = project(te.projectSourceId);
      const currency = currencyOf(te).toUpperCase();
      const task = te.taskSourceId ? taskRate.get(te.taskSourceId) : undefined;
      return rateForEntry({
        project: p
          ? { billingMethod: p.billingMethod, projectType: p.projectType, rate: p.rateAmount }
          : null,
        // Only rates in the currency the time bills in (#756, #788). The project's own rate is
        // asked for in its client's currency when the client changes (#719).
        serviceRate: te.serviceSourceId
          ? (serviceRate.get(te.serviceSourceId)?.get(currency) ?? null)
          : null,
        taskRate: task && task.code === currency ? task.rate : null,
        teamMemberRate: te.identitySourceId
          ? memberRates.billableRate(te.projectSourceId, te.identitySourceId, currency)
          : null,
        businessRate: currency === base ? businessRate : 0,
        explicitRate,
      });
    },
  };
}

/**
 * What each billed time entry was actually invoiced for: the amount of the invoice line that lists
 * it (split by seconds when one line lists several entries). Deleted invoices are ignored.
 */
export function invoicedValueByEntry(db: DatabaseClient): Map<string, number> {
  const seconds = new Map(
    db
      .select({ id: timeEntries.sourceId, d: timeEntries.duration })
      .from(timeEntries)
      .all()
      .map((r) => [r.id, n(r.d)]),
  );
  const out = new Map<string, number>();
  const rows = db
    .select({ amount: invoiceLines.amount, entries: invoiceLines.modernTimeEntriesJson })
    .from(invoiceLines)
    .innerJoin(invoices, sql`${invoices.sourceId} = ${invoiceLines.invoiceSourceId}`)
    .where(
      sql`coalesce(${invoices.visibilityState}, 0) <> 1 and ${invoiceLines.modernTimeEntriesJson} is not null`,
    )
    .all();
  for (const r of rows) {
    const ids = lineTimeEntryIds(r.entries);
    if (ids.length === 0) continue;
    const amountCents = Math.round(n(r.amount) * 100);
    const total = ids.reduce((s, id) => s + (seconds.get(id) ?? 0), 0);
    let left = amountCents;
    ids.forEach((id, i) => {
      const share =
        i === ids.length - 1
          ? left
          : total > 0
            ? Math.round((amountCents * (seconds.get(id) ?? 0)) / total)
            : Math.round(amountCents / ids.length);
      left -= share;
      out.set(id, (out.get(id) ?? 0) + share / 100);
    });
  }
  return out;
}

/**
 * Unbilled, billable, stopped time entries, in SQL: years of billed time are most of the table, and
 * reading every row (with its raw JSON) for the dashboard took seconds. Callers still check each row.
 */
const UNBILLED_TIME_SQL = sql`coalesce(${timeEntries.billed}, 0) = 0 and (${timeEntries.billable} is null or ${timeEntries.billable} <> 0) and coalesce(${timeEntries.activeTimer}, 0) = 0`;

export type UnbilledValue = {
  seconds: number;
  amount: number;
  unratedSeconds: number;
  entries: number;
};

type TimeEntryRow = typeof timeEntries.$inferSelect;

export type TimeInvoiceRange = { from: string | null; to: string | null };

/** `dateFrom` / `dateTo` (YYYY-MM-DD, both optional, inclusive), or an error message. */
export function timeInvoiceRange(body: Record<string, unknown>): TimeInvoiceRange | string {
  const read = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const from = read(body.dateFrom);
  const to = read(body.dateTo);
  const ok = (d: string | null) => d === null || isRealIsoDate(d);
  if (!ok(from) || !ok(to)) return "Dates must be in YYYY-MM-DD format";
  if (from && to && from > to) return "The start date must be on or before the end date";
  return { from, to };
}

/** Whether a day (YYYY-MM-DD: a time entry's or an expense's) is in the range. */
export function inTimeInvoiceRange(
  day: string | null | undefined,
  range: TimeInvoiceRange,
): boolean {
  if (!range.from && !range.to) return true;
  const d = String(day ?? "").slice(0, 10);
  return Boolean(d) && (!range.from || d >= range.from) && (!range.to || d <= range.to);
}

/**
 * Unbilled, billable, logged time valued exactly as generate_invoice would bill it: hourly time laid
 * out as the invoice format lays it (detailed: rounded per entry; grouped and simple: per line,
 * src/shared/time-invoice-lines.ts), and each flat-rate project with unbilled time that was never
 * billed at its fixed price, once. Totals and per-project figures (key "" = time with no project).
 */
export function valueUnbilledTime(
  db: DatabaseClient,
  include: (te: TimeEntryRow) => boolean = () => true,
  /**
   * The key time is grouped by in `byProject` (default: its project, "" for none). A flat-rate
   * project's price goes to the key of its time. Time Tracking → Generate Invoice groups by client
   * and project.
   */
  keyOf: (te: TimeEntryRow, rates: TimeRateResolver) => string = (te) => te.projectSourceId ?? "",
  format: TimeInvoiceFormat = "detailed",
): { total: UnbilledValue; byProject: Map<string, UnbilledValue> } {
  const rates = timeRateResolver(db);
  const empty = (): UnbilledValue => ({ seconds: 0, amount: 0, unratedSeconds: 0, entries: 0 });
  const total = empty();
  const byProject = new Map<string, UnbilledValue>();
  // In thousandths: exact for cents, KWD's fils and whole yen (#616).
  const mills = new Map<string, number>();
  let totalMills = 0;
  // The currency time is invoiced in: its client's (or its project's client's), else the base
  // currency, so it is valued as its invoice lines round (whole yen, fils for KWD, #616).
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const clientCurrency = new Map(
    db
      .select({ sourceId: clients.sourceId, currencyCode: clients.currencyCode })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, c.currencyCode || baseCurrency]),
  );
  const currencyOf = (clientSourceId: string | null | undefined) =>
    (clientSourceId && clientCurrency.get(clientSourceId)) || baseCurrency;
  const entryCurrency = (te: TimeEntryRow) =>
    currencyOf(te.clientSourceId ?? rates.project(te.projectSourceId)?.clientSourceId);
  // Flat-rate project → the key its price is counted under.
  const flat = new Map<string, string>();
  // Hourly time per key and currency, valued once laid out as invoice lines.
  const hourly = new Map<string, { key: string; currency: string; entries: TimeInvoiceEntry[] }>();
  for (const te of db.select().from(timeEntries).where(UNBILLED_TIME_SQL).all()) {
    if (te.billed || te.billable === false || te.activeTimer) continue;
    const logged = Number(te.duration ?? 0);
    if (!Number.isFinite(logged) || logged <= 0 || !include(te)) continue;
    const dur = rates.billedSeconds(logged);
    const key = keyOf(te, rates);
    const v = byProject.get(key) ?? empty();
    byProject.set(key, v);
    v.entries += 1;
    v.seconds += dur;
    total.entries += 1;
    total.seconds += dur;
    const { rate, source } = rates.rateFor(te);
    if (source === "flat") {
      if (te.projectSourceId && !flat.has(te.projectSourceId)) flat.set(te.projectSourceId, key);
    } else if (rate > 0) {
      const currency = entryCurrency(te);
      const group = hourly.get(`${key}\u0000${currency}`) ?? { key, currency, entries: [] };
      hourly.set(`${key}\u0000${currency}`, group);
      group.entries.push({
        sourceId: te.sourceId,
        projectSourceId: te.projectSourceId ?? null,
        projectTitle: "",
        groupKey: te.serviceSourceId ?? `task:${te.taskSourceId ?? ""}`,
        serviceName: "",
        rate,
        rateSource: source,
        hours: entryHours(dur),
        date: "",
        note: "",
      });
    } else {
      v.unratedSeconds += dur;
      total.unratedSeconds += dur;
    }
  }
  for (const { key, currency, entries } of hourly.values()) {
    const m = timeInvoiceLines(format, entries, currency).reduce(
      (sum, l) => sum + toThousandths(l.amount),
      0,
    );
    mills.set(key, (mills.get(key) ?? 0) + m);
    totalMills += m;
  }
  for (const [pid, key] of flat) {
    const p = rates.project(pid);
    const code = currencyOf(p?.clientSourceId);
    const balance = p ? flatProjectBalance(p, code) : 0;
    if (!(balance > 0)) continue;
    // As Generate Invoice bills it: in the currency's decimals (a KWD 1,000.125 price stays).
    const m = toThousandths(lineAmountIn(1, balance, code));
    mills.set(key, (mills.get(key) ?? 0) + m);
    totalMills += m;
  }
  for (const [key, v] of byProject) v.amount = (mills.get(key) ?? 0) / 1000;
  total.amount = totalMills / 1000;
  return { total, byProject };
}

type FlatProject = {
  fixedPriceAmount?: string | null;
  flatRate?: string | null;
  billedAmount?: string | null;
  rawJson?: unknown;
};

/**
 * What a project's invoices billed, per invoice currency (thousandths), as recomputeProjectTotals
 * records it (`billed_by_currency` in its raw JSON). Null when it isn't recorded (an imported
 * project, or one not recomputed since): all of `billedAmount` is then taken as the project's
 * currency, as before.
 */
export function projectBilledByCurrency(p: FlatProject): Map<string, number> | null {
  const raw =
    p.rawJson && typeof p.rawJson === "object" ? (p.rawJson as Record<string, unknown>) : {};
  const by = raw.billed_by_currency;
  if (!by || typeof by !== "object" || Array.isArray(by)) return null;
  const out = new Map<string, number>();
  for (const [code, amount] of Object.entries(by as Record<string, unknown>)) {
    const m = toThousandths(n(amount));
    if (m !== 0) out.set(code.toUpperCase(), m);
  }
  return out;
}

/**
 * Before #660's third round: flat-rate lines that billed the full price, per currency. Only read to
 * work out a project's billed-in-full mark the first time it's recomputed (billedInFullMark).
 */
function legacyFlatFullByCurrency(raw: Record<string, unknown>): Map<string, number> | null {
  const by = raw.billed_flat_full_by_currency;
  const out = new Map<string, number>();
  if (!by || typeof by !== "object" || Array.isArray(by)) return null;
  for (const [code, amount] of Object.entries(by as Record<string, unknown>)) {
    const m = toThousandths(n(amount));
    if (m > 0) out.set(code.toUpperCase(), m);
  }
  return out;
}

export type FlatProjectBilling = {
  /** The flat price. */
  price: number;
  /** What its invoices in `currency` billed: what the rest of the price is worked out from. */
  billed: number;
  /** What it billed in other currencies, which isn't taken off the price (#660). */
  billedElsewhere: Array<{ currency: string; amount: number }>;
  /**
   * Set when it's billed in full (recorded on the project, `billed_in_full`, #660), or its billing in
   * `currency` reached the price. The currency it was billed in, and the price it was billed at.
   */
  billedInFull: { currency: string; amount: number } | null;
  /** What it still bills in `currency`: the price less `billed`, never below 0; 0 once billed in full. */
  balance: number;
};

/**
 * A flat-rate project's price and what is left of it to bill, in `currency` (its client's): the
 * price less what its invoices in that currency already billed (0 once that reaches the price). A
 * project switched to Flat Rate after some hourly billing, or whose price was raised after it was
 * invoiced, bills the difference, so the project bills its price in all (#343). A project billed
 * in full (recorded on it when it happened, billedInFullMark) stays billed in full after its
 * client's currency changes or it moves to a client in another currency, until its price changes
 * (Bill it again still bills it). Other billing in another currency isn't subtracted: 200.00 USD
 * can't be taken off a EUR price, so the full price is offered and the earlier billing is noted
 * (#660).
 */
export function flatProjectBilling(p: FlatProject, currency: string): FlatProjectBilling {
  const price = toThousandths(p.fixedPriceAmount ?? p.flatRate ?? 0);
  const code = currency.toUpperCase();
  const by = projectBilledByCurrency(p);
  const billed = by ? (by.get(code) ?? 0) : toThousandths(p.billedAmount ?? 0);
  const billedElsewhere = by
    ? Array.from(by)
        .filter(([c, m]) => c !== code && m > 0)
        .map(([c, m]) => ({ currency: c, amount: m / 1000 }))
        .sort((a, b) => a.currency.localeCompare(b.currency))
    : [];
  // Billed in full: as recorded on the project (recomputeProjectTotals, #660), whatever the
  // client's currency is now. Not recorded yet (a project not recomputed since): the earlier rule.
  const raw =
    p.rawJson && typeof p.rawJson === "object" ? (p.rawJson as Record<string, unknown>) : {};
  const mark = raw.billed_in_full;
  let full: { currency: string; amount: number } | null = null;
  const m =
    mark && typeof mark === "object" && !Array.isArray(mark)
      ? (mark as Record<string, unknown>)
      : null;
  const markCurrency = m ? String(m.currency).toUpperCase() : "";
  // It counts while the invoices in its currency still add up to its price: deleted, it doesn't;
  // restored, it does again (#660).
  if (m && (!by || (by.get(markCurrency) ?? 0) >= toThousandths(n(m.price)))) {
    full = { currency: markCurrency, amount: n(m.price) };
  } else if (price > 0 && billed >= price) {
    full = { currency: code, amount: billed / 1000 };
  } else if (price > 0 && mark === undefined) {
    const flatFull = legacyFlatFullByCurrency(raw);
    full =
      billedElsewhere.find((b) =>
        flatFull ? (flatFull.get(b.currency) ?? 0) > 0 : toThousandths(b.amount) >= price,
      ) ?? null;
  }
  return {
    price: price / 1000,
    billed: Math.max(0, billed) / 1000,
    billedElsewhere,
    billedInFull: full,
    balance: full ? 0 : Math.max(0, price - Math.max(0, billed)) / 1000,
  };
}

/** What a flat-rate project still bills in `currency` (its client's): see flatProjectBilling. */
export function flatProjectBalance(p: FlatProject, currency: string): number {
  return flatProjectBilling(p, currency).balance;
}

/** The currency a project bills in: its client's, else the business's base currency. */
export function projectCurrencyResolver(
  db: DatabaseClient,
): (p: { clientSourceId?: string | null }) => string {
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const clientCurrency = new Map(
    db
      .select({ sourceId: clients.sourceId, currencyCode: clients.currencyCode })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, (c.currencyCode || "").toUpperCase()]),
  );
  return (p) => (p.clientSourceId && clientCurrency.get(p.clientSourceId)) || base;
}

/**
 * Flat-rate projects ready to bill that have no unbilled time: a price not yet billed in full (in
 * the project's client's currency), not deleted.
 * The price is what the project bills, so it can be invoiced before (or without) any time logged
 * (FreshBooks: a flat-rate project bills its fixed price once). Not dated, so no date range drops it.
 */
export function flatProjectsWithoutTime(db: DatabaseClient): ProjectRow[] {
  const withTime = new Set<string>();
  for (const te of db.select().from(timeEntries).where(UNBILLED_TIME_SQL).all()) {
    if (te.billed || te.billable === false || te.activeTimer || !te.projectSourceId) continue;
    if (Number(te.duration ?? 0) > 0) withTime.add(te.projectSourceId);
  }
  const currencyOf = projectCurrencyResolver(db);
  return db
    .select()
    .from(projects)
    .all()
    .filter(
      (p) =>
        isFlatRateProject(p) &&
        p.active !== false &&
        !withTime.has(p.sourceId) &&
        flatProjectBalance(p, currencyOf(p)) > 0,
    );
}

export { timeEntryValue };

/** One service's time on a project, valued (FreshBooks: a project's Services tab, hours and amount). */
export type ServiceAmount = {
  /** Unbilled billable time valued with the same rate rule as generate_invoice. */
  unbilledAmount: number;
  /** Unbilled billable time with no rate (project, service, team member or default). */
  unratedSeconds: number;
  /** What the service's billed time was invoiced for. */
  billedAmount: number;
};

/**
 * Each service's amounts on one project, keyed by service id ("" = no service). A flat-rate
 * project's time has no hourly value, so it isn't valued here (the flat price bills the project).
 */
export function projectServiceAmounts(
  db: DatabaseClient,
  projectSourceId: string,
): Record<string, ServiceAmount> {
  const out: Record<string, ServiceAmount> = {};
  const entry = (key: string) =>
    (out[key] ??= { unbilledAmount: 0, unratedSeconds: 0, billedAmount: 0 });
  const isFlat = timeRateResolver(db).rateFor({ projectSourceId }).source === "flat";
  if (!isFlat) {
    const { byProject } = valueUnbilledTime(
      db,
      (te) => te.projectSourceId === projectSourceId,
      (te) => te.serviceSourceId ?? "",
    );
    for (const [key, v] of byProject) {
      const e = entry(key);
      e.unbilledAmount = v.amount;
      e.unratedSeconds = v.unratedSeconds;
    }
  }
  const invoiced = invoicedValueByEntry(db);
  const billedCents = new Map<string, number>();
  for (const te of db
    .select({
      sourceId: timeEntries.sourceId,
      serviceSourceId: timeEntries.serviceSourceId,
      billed: timeEntries.billed,
    })
    .from(timeEntries)
    .where(sql`${timeEntries.projectSourceId} = ${projectSourceId}`)
    .all()) {
    if (!te.billed) continue;
    const value = invoiced.get(te.sourceId);
    if (value === undefined) continue;
    const key = te.serviceSourceId ?? "";
    billedCents.set(key, (billedCents.get(key) ?? 0) + Math.round(value * 100));
  }
  for (const [key, cents] of billedCents) entry(key).billedAmount = cents / 100;
  return out;
}
