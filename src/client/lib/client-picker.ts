/**
 * Clients for pickers and name columns without reading every client (#492): a search page from
 * GET /api/clients/pick?q=, and the clients named by id (?ids=) for a picker's chosen value or the
 * rows on screen.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { apiGet, clientNameMap } from "./api";
import { useCanRead } from "./can";
import type { ClientRow } from "./api";

/** A client as the pickers send it: the client's row and its display name. */
export type PickedClient = ClientRow & { name: string };

const PICK_URL = "/api/clients/pick";

/** Up to `limit` active clients (archived too with `includeArchived`) matching `q`, by name. */
export function useClientSearch(
  q: string,
  opts?: { enabled?: boolean; limit?: number; includeArchived?: boolean },
) {
  const canRead = useCanRead();
  const qs = new URLSearchParams();
  if (q.trim()) qs.set("q", q.trim());
  qs.set("limit", String(opts?.limit ?? 20));
  if (opts?.includeArchived) qs.set("includeArchived", "1");
  return useQuery({
    // Under ["resources", "clients"], so adding or editing a client refreshes the pickers.
    queryKey: ["resources", "clients", "pick", qs.toString()],
    enabled: (opts?.enabled ?? true) && canRead(PICK_URL),
    queryFn: () => apiGet<{ data: PickedClient[] }>(`${PICK_URL}?${qs}`).then((r) => r.data),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/** The clients with these ids (any status), e.g. the client column of a page of rows. */
export function useClientsByIds(ids: ReadonlyArray<string | null | undefined>) {
  const canRead = useCanRead();
  const wanted = useMemo(
    () => Array.from(new Set(ids.filter((id): id is string => Boolean(id)))).sort(),
    [ids],
  );
  return useQuery({
    queryKey: ["resources", "clients", "pick-ids", wanted],
    enabled: wanted.length > 0 && canRead(PICK_URL),
    // A few hundred ids per request keep the URL short.
    queryFn: () => fetchClientsByIds(wanted),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/** sourceId → display name for the clients with these ids (clientNameMap's rules). */
export function useClientNames(ids: ReadonlyArray<string | null | undefined>) {
  const query = useClientsByIds(ids);
  return useMemo(() => clientNameMap(query.data), [query.data]);
}

/** One client by id (a picker's chosen value), or undefined while it loads. */
export function usePickedClient(id: string | null | undefined): PickedClient | undefined {
  const query = useClientsByIds(useMemo(() => [id], [id]));
  return query.data?.find((c) => c.sourceId === id);
}

/** The clients with these ids, fetched now (an export of rows that aren't on screen). */
export async function fetchClientsByIds(
  ids: ReadonlyArray<string | null | undefined>,
): Promise<PickedClient[]> {
  const wanted = Array.from(new Set(ids.filter((id): id is string => Boolean(id))));
  const out: PickedClient[] = [];
  for (let i = 0; i < wanted.length; i += 200) {
    const part = wanted.slice(i, i + 200);
    const res = await apiGet<{ data: PickedClient[] }>(
      `${PICK_URL}?ids=${encodeURIComponent(part.join(","))}`,
    );
    out.push(...res.data);
  }
  return out;
}

/** sourceId → display name for these ids, fetched now. */
export async function fetchClientNames(
  ids: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, string>> {
  return clientNameMap(await fetchClientsByIds(ids));
}

/** The clients whose company, full name or email is one of `names` (any case), fetched now. */
export async function fetchClientsNamed(
  names: ReadonlyArray<string>,
  opts?: { includeArchived?: boolean },
): Promise<PickedClient[]> {
  const wanted = Array.from(new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean)));
  const out: PickedClient[] = [];
  for (let i = 0; i < wanted.length; i += 100) {
    const qs = new URLSearchParams({ names: JSON.stringify(wanted.slice(i, i + 100)) });
    if (opts?.includeArchived) qs.set("includeArchived", "1");
    out.push(...(await apiGet<{ data: PickedClient[] }>(`${PICK_URL}?${qs}`)).data);
  }
  return out;
}

/**
 * The clients whose company, full name or email is one of `names` (any case): what a CSV import
 * matches its client column against, without reading every client.
 */
export function useClientsNamed(
  names: ReadonlyArray<string>,
  opts?: { enabled?: boolean; includeArchived?: boolean },
) {
  const canRead = useCanRead();
  const wanted = useMemo(
    () => Array.from(new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))).sort(),
    [names],
  );
  return useQuery({
    queryKey: ["resources", "clients", "pick-names", wanted, Boolean(opts?.includeArchived)],
    enabled: (opts?.enabled ?? true) && wanted.length > 0 && canRead(PICK_URL),
    queryFn: () => fetchClientsNamed(wanted, opts),
  });
}
