// Generate Invoice from time, as FreshBooks has it
// (https://support.freshbooks.com/hc/en-us/articles/227602308): a client step that shows each
// client's unbilled time and expenses, then "Review Unbilled Time" with a date range, the projects
// to include, which expenses to bill and the time format. Used by Time Tracking, a project's page
// and the invoice editor's "Add Unbilled Time & Expenses". The server values everything
// (unbilled_summary and generate_invoice on timeEntries/all).
import { apiSend } from "../../lib/api";
import type { TimeInvoiceFormat } from "../../../shared/time-entry-times";

/** One project's unbilled time and expenses (projectSourceId null: the client's time with no project). */
export type UnbilledProjectSummary = {
  projectSourceId: string | null;
  title: string;
  seconds: number;
  amount: number;
  entries: number;
  unratedSeconds: number;
  expenseCount: number;
  expenseAmount: number;
};

/** A client's unbilled time and expenses (src/server/ops/projects.ts unbilledByClient). */
export type UnbilledClientSummary = {
  clientSourceId: string;
  /** The client's name, for an archived client the client list doesn't have. */
  clientName?: string;
  archived?: boolean;
  currencyCode: string;
  seconds: number;
  amount: number;
  entries: number;
  unratedSeconds: number;
  expenseCount: number;
  expenseAmount: number;
  expensesOtherCurrency: number;
  projects: UnbilledProjectSummary[];
};

/**
 * Each client's unbilled time and expenses. `params` narrows them to the review's date range and
 * values the time in its format (summaryParams); none = all time, detailed.
 */
export async function fetchUnbilledSummary(
  params: Record<string, unknown> = {},
): Promise<UnbilledClientSummary[]> {
  const res = await apiSend<{ ok: boolean; clients?: UnbilledClientSummary[] }>(
    "/api/resources/timeEntries/all/actions/unbilled_summary",
    "POST",
    params,
  );
  return res.clients ?? [];
}

export type DateRangePreset = "all" | "this_month" | "last_month" | "custom";
export const DATE_RANGE_LABEL: Record<DateRangePreset, string> = {
  all: "All Time",
  this_month: "This Month",
  last_month: "Last Month",
  custom: "Custom",
};

export type ExpenseMode = "all" | "projects" | "none";
export const EXPENSE_MODE_LABEL: Record<ExpenseMode, string> = {
  all: "All unbilled expenses for this client",
  projects: "Only unbilled expenses assigned to selected projects",
  none: "No expenses",
};

export type ReviewState = {
  range: DateRangePreset;
  /** Custom range, YYYY-MM-DD (either may be blank). */
  from: string;
  to: string;
  /** Project keys picked ("" = time with no project), or null for every project. */
  projects: string[] | null;
  expenses: ExpenseMode;
  format: TimeInvoiceFormat;
};

export const DEFAULT_REVIEW: ReviewState = {
  range: "all",
  from: "",
  to: "",
  projects: null,
  expenses: "all",
  format: "detailed",
};

/** The review state for one project: only it picked, and only its expenses. */
export function reviewForProject(projectSourceId: string): ReviewState {
  return { ...DEFAULT_REVIEW, projects: [projectSourceId], expenses: "projects" };
}

export const projectKey = (p: { projectSourceId: string | null }) => p.projectSourceId ?? "";

const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The dates a range covers, from the business's today (YYYY-MM-DD). Blank = open-ended. */
export function rangeDates(
  state: Pick<ReviewState, "range" | "from" | "to">,
  today: string,
): { dateFrom: string; dateTo: string } {
  const [y, m] = today.split("-").map(Number);
  if (state.range === "this_month" && y && m)
    return { dateFrom: `${y}-${pad(m)}-01`, dateTo: `${y}-${pad(m)}-${pad(lastDay(y, m))}` };
  if (state.range === "last_month" && y && m) {
    const ly = m === 1 ? y - 1 : y;
    const lm = m === 1 ? 12 : m - 1;
    return { dateFrom: `${ly}-${pad(lm)}-01`, dateTo: `${ly}-${pad(lm)}-${pad(lastDay(ly, lm))}` };
  }
  if (state.range === "custom") return { dateFrom: state.from, dateTo: state.to };
  return { dateFrom: "", dateTo: "" };
}

/** Why the review can't be previewed yet, or "". */
export function reviewError(state: ReviewState): string {
  if (state.range === "custom" && state.from && state.to && state.from > state.to)
    return "The start date must be on or before the end date.";
  if (state.projects && state.projects.length === 0) return "Choose at least one project.";
  return "";
}

/** The generate_invoice body for a client and a review. */
export function reviewBody(
  clientSourceId: string,
  state: ReviewState,
  today: string,
): Record<string, unknown> {
  const { dateFrom, dateTo } = rangeDates(state, today);
  return {
    clientSourceId,
    ...(dateFrom ? { dateFrom } : {}),
    ...(dateTo ? { dateTo } : {}),
    ...(state.projects ? { projectSourceIds: state.projects } : {}),
    includeExpenses: state.expenses,
    format: state.format,
  };
}

/**
 * The unbilled_summary filters for a review: its date range and time format, so the project figures
 * match the invoice it previews.
 */
export function summaryParams(state: ReviewState, today: string): Record<string, unknown> {
  const { dateFrom, dateTo } = rangeDates(state, today);
  return {
    ...(dateFrom ? { dateFrom } : {}),
    ...(dateTo ? { dateTo } : {}),
    format: state.format,
  };
}

/** Ticks or unticks one project; ticking the last one goes back to "every project". */
export function toggleProject(
  state: ReviewState,
  key: string,
  allKeys: string[],
): ReviewState["projects"] {
  const current = new Set(state.projects ?? allKeys);
  if (current.has(key)) current.delete(key);
  else current.add(key);
  const next = allKeys.filter((k) => current.has(k));
  return next.length === allKeys.length ? null : next;
}

export function hasSomethingToBill(s: UnbilledClientSummary | undefined): boolean {
  return Boolean(s && (s.entries > 0 || s.expenseCount > 0 || s.amount > 0));
}

/**
 * The client step's order: clients with unbilled time or expenses first, then the rest, each by
 * name (FreshBooks lists the unbilled hours next to each client's name).
 */
export function rankClientsForInvoicing<C extends { sourceId: string }>(
  clients: C[],
  summaries: UnbilledClientSummary[],
  nameOf: (c: C) => string,
): Array<{ client: C; summary: UnbilledClientSummary | undefined }> {
  const byId = new Map(summaries.map((s) => [s.clientSourceId, s]));
  return clients
    .map((client) => ({ client, summary: byId.get(client.sourceId) }))
    .sort(
      (a, b) =>
        Number(hasSomethingToBill(b.summary)) - Number(hasSomethingToBill(a.summary)) ||
        nameOf(a.client).localeCompare(nameOf(b.client), undefined, { sensitivity: "base" }),
    );
}

/** "2h 30m" for a client or project row (h and m, like the rest of Time Tracking). */
export function hoursLabel(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return m === 60 ? `${h + 1}h 00m` : `${h}h ${pad(m)}m`;
}

/**
 * A client's or project's unbilled time as one label: "2h 30m · $250.00". Time with no rate is said
 * so ("2h 00m has no rate") rather than shown at $0.00, since the invoice refuses it until a rate is
 * set. A flat-rate project with no time shows its price.
 */
export function timeFiguresLabel(
  v: { seconds: number; amount: number; entries: number; unratedSeconds: number },
  formatMoney: (amount: number) => string,
): string {
  if (v.entries === 0) return v.amount > 0 ? `${formatMoney(v.amount)} flat rate` : "";
  const rated = Math.max(0, v.seconds - v.unratedSeconds);
  const parts: string[] = [];
  if (rated > 0 || v.unratedSeconds === 0)
    parts.push(`${hoursLabel(rated)} · ${formatMoney(v.amount)}`);
  // No rated time but an amount: a flat-rate project's price (#684).
  else if (v.amount > 0) parts.push(`${formatMoney(v.amount)} flat rate`);
  if (v.unratedSeconds > 0) parts.push(`${hoursLabel(v.unratedSeconds)} has no rate`);
  return parts.join(" · ");
}
