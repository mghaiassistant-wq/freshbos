/**
 * The time entry ids an invoice line lists. A line stores them as ids (`["12", "13"]`), but
 * FreshBooks and the importer also accept objects (`[{ id: 12 }]`): read `id` (or `sourceId`) from
 * an object, so time billed on an imported invoice still counts (#508).
 */
export function lineTimeEntryIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const ids: string[] = [];
  for (const item of list) {
    const v =
      item && typeof item === "object" && !Array.isArray(item)
        ? ((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).sourceId)
        : item;
    if (v === undefined || v === null || typeof v === "object") continue;
    const id = String(v).trim();
    if (id !== "") ids.push(id);
  }
  return ids;
}
