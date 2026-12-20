// Pure helpers for the invoice list's bulk actions and CSV export, Assign to Project and Mark as Bad
// Debt (src/client/pages/invoices.tsx).
import { fromMinor, toMinor } from "../../../shared/business";
import { tabUrl } from "../../lib/tab-business";
import { defaultRemindersSettings, normalizeReminders } from "../../../shared/late-payments";
import type { LateReminder } from "../../../shared/late-payments";
import { computeDocumentTotals } from "./totals";
import type { TotalsLine } from "./totals";

type ListInvoice = { status?: string | null; rawJson?: Record<string, unknown> };

/**
 * The invoice's description as the list shows it: its own, else its first line's description or
 * name. A row from the list's Select all / export answer has no rawJson: it carries the server's
 * `description`, worked out by the same rule (src/server/ops/domain-list-pages.ts). Reading only
 * rawJson left the CSV export's description column empty (QA R6 bug 4).
 */
export function invoiceDescription(inv: {
  rawJson?: Record<string, unknown> | null;
  description?: unknown;
}): string {
  const raw = (inv.rawJson ?? {}) as Record<string, unknown>;
  if (typeof raw.description === "string" && raw.description.trim()) {
    return raw.description.trim();
  }
  const lines = (raw.lines as Array<Record<string, unknown>> | undefined) ?? [];
  for (const l of lines) {
    const desc = String(l.description ?? "").trim();
    const name = String(l.name ?? "").trim();
    if (desc) return desc;
    if (name) return name;
  }
  return typeof inv.description === "string" ? inv.description.trim() : "";
}

/** Whether an invoice is still a draft, as the detail page decides it (FreshBooks: Mark as Sent is for drafts). */
export function isDraftInvoice(inv: ListInvoice): boolean {
  const status = inv.status ?? inv.rawJson?.v3_status ?? "";
  return String(status).toLowerCase() === "draft";
}

/** Bulk Mark as Sent: the active drafts it changes, and how many others (sent, paid, archived) it leaves alone. */
export function draftsToMarkSent<T extends ListInvoice & { visibilityState?: number | null }>(
  rows: T[],
): { drafts: T[]; skipped: number } {
  const drafts = rows.filter((r) => isDraftInvoice(r) && Number(r.visibilityState ?? 0) === 0);
  return { drafts, skipped: rows.length - drafts.length };
}

/** The toast after bulk Mark as Sent. */
export function markSentMessage(done: number, skipped: number): string {
  const marked = `Marked ${done} draft invoice(s) as sent`;
  return skipped ? `${marked}; skipped ${skipped} that weren't active drafts` : marked;
}

/**
 * The invoices Export Invoices writes: active and archived (FreshBooks exports both, and archived
 * invoices still count as owed in the KPIs and Accounts Aging), each marked by its Archived column.
 * Deleted invoices are left out. Sorted by issue date, newest first.
 */
export function invoicesForExport<
  T extends { visibilityState?: number | null; createDate?: string | null },
>(active: T[], archived: T[]): Array<{ invoice: T; archived: boolean }> {
  const seen = new Set<T>();
  const out: Array<{ invoice: T; archived: boolean }> = [];
  for (const inv of [...active, ...archived]) {
    const vis = Number(inv.visibilityState ?? 0);
    // 0 active, 2 archived; 1 is deleted.
    if (seen.has(inv) || (vis !== 0 && vis !== 2)) continue;
    seen.add(inv);
    out.push({ invoice: inv, archived: vis === 2 });
  }
  return out.sort((a, b) =>
    String(b.invoice.createDate ?? "").localeCompare(String(a.invoice.createDate ?? "")),
  );
}

type ProjectLike = { sourceId: string; clientSourceId?: unknown; rawJson?: unknown };

function projectClient(p: ProjectLike): string {
  const raw = (p.rawJson ?? {}) as Record<string, unknown>;
  return String(p.clientSourceId ?? raw.client_id ?? "");
}

/**
 * The projects Assign to Project offers for an invoice: only its own client's (FreshBooks; the API
 * refuses another client's). The project already linked stays listed so the picker never shows a blank.
 */
export function invoiceProjectChoices<T extends ProjectLike>(
  projects: T[],
  clientSourceId: string | null | undefined,
  currentId = "",
): T[] {
  const client = clientSourceId ?? "";
  return projects.filter(
    (p) => projectClient(p) === client || (currentId !== "" && p.sourceId === currentId),
  );
}

/**
 * Whether an invoice bills tracked time or expenses. FreshBooks won't move such an invoice to another
 * project, so Assign to Project warns that those entries stay on the project they came from.
 */
export function invoiceHasBilledWork(lines: Array<Record<string, unknown>>): boolean {
  return lines.some((l) => {
    const time = l.modern_time_entries ?? l.modernTimeEntries ?? l.time_entries;
    const expense = l.expenseid ?? l.expenseSourceId;
    return (
      (Array.isArray(time) && time.length > 0) ||
      (expense !== undefined && expense !== null && expense !== "" && Number(expense) !== 0)
    );
  });
}

export type BadDebtSourceLine = TotalsLine & {
  taxPercent1?: number | null;
  taxPercent2?: number | null;
};

type LineTaxes = Pick<
  TotalsLine,
  "taxName1" | "taxPercent1" | "taxName2" | "taxPercent2" | "compoundedTax"
>;
type BadDebtLine = TotalsLine & { name: string; description: string; qty: number; rate: number };

/** A line's taxes, and a key that is equal for lines taxed the same way. */
function lineTaxes(l: BadDebtSourceLine): { key: string; taxes: LineTaxes } {
  const key = JSON.stringify([
    l.taxName1 || null,
    l.taxName1 ? Number(l.taxPercent1 ?? 0) : 0,
    l.taxName2 || null,
    l.taxName2 ? Number(l.taxPercent2 ?? 0) : 0,
    Boolean(l.compoundedTax),
  ]);
  return {
    key,
    taxes: {
      ...(l.taxName1 ? { taxName1: l.taxName1, taxPercent1: Number(l.taxPercent1 ?? 0) } : {}),
      ...(l.taxName2 ? { taxName2: l.taxName2, taxPercent2: Number(l.taxPercent2 ?? 0) } : {}),
      ...(l.compoundedTax ? { compoundedTax: true } : {}),
    },
  };
}

/** The invoice's lines grouped by how they're taxed (late fees included: their tax is charged too). */
function taxGroups(
  lines: BadDebtSourceLine[],
): Array<{ taxes: LineTaxes; lines: BadDebtSourceLine[] }> {
  const groups = new Map<string, { taxes: LineTaxes; lines: BadDebtSourceLine[] }>();
  for (const l of lines) {
    const { key, taxes } = lineTaxes(l);
    const g = groups.get(key) ?? { taxes, lines: [] };
    g.lines.push(l);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/**
 * Mark as Bad Debt (FreshBooks: add a "Bad Debt" line with the unpaid amount as a negative rate, with
 * the same tax as the other lines, so the amount due is 0 and no sales tax is left charged). Returns
 * the lines that bring the invoice's total down to what was paid:
 *
 * - Lines that all share one tax: one Bad Debt line with that tax, for the unpaid amount.
 * - Lines taxed differently (a taxed late fee on untaxed work, say) and nothing paid: one Bad Debt
 *   line per tax, each reversing that tax's lines, so every tax nets to zero.
 *
 * Null when no such lines can: different taxes with part paid (which tax the payment covered is the
 * owner's call), or a fixed-amount discount. Then the lines have to be added by hand in the editor.
 */
export function badDebtLines(
  lines: BadDebtSourceLine[],
  opts: { discountPercent?: number; discountAmount?: number; paid: number },
): BadDebtLine[] | null {
  const discountPercent = Number(opts.discountPercent ?? 0);
  if (!discountPercent && Number(opts.discountAmount ?? 0) > 0) return null;
  const totalOf = (extra: TotalsLine[]) =>
    toMinor(computeDocumentTotals([...lines, ...extra], { discountPercent }).total);
  const targetMinor = toMinor(opts.paid);
  const writeOffMinor = totalOf([]) - targetMinor;
  if (writeOffMinor <= 0) return null;
  const groups = taxGroups(lines).filter(
    (g) => toMinor(computeDocumentTotals(g.lines, {}).subtotal) !== 0,
  );
  const line = (rateMinor: number, taxes: LineTaxes): BadDebtLine => ({
    name: "Bad Debt",
    description: "Written off as uncollectible",
    qty: 1,
    rate: fromMinor(rateMinor),
    ...taxes,
  });
  // Rounding per line can leave a cent either way: move the first line's rate until the total lands.
  const landed = (draft: BadDebtLine[]): BadDebtLine[] | null => {
    const first = toMinor(draft[0].rate);
    for (let step = 0; step <= 20; step++) {
      for (const minor of step === 0 ? [first] : [first - step, first + step]) {
        const tried = [line(minor, lineTaxes(draft[0]).taxes), ...draft.slice(1)];
        if (totalOf(tried) === targetMinor) return tried;
      }
    }
    return null;
  };

  if (groups.length <= 1) {
    const taxes = groups[0]?.taxes ?? {};
    const t1 = taxes.taxName1 ? Number(taxes.taxPercent1 ?? 0) / 100 : 0;
    const t2 = taxes.taxName2 ? Number(taxes.taxPercent2 ?? 0) / 100 : 0;
    const factor =
      (1 - discountPercent / 100) * (taxes.compoundedTax ? (1 + t1) * (1 + t2) : 1 + t1 + t2);
    if (factor <= 0) return null;
    return landed([line(Math.round(-writeOffMinor / factor), taxes)]);
  }
  // Different taxes: only a full write-off says how much of each tax to reverse.
  if (targetMinor !== 0) return null;
  // The largest group first, so a rounding cent lands on it.
  const reversals = groups
    .map((g) => ({
      minor: -toMinor(computeDocumentTotals(g.lines, {}).subtotal),
      taxes: g.taxes,
    }))
    .sort((a, b) => a.minor - b.minor)
    .map((g) => line(g.minor, g.taxes));
  return landed(reversals);
}

/** An editor line (mapRawLinesToPaperLines) in the shape the invoice update API accepts, with its links kept. */
export function apiLineFromPaper(
  l: BadDebtSourceLine & {
    description?: string | null;
    modernTimeEntries?: string[];
    expenseSourceId?: string;
    projectSourceId?: string;
    itemSourceId?: string;
  },
): Record<string, unknown> {
  const qty = Number(l.qty) || 1;
  const unitCost = Number(l.rate) || 0;
  return {
    name: l.name || "Item",
    description: l.description ?? "",
    qty,
    unitCost,
    taxName1: l.taxName1 ?? null,
    taxPercent1: l.taxPercent1 ?? 0,
    taxRate1: l.taxPercent1 ?? 0,
    taxName2: l.taxName2 ?? null,
    taxPercent2: l.taxPercent2 ?? 0,
    taxRate2: l.taxPercent2 ?? 0,
    ...(l.compoundedTax ? { compoundedTax: true } : {}),
    modernTimeEntries: l.modernTimeEntries ?? [],
    expenseSourceId: l.expenseSourceId ?? null,
    ...(l.projectSourceId ? { projectSourceId: l.projectSourceId } : {}),
    ...(l.itemSourceId ? { itemSourceId: l.itemSourceId } : {}),
    ...(l.lateFee ? { lateFee: true } : {}),
  };
}

/** Export Invoices' date ranges (FreshBooks: This Month, This Year, Last Year, This Quarter, Last Quarter, Custom). */
export const EXPORT_PRESETS = [
  { value: "thisMonth", label: "This Month" },
  { value: "thisYear", label: "This Year" },
  { value: "lastYear", label: "Last Year" },
  { value: "thisQuarter", label: "This Quarter" },
  { value: "lastQuarter", label: "Last Quarter" },
  { value: "custom", label: "Custom" },
] as const;
export type ExportPreset = (typeof EXPORT_PRESETS)[number]["value"];

const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const span = (y: number, m1: number, m2: number) => ({
  from: `${y}-${pad(m1)}-01`,
  to: `${y}-${pad(m2)}-${pad(lastDay(y, m2))}`,
});

/** The issue dates (inclusive, YYYY-MM-DD) a preset covers, counted from the business's `today`. */
export function exportPresetRange(
  preset: ExportPreset,
  today: string,
  custom: { from: string; to: string } = { from: "", to: "" },
): { from: string; to: string } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const q = Math.floor((m - 1) / 3);
  switch (preset) {
    case "thisMonth":
      return span(y, m, m);
    case "thisYear":
      return span(y, 1, 12);
    case "lastYear":
      return span(y - 1, 1, 12);
    case "thisQuarter":
      return span(y, q * 3 + 1, q * 3 + 3);
    case "lastQuarter":
      return q === 0 ? span(y - 1, 10, 12) : span(y, q * 3 - 2, q * 3);
    case "custom":
      return custom;
  }
}

/** Export rows issued in the range and in the chosen currency (empty bounds are open). */
export function filterExport<
  T extends { invoice: { createDate?: string | null; currencyCode?: string | null } },
>(rows: T[], opts: { from: string; to: string; currency: string; defaultCurrency: string }): T[] {
  return rows.filter(({ invoice }) => {
    const date = String(invoice.createDate ?? "").slice(0, 10);
    if (opts.from && date < opts.from) return false;
    if (opts.to && date > opts.to) return false;
    const cur = (invoice.currencyCode || opts.defaultCurrency).toUpperCase();
    return cur === opts.currency.toUpperCase();
  });
}

/** FreshBooks prints up to 50 invoices at once. */
export const MAX_PRINT = 50;

/** The printable page for these invoices (one sheet each), opening the print dialog. */
export function invoicesPrintUrl(sourceIds: string[]): string {
  return sourceIds.length === 1
    ? tabUrl(`/api/invoices/${encodeURIComponent(sourceIds[0])}/pdf?print=1`)
    : tabUrl(`/api/invoices/print?ids=${sourceIds.map(encodeURIComponent).join(",")}&print=1`);
}

/** The one client all these invoices are for, or null when they're for different clients (or none). */
export function sharedClient(rows: Array<{ clientSourceId?: string | null }>): string | null {
  const ids = new Set(rows.map((r) => r.clientSourceId ?? ""));
  if (ids.size !== 1) return null;
  const [id] = ids;
  return id || null;
}

/** Whether an invoice sends automatic reminders: at least one of its own is turned on. */
export function hasAutomaticReminders(inv: {
  lateRemindersJson?: unknown;
  rawJson?: Record<string, unknown>;
}): boolean {
  const list = normalizeReminders(inv.lateRemindersJson ?? inv.rawJson?.late_reminders);
  return Boolean(list?.some((r) => r.enabled));
}

/** FreshBooks marks up to 30 unpaid invoices as paid at once. */
export const MAX_MARK_PAID = 30;

/**
 * The reminders "Turn on automatic reminders" gives an invoice: Settings → Reminders' schedule, with
 * every reminder on when none of them is (FreshBooks: Send Reminder offers to set up automatic ones).
 */
export function remindersToTurnOn(settingsReminders: LateReminder[]): LateReminder[] {
  const list = settingsReminders.length ? settingsReminders : defaultRemindersSettings().reminders;
  return list.some((r) => r.enabled) ? list : list.map((r) => ({ ...r, enabled: true }));
}

/** "1, 7 and 14 days after the due date": when the reminders that are on are sent. */
export function remindersScheduleText(reminders: LateReminder[]): string {
  const on = reminders.filter((r) => r.enabled);
  const list = (nums: number[]) =>
    nums.length <= 1
      ? String(nums[0] ?? "")
      : `${nums.slice(0, -1).join(", ")} and ${nums[nums.length - 1]}`;
  const part = (when: "before" | "after") => {
    const days = on.filter((r) => r.when === when && r.delay > 0).map((r) => r.delay);
    if (!days.length) return null;
    return `${list(days)} day${days.length === 1 && days[0] === 1 ? "" : "s"} ${when} the due date`;
  };
  return [on.some((r) => r.delay === 0) ? "on the due date" : null, part("before"), part("after")]
    .filter(Boolean)
    .join(", ");
}
