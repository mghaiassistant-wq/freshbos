// Small pure helpers for the New/Edit Expense form and the expense quick-edit drawer.
import type { GenericRow } from "./api";
import { projectClientId, projectsForClient } from "../pages/ops/projects";
import { readStorage, writeStorage } from "./storage";
import { clientIdParam } from "./new-document-search";
import { projectExpenseMarkup } from "../../shared/project-settings";

/** The search params /expenses/new accepts. `draft`: open with the quick panel's values (#315). */
export type NewExpenseSearch = { recurring?: true; draft?: true; projectId?: string };

/**
 * `?recurring=…` opens the form with Make Recurring on. TanStack Router JSON-encodes search
 * values, so the same flag can arrive as 1, "1", true or "true" (and old links as `%221%22`).
 */
export function validateNewExpenseSearch(search: Record<string, unknown>): NewExpenseSearch {
  const flag = (v: unknown) => v === true || v === 1 || v === "1" || v === "true" || v === '"1"';
  // ?projectId= (a project's Expenses tab) starts the expense on that project.
  const projectId = clientIdParam(search.projectId);
  return {
    ...(flag(search.recurring) ? { recurring: true as const } : {}),
    ...(flag(search.draft) ? { draft: true as const } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

const LAST_CURRENCY_KEY = "freshbos:last-expense-currency";

/** The currency of the last expense created here (FreshBooks remembers it), or `fallback`. */
export function lastExpenseCurrency(fallback: string): string {
  const v = readStorage(LAST_CURRENCY_KEY);
  return v && /^[A-Z]{3}$/.test(v) ? v : fallback;
}

export function rememberExpenseCurrency(code: string | null | undefined): void {
  const v = (code ?? "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(v)) writeStorage(LAST_CURRENCY_KEY, v);
}

/**
 * Merchants already used on expenses, most recent first, each once (case-insensitive), for the
 * Merchant field's suggestions (FreshBooks lists the merchants you've used).
 */
export function expenseMerchants(
  rows: ReadonlyArray<{ vendor?: unknown; date?: unknown }>,
  max = 200,
): string[] {
  const sorted = [...rows].sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of sorted) {
    const name = typeof r.vendor === "string" ? r.vendor.trim() : "";
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * What the quick New Expense panel hands to the full form when "Advanced expense settings" is
 * clicked (FreshBooks carries the typed values over), kept in sessionStorage for one page load.
 */
export type QuickExpenseDraft = {
  vendor: string;
  categorySourceId: string;
  date: string;
  notes: string;
  amount: string;
  amountIncludesTax: boolean;
  currencyCode: string;
  tax: { name: string; percent: string; amount: string } | null;
  clientSourceId: string;
  projectSourceId: string;
  billable: boolean;
  receipt: { fileSourceId: string; url: string; filename: string; mediaType: string } | null;
};

const DRAFT_KEY = "freshbos:expense-draft";

function session(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function saveExpenseDraft(draft: QuickExpenseDraft): void {
  try {
    session()?.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Storage disabled: the full form opens empty.
  }
}

/** The quick panel's values, or null. Call clearExpenseDraft once the form has them. */
export function readExpenseDraft(): QuickExpenseDraft | null {
  try {
    const raw = session()?.getItem(DRAFT_KEY);
    const v = raw ? (JSON.parse(raw) as QuickExpenseDraft) : null;
    return v && typeof v === "object" && typeof v.vendor === "string" ? v : null;
  } catch {
    return null;
  }
}

export function clearExpenseDraft(): void {
  try {
    session()?.removeItem(DRAFT_KEY);
  } catch {
    // ignore
  }
}

/**
 * The projects an expense can be assigned to: the chosen client's, or every project when no client
 * is chosen. `currentId`, the project already saved on the expense, stays listed so the picker
 * never shows a blank for older records.
 */
export function expenseProjectsForClient<T extends GenericRow>(
  projects: T[],
  clientId: string,
  currentId = "",
): T[] {
  const list = projectsForClient(projects, clientId);
  if (!currentId || list.some((p) => String(p.sourceId) === currentId)) return list;
  const current = projects.find((p) => String(p.sourceId) === currentId);
  return current ? [current, ...list] : list;
}

/**
 * The project to keep when the expense's client changes: cleared when it belongs to another
 * client (or when the client is cleared), so an expense never points at one client and another
 * client's project.
 */
export function projectAfterClientChange(
  projects: GenericRow[],
  projectId: string,
  clientId: string,
): string {
  if (!projectId) return projectId;
  const project = projects.find((p) => String(p.sourceId) === projectId);
  if (!project) return projectId;
  return projectClientId(project) === clientId ? projectId : "";
}

/** The client a newly picked project implies (its own client), or the current one. */
export function clientForProject(
  projects: GenericRow[],
  projectId: string,
  clientId: string,
): string {
  if (!projectId) return clientId;
  const project = projects.find((p) => String(p.sourceId) === projectId);
  return (project && projectClientId(project)) || clientId;
}

/**
 * The markup to show when the expense's project changes (#578): the new project's default expense
 * markup, unless a markup was typed (anything other than blank, 0 or the previous project's
 * default stays).
 */
export function markupForProject(
  projects: GenericRow[],
  projectId: string,
  markup: string,
  previousProjectId = "",
): string {
  const markupOf = (id: string) => {
    const p = id ? projects.find((x) => String(x.sourceId) === id) : undefined;
    return p ? projectExpenseMarkup(p) : 0;
  };
  const current = Number(markup || 0);
  const untouched = !(current > 0) || current === markupOf(previousProjectId);
  if (!untouched) return markup;
  const next = markupOf(projectId);
  return next > 0 ? String(next) : current > 0 ? "0" : markup;
}

type Row = Record<string, unknown>;

/**
 * The New Expense body for Duplicate (#276): a copy of every field the expense has (category,
 * taxes, client, project, billable and markup), dated `date`. `expense` and `taxes` are what
 * GET /api/expenses/:id returns (database column names). The amount is the total paid and the
 * taxes keep their amounts, so the copy books exactly what the original does.
 */
export function duplicateExpenseBody(expense: Row, taxes: Row[], date: string): Row {
  const text = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
  const ordered = [...taxes].sort((a, b) => Number(a.slot ?? 0) - Number(b.slot ?? 0)).slice(0, 2);
  const body: Row = {
    vendor: text(expense.vendor),
    categorySourceId: text(expense.category_source_id),
    date,
    notes: text(expense.notes) ?? "",
    amount: String(expense.amount ?? "0"),
    taxInclusive: true,
    currencyCode: text(expense.currency_code) ?? undefined,
    clientSourceId: text(expense.client_source_id),
    projectSourceId: text(expense.project_source_id),
    billable: Boolean(Number(expense.billable ?? 0)),
    markupPercent: Number(expense.markup_percent ?? 0) || 0,
  };
  ordered.forEach((t, i) => {
    body[`taxName${i + 1}`] = text(t.tax_name);
    body[`taxPercent${i + 1}`] = text(t.tax_percent);
    body[`taxAmount${i + 1}`] = text(t.tax_amount);
  });
  return body;
}
