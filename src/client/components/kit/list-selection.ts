/**
 * What is ticked in a server-paged list (ListTable's `server` mode), where most rows are on other
 * pages. Either some rows, kept with their data, or "every matching row" (Select all N matching):
 * the rows the server matched when it was chosen, minus the ones unticked since ("all except
 * these"), so unticking one row after Select all leaves N − 1 selected, not just this page.
 */
export type ServerSelection<T> =
  | { kind: "some"; rows: Map<string, T> }
  | {
      kind: "all";
      /** Every row that matched when Select all was chosen, in list order. */
      rows: T[];
      keys: Set<string>;
      /** Rows unticked since. */
      excluded: Set<string>;
    };

export function emptySelection<T>(): ServerSelection<T> {
  return { kind: "some", rows: new Map() };
}

export function allMatchingSelection<T>(rows: T[], keyOf: (row: T) => string): ServerSelection<T> {
  return { kind: "all", rows, keys: new Set(rows.map(keyOf)), excluded: new Set() };
}

export function isSelected<T>(sel: ServerSelection<T>, key: string): boolean {
  return sel.kind === "all" ? sel.keys.has(key) && !sel.excluded.has(key) : sel.rows.has(key);
}

/** Tick or untick these rows (`pageRows` gives the data of rows ticked on this page). */
export function toggleRows<T>(
  sel: ServerSelection<T>,
  keys: string[],
  on: boolean,
  pageRows: Map<string, T>,
): ServerSelection<T> {
  if (sel.kind === "all") {
    const excluded = new Set(sel.excluded);
    for (const k of keys) {
      if (on) excluded.delete(k);
      else if (sel.keys.has(k)) excluded.add(k);
    }
    // Every row unticked: nothing is selected any more.
    if (excluded.size >= sel.keys.size) return emptySelection();
    return { ...sel, excluded };
  }
  const rows = new Map(sel.rows);
  for (const k of keys) {
    const row = pageRows.get(k);
    if (on && row !== undefined) rows.set(k, row);
    else if (!on) rows.delete(k);
  }
  return { kind: "some", rows };
}

export function selectedRowsOf<T>(sel: ServerSelection<T>, keyOf: (row: T) => string): T[] {
  if (sel.kind === "some") return Array.from(sel.rows.values());
  if (sel.excluded.size === 0) return sel.rows;
  return sel.rows.filter((r) => !sel.excluded.has(keyOf(r)));
}

export function selectedCount<T>(sel: ServerSelection<T>): number {
  return sel.kind === "all" ? sel.keys.size - sel.excluded.size : sel.rows.size;
}

/**
 * Before a bulk action on "every matching row": the server's answer now, compared with what was
 * selected. Any difference (a row added, removed or changed so it no longer matches) refuses the
 * action rather than touching rows the user never saw.
 */
export function staleSelectionMessage(
  selectedKeys: Set<string>,
  freshKeys: string[],
): string | null {
  const fresh = new Set(freshKeys);
  const same = fresh.size === selectedKeys.size && [...selectedKeys].every((k) => fresh.has(k));
  if (same) return null;
  return `The list changed since you selected all ${selectedKeys.size.toLocaleString()} (${fresh.size.toLocaleString()} match now). Nothing was changed: select them again.`;
}
