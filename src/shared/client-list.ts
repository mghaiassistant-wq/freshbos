/**
 * The Clients list's rules (search, Advanced Search, balance filters, sort), shared by the server's
 * paged list (GET /api/clients/list, src/server/ops/domain-list-pages-clients.ts) and the page.
 * Balances are kept per currency in integer thousandths (src/shared/client-balances.ts) and sent as plain
 * objects: { outstanding: { USD: 120000 }, ... }.
 */
import type { ClientBalances, CurrencyThousandths } from "./client-balances";

export type BalanceKind = keyof ClientBalances;
/** A client's balances as JSON: kind → currency → thousandths. */
export type ClientBalancesJson = Record<BalanceKind, Record<string, number>>;

export type ClientListRow = {
  sourceId: string;
  organization: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  note: string;
  /** The client's currency (its own, else the business's), upper case. */
  currency: string;
  /** The stored vis_state: 0 active, 1 deleted, 2 archived. */
  visibilityState: number;
  updatedAt: string | null;
  balances: ClientBalancesJson;
};

export type ClientListFilters = {
  view?: "active" | "archived" | "deleted";
  q?: string;
  company?: string;
  contact?: string;
  email?: string;
  currency?: string;
  balanceStatus?: string;
};

export type ClientListSort = "name" | "note" | "credit" | "outstanding";

const BALANCE_KINDS: BalanceKind[] = ["outstanding", "overdue", "draft", "credit", "billed"];

export function balancesToJson(b: ClientBalances | undefined): ClientBalancesJson {
  const out = {} as ClientBalancesJson;
  for (const k of BALANCE_KINDS) out[k] = Object.fromEntries(b?.[k] ?? new Map());
  return out;
}

export function balancesFromJson(j: ClientBalancesJson | undefined): ClientBalances {
  const map = (m: Record<string, number> | undefined): CurrencyThousandths =>
    new Map(Object.entries(m ?? {}));
  return {
    outstanding: map(j?.outstanding),
    overdue: map(j?.overdue),
    draft: map(j?.draft),
    credit: map(j?.credit),
    billed: map(j?.billed),
  };
}

function personName(c: { firstName?: string | null; lastName?: string | null }): string {
  return [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
}

/** Organization, else contact name, else email, else id (as the list shows it). */
export function clientListName(c: {
  sourceId: string;
  organization?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
}): string {
  return (c.organization ?? "").trim() || personName(c) || c.email || c.sourceId;
}

/** Thousandths in one currency, or in every currency together (the sort's value). */
function cents(m: Record<string, number> | undefined, currency?: string): number {
  if (!m) return 0;
  if (currency) return m[currency.toUpperCase()] ?? 0;
  let total = 0;
  for (const v of Object.values(m)) total += v;
  return total;
}

const viewState = { active: 0, deleted: 1, archived: 2 } as const;

export function filterClientList(rows: ClientListRow[], f: ClientListFilters): ClientListRow[] {
  const want = viewState[f.view ?? "active"];
  const q = f.q?.trim().toLowerCase();
  const company = f.company?.trim().toLowerCase();
  const contact = f.contact?.trim().toLowerCase();
  const email = f.email?.trim().toLowerCase();
  const currency = f.currency?.trim().toUpperCase();
  return rows.filter((c) => {
    if (c.visibilityState !== want) return false;
    const name = clientListName(c);
    if (q) {
      const hay = [name, personName(c), c.organization, c.email, c.phone, c.note, c.sourceId]
        .filter(Boolean)
        .join(" \u0000 ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (company && !((c.organization ?? "").trim() || name).toLowerCase().includes(company))
      return false;
    if (
      contact &&
      !personName(c).toLowerCase().includes(contact) &&
      !name.toLowerCase().includes(contact)
    )
      return false;
    if (email && !(c.email ?? "").toLowerCase().includes(email)) return false;
    if (currency && c.currency !== currency) return false;
    switch (f.balanceStatus) {
      case "overdue":
        return cents(c.balances.overdue) > 0;
      case "outstanding":
        return cents(c.balances.outstanding) > 0;
      case "draft":
        return cents(c.balances.draft) > 0;
      case "credit":
        return cents(c.balances.credit) > 0;
      case "zero":
        return !(cents(c.balances.outstanding) > 0);
      default:
        return true;
    }
  });
}

export function sortClientList(
  rows: ClientListRow[],
  sort: ClientListSort,
  dir: 1 | -1,
): ClientListRow[] {
  const value = (c: ClientListRow): string | number =>
    sort === "name"
      ? clientListName(c).toLowerCase()
      : sort === "note"
        ? c.note.toLowerCase()
        : cents(c.balances[sort]);
  return rows
    .map((row, i) => ({ row, i, v: value(row) }))
    .sort((a, b) => (a.v < b.v ? -dir : a.v > b.v ? dir : a.i - b.i))
    .map((x) => x.row);
}

/** The Overdue, Total Outstanding and In Draft totals in one currency, in cents. */
export function clientListKpis(
  rows: ClientListRow[],
  currency: string,
): { overdue: number; outstanding: number; draft: number } {
  let overdue = 0;
  let outstanding = 0;
  let draft = 0;
  for (const c of rows) {
    overdue += cents(c.balances.overdue, currency);
    outstanding += cents(c.balances.outstanding, currency);
    draft += cents(c.balances.draft, currency);
  }
  return { overdue, outstanding, draft };
}

// ---------------------------------------------------------------------------
// Sent Emails (the Clients page's second tab)
// ---------------------------------------------------------------------------

export type SentEmailListRow = {
  id: string;
  clientSourceId: string | null;
  clientName: string;
  toEmail: string;
  subject: string;
  type: "Invoice" | "Estimate" | "Reminder" | "Statement";
  sentDate: string;
  status: "Sent" | "Viewed";
  previewUrl: string | null;
  attachmentFilename: string | null;
};

export type SentEmailSort = "to" | "subject" | "type" | "date" | "status";

/** The email's kind as the tab shows it. */
export function sentEmailType(rawType: string): SentEmailListRow["type"] {
  const t = rawType.toLowerCase();
  return t.includes("estimate")
    ? "Estimate"
    : t.includes("remind")
      ? "Reminder"
      : t.includes("statement")
        ? "Statement"
        : "Invoice";
}

export function filterSentEmailList<T extends SentEmailListRow>(rows: T[], q?: string): T[] {
  const needle = q?.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((e) =>
    [e.clientName, e.toEmail, e.subject, e.type, e.status, e.sentDate]
      .join(" \u0000 ")
      .toLowerCase()
      .includes(needle),
  );
}

export function sortSentEmailList<T extends SentEmailListRow>(
  rows: T[],
  sort: SentEmailSort,
  dir: 1 | -1,
): T[] {
  const value = (e: SentEmailListRow) =>
    sort === "to"
      ? e.clientName.toLowerCase()
      : sort === "subject"
        ? e.subject.toLowerCase()
        : sort === "type"
          ? e.type
          : sort === "status"
            ? e.status
            : e.sentDate;
  return rows
    .map((row, i) => ({ row, i, v: value(row) }))
    .sort((a, b) => (a.v < b.v ? -dir : a.v > b.v ? dir : a.i - b.i))
    .map((x) => x.row);
}
