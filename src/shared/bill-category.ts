/** Stored bill lines can name a category, reference it by ID, or do both. */
export type BillLineCategory = { sourceId: string | null; name: string | null };

function text(value: unknown): string | null {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim() || null
    : null;
}

export function billLineCategory(line: Record<string, unknown>): BillLineCategory {
  const category = line.category;
  const obj =
    category && typeof category === "object" && !Array.isArray(category)
      ? (category as Record<string, unknown>)
      : undefined;
  return {
    sourceId: text(
      line.categoryid ?? line.category_id ?? line.categorySourceId ?? obj?.categoryid ?? obj?.id,
    ),
    name: text(obj ? (obj.category ?? obj.name) : category),
  };
}
