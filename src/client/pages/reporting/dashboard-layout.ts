/**
 * The dashboard's layout: which widgets show and in what order. Saved per member on the server
 * (GET/PUT/DELETE /api/dashboard/layout, src/server/ops/dashboard-layout.ts) so it follows them to
 * every device, as FreshBooks remembers "your dashboard customization" (#567).
 */
import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend } from "../../lib/api";

export type DashboardLayout = { order: string[]; hidden: string[] };

/** Every widget, in the default order. */
export const DASHBOARD_WIDGETS = [
  { id: "outstanding", label: "Outstanding Invoices" },
  { id: "bank", label: "Bank Connections" },
  { id: "pl", label: "Profit and Loss" },
  { id: "revenue-expenses", label: "Revenue and Expenses" },
  { id: "revenue", label: "Revenue Streams" },
  { id: "mrr", label: "Monthly Recurring Revenue" },
  { id: "spending", label: "Spending" },
  { id: "unbilled", label: "Unbilled Time" },
] as const;

export type DashboardWidgetId = (typeof DASHBOARD_WIDGETS)[number]["id"];

export const DEFAULT_LAYOUT: DashboardLayout = {
  order: DASHBOARD_WIDGETS.map((w) => w.id),
  hidden: [],
};

/**
 * A saved layout made whole: ids no longer known are dropped, and a widget added since it was saved
 * goes where it sits in the default order (after the widget it follows by default).
 */
export function normalizeLayout(
  saved: Partial<DashboardLayout> | null | undefined,
  known: readonly string[] = DEFAULT_LAYOUT.order,
): DashboardLayout {
  const knownSet = new Set(known);
  const order = Array.from(new Set((saved?.order ?? []).filter((id) => knownSet.has(id))));
  known.forEach((id, i) => {
    if (order.includes(id)) return;
    // After the nearest earlier default widget that's placed, else first.
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = order.indexOf(known[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    order.splice(at, 0, id);
  });
  const hidden = Array.from(new Set((saved?.hidden ?? []).filter((id) => knownSet.has(id))));
  return { order, hidden };
}

/** The order with `id` moved by `delta` places (clamped). */
export function moveWidget(order: string[], id: string, delta: number): string[] {
  const from = order.indexOf(id);
  if (from < 0) return order;
  const to = Math.max(0, Math.min(order.length - 1, from + delta));
  if (to === from) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

/** The order with `id` dropped where `target` is (drag and drop). */
export function moveWidgetTo(order: string[], id: string, target: string): string[] {
  const from = order.indexOf(id);
  const to = order.indexOf(target);
  if (from < 0 || to < 0 || from === to) return order;
  return moveWidget(order, id, to - from);
}

export function isDefaultLayout(layout: DashboardLayout): boolean {
  const d = normalizeLayout(DEFAULT_LAYOUT);
  return layout.hidden.length === 0 && layout.order.join() === d.order.join();
}

const LEGACY_HIDDEN_KEY = "freshbos:dashboard:hidden-widgets";

/** The hidden widgets this browser saved before layouts moved to the server (#567), or null. */
export function readLegacyHidden(storage: Pick<Storage, "getItem"> | undefined): string[] | null {
  try {
    const raw = storage?.getItem(LEGACY_HIDDEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.entries(parsed as Record<string, unknown>)
      .filter(([, v]) => v === true)
      .map(([k]) => k);
  } catch {
    return null;
  }
}

function clearLegacyHidden() {
  try {
    localStorage.removeItem(LEGACY_HIDDEN_KEY);
  } catch {
    // Storage unavailable: nothing to clear.
  }
}

const QUERY_KEY = ["dashboard-layout"];

/** The member's layout (the default until they change it), and how to change or reset it. */
export function useDashboardLayout() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () =>
      apiGet<{ data: DashboardLayout | null }>("/api/dashboard/layout").then((r) => r.data),
    staleTime: 5 * 60_000,
  });
  const save = useMutation({
    mutationFn: (layout: DashboardLayout | null) =>
      layout
        ? apiSend<{ data: DashboardLayout }>("/api/dashboard/layout", "PUT", layout).then(
            (r) => r.data,
          )
        : apiSend<{ data: null }>("/api/dashboard/layout", "DELETE").then(() => null),
    onMutate: (layout) => {
      // Show the change at once; the server's answer replaces it.
      qc.setQueryData(QUERY_KEY, layout);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: QUERY_KEY }),
  });

  // First load after the move to the server: bring this browser's hidden widgets along, once.
  const migrated = useRef(false);
  useEffect(() => {
    if (migrated.current || !query.isSuccess) return;
    migrated.current = true;
    const legacy = readLegacyHidden(typeof localStorage === "undefined" ? undefined : localStorage);
    if (legacy === null) return;
    clearLegacyHidden();
    if (query.data || legacy.length === 0) return;
    save.mutate(normalizeLayout({ hidden: legacy }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.isSuccess]);

  const layout = normalizeLayout(query.data);
  return {
    layout,
    loading: query.isLoading,
    hidden: (id: string) => layout.hidden.includes(id),
    set: (next: DashboardLayout) => save.mutate(next),
    reset: () => save.mutate(null),
  };
}
