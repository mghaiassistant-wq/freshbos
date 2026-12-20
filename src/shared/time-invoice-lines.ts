/**
 * Lays hourly time out as invoice lines for generate_invoice, in the three formats FreshBooks'
 * Generate Invoice offers (https://support.freshbooks.com/hc/en-us/articles/227602308):
 * - detailed: "Each time entry will appear as its own line item";
 * - grouped: "Time entries will be grouped by service" (one line per project and service, or task);
 * - simple: "Time entries will be grouped into a single line by project".
 *
 * A grouped or simple line is one line even when its time was logged at different rates (a
 * service-rate project with Design at 120 and Development at 140). Its amount is the sum of what each
 * rate's hours are worth, its quantity the total hours, and its unit cost the blended rate (amount /
 * hours, with the fewest decimals up to 4) that gives exactly that amount. In the rare case no 4-decimal rate does (more
 * than about 100 hours at mixed rates), the line is quantity 1 at the amount, so the total is never
 * off by a cent. The description lists each rate's hours.
 *
 * Pure: no database. The caller resolves each entry's rate (src/shared/time-rates.ts) first.
 */

import { formatUnitCost, lineAmountMinor, moneyDecimals, UNIT_COST_DECIMALS } from "./money";
import type { TimeInvoiceFormat } from "./time-entry-times";
import { addHours } from "./time-rates";

export type TimeInvoiceEntry = {
  sourceId: string;
  projectSourceId: string | null;
  projectTitle: string;
  /** What grouped lines group by within a project: the service, or the task when there is none. */
  groupKey: string;
  /** The service (or, for grouped, task) name shown on the line. */
  serviceName: string;
  rate: number;
  rateSource: string;
  /** Billed hours, 6 decimals (src/shared/time-rates.ts entryHours). */
  hours: number;
  /** YYYY-MM-DD */
  date: string;
  note: string;
};

export type TimeInvoiceLine = {
  name: string;
  description: string;
  qty: number;
  unitCost: number;
  amount: number;
  modernTimeEntries: string[];
  projectSourceId: string | null;
  /** The rate's source, or "blended" for a line whose time has more than one rate. */
  rateSource: string;
  /** Total hours on the line (equal to qty unless a blended line fell back to quantity 1). */
  hours: number;
};

const FALLBACK_NAME = "Time Tracking Services";

function fmtHours(hours: number): string {
  return String(Math.round(hours * 100) / 100);
}

/** The rate as stored (up to 4 decimals), so "1.5 h × 75.555" multiplies out to the line amount. */
function fmtRate(rate: number): string {
  return Number.isInteger(rate) ? String(rate) : formatUnitCost(rate);
}

/**
 * The unit cost whose line amount (hours x unit cost, rounded to `decimals`: the cent, the fils for
 * KWD, the whole yen) is exactly `amountMinor` (in those units), with as few decimals as will do:
 * the currency's own first, then up to 4. So a yen line reads ¥70.7, not ¥70.6667, when 70.7 gives
 * the same amount (#763). Null when no 4-decimal rate does.
 */
export function blendedUnitCost(hours: number, amountMinor: number, decimals = 2): number | null {
  if (!(hours > 0)) return null;
  for (
    let places = Math.min(decimals, UNIT_COST_DECIMALS);
    places <= UNIT_COST_DECIMALS;
    places++
  ) {
    const step = 10 ** -places;
    const start = Math.round(amountMinor / 10 ** decimals / hours / step);
    for (let k = 0; k <= 20; k++) {
      for (const c of k === 0 ? [start] : [start - k, start + k]) {
        if (c < 0) continue;
        const u = Number((c * step).toFixed(places));
        if (lineAmountMinor(hours, u, decimals) === amountMinor) return u;
      }
    }
  }
  return null;
}

type Group = {
  name: string;
  projectSourceId: string | null;
  entries: TimeInvoiceEntry[];
};

export function timeInvoiceLines(
  format: TimeInvoiceFormat,
  entries: TimeInvoiceEntry[],
  /** The invoice currency: amounts round as its lines will (whole yen, fils for KWD, #616). */
  currency?: string | null,
  /** Writes a YYYY-MM-DD date in the line text: the business's date format (#692). */
  formatDay: (iso: string) => string = (iso) => iso,
): TimeInvoiceLine[] {
  const d = moneyDecimals(currency);
  const unit = 10 ** d;
  if (format === "detailed") {
    return entries.map((te) => ({
      name: [te.projectTitle, te.serviceName].filter(Boolean).join(" — ") || FALLBACK_NAME,
      description: te.note || `Logged time on ${te.date ? formatDay(te.date) : ""}`,
      qty: te.hours,
      unitCost: te.rate,
      amount: lineAmountMinor(te.hours, te.rate, d) / unit,
      modernTimeEntries: [te.sourceId],
      projectSourceId: te.projectSourceId,
      rateSource: te.rateSource,
      hours: te.hours,
    }));
  }

  const groups = new Map<string, Group>();
  for (const te of entries) {
    const key = [te.projectSourceId ?? "", format === "grouped" ? te.groupKey : ""].join("|");
    let g = groups.get(key);
    if (!g) {
      g = {
        name:
          (format === "grouped"
            ? [te.projectTitle, te.serviceName].filter(Boolean).join(" — ")
            : te.projectTitle) || FALLBACK_NAME,
        projectSourceId: te.projectSourceId,
        entries: [],
      };
      groups.set(key, g);
    }
    g.entries.push(te);
  }

  return Array.from(groups.values(), (g) => {
    // Hours per rate (6 decimals per entry, as the detailed lines), in first-seen order.
    const byRate = new Map<number, { hours: number; source: string }>();
    let hours = 0;
    for (const te of g.entries) {
      const r = byRate.get(te.rate) ?? { hours: 0, source: te.rateSource };
      r.hours = addHours(r.hours, te.hours);
      byRate.set(te.rate, r);
      hours = addHours(hours, te.hours);
    }
    const amountMinor = Array.from(byRate).reduce(
      (sum, [rate, r]) => sum + lineAmountMinor(r.hours, rate, d),
      0,
    );

    let qty = hours;
    let unitCost: number;
    let rateSource: string;
    if (byRate.size === 1) {
      const [[rate, r]] = Array.from(byRate);
      unitCost = rate;
      rateSource = r.source;
    } else {
      rateSource = "blended";
      const blended = blendedUnitCost(hours, amountMinor, d);
      if (blended === null) {
        qty = 1;
        unitCost = amountMinor / unit;
      } else unitCost = blended;
    }

    const n = g.entries.length;
    const dates = g.entries.map((te) => te.date).filter(Boolean);
    const from = dates.reduce((a, b) => (b < a ? b : a), dates[0] ?? "");
    const to = dates.reduce((a, b) => (b > a ? b : a), dates[0] ?? "");
    const rateBreakdown =
      byRate.size > 1
        ? Array.from(byRate, ([rate, r]) => `${fmtHours(r.hours)} h × ${fmtRate(rate)}`).join(", ")
        : "";
    const description =
      format === "grouped"
        ? [
            ...g.entries.map((te) =>
              [te.date ? formatDay(te.date) : "", `${fmtHours(te.hours)} h`, te.note]
                .filter(Boolean)
                .join(" · "),
            ),
            ...(rateBreakdown ? [`Rates: ${rateBreakdown}`] : []),
          ].join("\n")
        : `${n} time ${n === 1 ? "entry" : "entries"}${
            from
              ? from === to
                ? ` on ${formatDay(from)}`
                : ` from ${formatDay(from)} to ${formatDay(to)}`
              : ""
          }${rateBreakdown ? ` (${rateBreakdown})` : ""}`;

    return {
      name: g.name,
      description,
      qty,
      unitCost,
      amount: amountMinor / unit,
      modernTimeEntries: g.entries.map((te) => te.sourceId),
      projectSourceId: g.projectSourceId,
      rateSource,
      hours,
    };
  });
}
