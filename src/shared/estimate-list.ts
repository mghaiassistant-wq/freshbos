/**
 * The Estimates and Proposals list's status, filters, search and sort, shared by the page and the
 * server that filters, sorts and pages it (src/server/ops/domain-list-pages-documents.ts).
 */

/** The status an estimate shows: Accepted, Invoiced, Viewed, Sent, Declined or Draft. */
export function estimateListStatus(e: {
  uiStatus?: string | null;
  status?: string | null;
  /** The raw record's display_status (FreshBooks imports). */
  rawDisplayStatus?: unknown;
}): string {
  // uiStatus keeps the status a deleted estimate had (and gets back on restore).
  const s = String(e.uiStatus || e.rawDisplayStatus || e.status || "draft").toLowerCase();
  if (s === "accepted") return "Accepted";
  if (s === "invoiced") return "Invoiced";
  if (s === "viewed") return "Viewed";
  if (s === "sent") return "Sent";
  if (s === "declined") return "Declined";
  return "Draft";
}

/** An estimate as the server lists and filters it. */
export type EstimateListRow = {
  sourceId: string;
  clientSourceId: string | null;
  clientName: string;
  estimateNumber: string;
  description: string;
  status: string;
  amount: string | null;
  currencyCode: string;
  createDate: string | null;
  updatedAt: string | null;
  proposal: boolean;
  /** Stored visibility: 0 active, 1 deleted, 2 archived. */
  visibilityState: number;
};

export type EstimateListFilters = {
  view?: "active" | "archived" | "deleted";
  q?: string;
  status?: string;
  client?: string;
  currency?: string;
  docType?: "estimate" | "proposal" | "";
};

const viewOf = (vis: number) => (vis === 1 ? "deleted" : vis === 2 ? "archived" : "active");

export function filterEstimateList(
  rows: EstimateListRow[],
  f: EstimateListFilters,
): EstimateListRow[] {
  const q = f.q?.trim().toLowerCase() ?? "";
  return rows.filter((e) => {
    if (viewOf(e.visibilityState) !== (f.view ?? "active")) return false;
    if (f.status && e.status.toLowerCase() !== f.status.toLowerCase()) return false;
    if (f.client && (e.clientSourceId ?? "") !== f.client) return false;
    if (f.currency && e.currencyCode.toUpperCase() !== f.currency.toUpperCase()) return false;
    if (f.docType && (e.proposal ? "proposal" : "estimate") !== f.docType) return false;
    if (q) {
      const hay = [e.clientName, e.estimateNumber, e.description, e.status, e.amount ?? ""];
      if (!hay.some((v) => v.toLowerCase().includes(q))) return false;
    }
    return true;
  });
}

export type EstimateListSort = "client" | "date" | "amount";

export function sortEstimateList(
  rows: EstimateListRow[],
  key: EstimateListSort | null | undefined,
  dir: 1 | -1 = -1,
): EstimateListRow[] {
  const value = (e: EstimateListRow): string | number =>
    key === "client"
      ? e.clientName.toLowerCase()
      : key === "amount"
        ? Number(e.amount ?? 0)
        : (e.createDate ?? "");
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}
