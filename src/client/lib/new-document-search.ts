import { useSearch } from "@tanstack/react-router";

/**
 * Search params of the "new …" pages a client's page links to (new invoice, estimate, expense,
 * project, time entry, recurring template), so the new record starts with that client:
 *
 *   /invoices/new?clientId=<clientSourceId>
 *
 * The router stores search values as JSON, so `search={{ clientId: "6" }}` is written as
 * `?clientId=%226%22` and a hand-typed `?clientId=6` parses as the number 6. Both mean client "6".
 * Validated by each route's `validateSearch`; other params (`type`, `recurring`) pass through.
 */

export type NewDocumentSearch = {
  /** Source id of the client the new record is for. */
  clientId?: string;
};

/** A client id from a search value: a string, a number, or a string still wrapped in JSON quotes. */
export function clientIdParam(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  let v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).trim();
  return v && v.length <= 100 ? v : undefined;
}

/** Keeps every param, with `clientId` (or the older `clientid` / `client`) normalised to a plain id. */
export function validateNewDocumentSearch(
  search: Record<string, unknown>,
): NewDocumentSearch & Record<string, unknown> {
  const { clientId: _a, clientid: _b, client: _c, ...rest } = search;
  const clientId =
    clientIdParam(search.clientId) ??
    clientIdParam(search.clientid) ??
    clientIdParam(search.client);
  return clientId ? { ...rest, clientId } : rest;
}

/** The client a "new …" page was opened for, from the route's validated search params. */
export function useNewDocumentClientId(): string | undefined {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  return clientIdParam(search.clientId);
}

/**
 * `?new=<kind>` on a list page that adds records in a modal or inline form (team members,
 * retainers, other income, credit notes): the dashboard's Create New… menu opens that form
 * straight away (#352). `true` when the param names `kind`.
 */
export function useOpenNewParam(kind: string): boolean {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const value = search.new;
  return typeof value === "string" && value.replaceAll(/^"|"$/g, "") === kind;
}
