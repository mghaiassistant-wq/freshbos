/**
 * A list's search, sort, page and page size as URL search params, so Back from a record and a
 * copied link bring the list back as it was (ListTable's `urlState`):
 *
 *   /invoices?q=acme&sort=amount&dir=asc&page=3&per=15
 *
 * Defaults are left out of the URL. Anything malformed is dropped rather than rejected.
 */
export type ListUrlState = {
  q?: string;
  sort?: string;
  dir?: "asc" | "desc";
  page?: number;
  per?: number;
  /** The table's own Archived / Deleted toggle. */
  view?: "archived" | "deleted";
};

export const LIST_PAGE_SIZES = [15, 30, 50, 100] as const;

const KEYS = ["q", "sort", "dir", "page", "per", "view"] as const;

function str(value: unknown, max: number): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

export function validateListUrlState(search: Record<string, unknown>): ListUrlState {
  const out: ListUrlState = {};
  // The search box keeps what was typed (spaces included), up to the server's limit.
  if (typeof search.q === "string" && search.q.trim() && search.q.length <= 200) out.q = search.q;
  else if (typeof search.q === "number") out.q = String(search.q);
  const sort = str(search.sort, 40);
  if (sort && /^[\w-]+$/.test(sort)) out.sort = sort;
  if (search.dir === "asc" || search.dir === "desc") out.dir = search.dir;
  const page = Number(search.page);
  if (Number.isInteger(page) && page > 1 && page <= 1_000_000) out.page = page;
  const per = Number(search.per);
  if ((LIST_PAGE_SIZES as readonly number[]).includes(per)) out.per = per;
  if (search.view === "archived" || search.view === "deleted") out.view = search.view;
  return out;
}

/** Only the list keys of a route's search params (a page's own filters are left out). */
export function pickListUrlState(search: Record<string, unknown>): ListUrlState {
  const picked: Record<string, unknown> = {};
  for (const k of KEYS) if (search[k] !== undefined) picked[k] = search[k];
  return validateListUrlState(picked);
}

/** Same values, whatever the key order (for comparing what the URL says with the table). */
export function listUrlStateKey(state: ListUrlState): string {
  return JSON.stringify(KEYS.map((k) => state[k] ?? null));
}

/** The table's state as URL params, defaults left out. */
export function toListUrlState(
  table: {
    search: string;
    sortKey: string | null;
    sortDir: 1 | -1;
    page: number;
    pageSize: number;
    view: "active" | "archived" | "deleted";
  },
  defaults: { sortKey: string | null; pageSize: number },
): ListUrlState {
  const out: ListUrlState = {};
  if (table.search.trim()) out.q = table.search;
  if (table.sortKey && (table.sortKey !== defaults.sortKey || table.sortDir !== -1)) {
    out.sort = table.sortKey;
    out.dir = table.sortDir === 1 ? "asc" : "desc";
  }
  if (table.page > 1) out.page = table.page;
  if (table.pageSize !== defaults.pageSize) out.per = table.pageSize;
  if (table.view !== "active") out.view = table.view;
  return out;
}
