/**
 * A line typed on an invoice or estimate becomes an Item for future use (#517).
 *
 * FreshBooks parity ("How do I add items to an invoice?",
 * https://support.freshbooks.com/hc/en-us/articles/115012435968): a line whose name isn't an existing
 * item "will automatically be added to your list of items for future use". Saving an invoice or
 * estimate through the API (the editor, MCP and REST all save that way) adds an Item with the line's
 * name, description, rate and taxes for each such line, in the same transaction as the save.
 *
 * Not added:
 * - a line whose name matches an item or a service already (case and spacing ignored), or one that
 *   was picked from the catalog (it has an item id);
 * - generated lines: billed time, rebilled expenses, project lines and late fees;
 * - the blank line the editor sends as "Item" with no rate or description.
 *
 * The new items don't track inventory.
 */
import { eq, ne, or, isNull } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { estimateLines, invoiceLines, items, services, taxes } from "../../db/schema";
import { createTypedResource, withStoredAmounts } from "./resources";

/** Name matching ignores case and runs of spaces. */
export function itemNameKey(name: string | null | undefined): string {
  return (name ?? "").trim().replaceAll(/\s+/g, " ").toLowerCase();
}

type SavedLine = {
  lineType: string | null;
  name: string | null;
  description: string | null;
  unitCostAmount: string | null;
  currencyCode: string | null;
  taxName1: string | null;
  taxName2: string | null;
  itemSourceId: string | null;
  taskSourceId?: string | null;
  expenseSourceId?: string | null;
  modernTimeEntriesJson?: unknown;
  rawJson: unknown;
};

function isGenerated(line: SavedLine): boolean {
  const raw = (line.rawJson && typeof line.rawJson === "object" ? line.rawJson : {}) as Record<
    string,
    unknown
  >;
  if (line.lineType && line.lineType !== "0") return true;
  if (line.expenseSourceId) return true;
  if (Array.isArray(line.modernTimeEntriesJson) && line.modernTimeEntriesJson.length) return true;
  if (Array.isArray(raw.modern_time_entries) && raw.modern_time_entries.length) return true;
  if (raw.project_id) return true;
  if (raw.late_fee || raw.lateFee) return true;
  return false;
}

/**
 * Adds an Item for each typed line of the invoice or estimate that isn't one yet. Returns the new
 * items' ids. Call it inside the save's transaction, after the lines are written.
 */
export function addTypedLinesToItems(
  db: DatabaseClient,
  kind: "invoices" | "estimates",
  documentSourceId: string,
): string[] {
  const lines: SavedLine[] =
    kind === "invoices"
      ? db
          .select()
          .from(invoiceLines)
          .where(eq(invoiceLines.invoiceSourceId, documentSourceId))
          .all()
      : db
          .select()
          .from(estimateLines)
          .where(eq(estimateLines.estimateSourceId, documentSourceId))
          .all();
  if (!lines.length) return [];

  // Items that exist (deleted ones don't count) and services, by name.
  const known = new Set<string>();
  for (const row of db
    .select({ name: items.name })
    .from(items)
    .where(or(isNull(items.visibilityState), ne(items.visibilityState, 1)))
    .all())
    known.add(itemNameKey(row.name));
  for (const row of db.select({ name: services.name }).from(services).all())
    known.add(itemNameKey(row.name));

  const taxIds = new Map<string, string>();
  for (const t of db.select({ sourceId: taxes.sourceId, name: taxes.name }).from(taxes).all()) {
    const key = itemNameKey(t.name);
    if (key && !taxIds.has(key)) taxIds.set(key, t.sourceId);
  }
  const taxId = (name: string | null) => (name ? (taxIds.get(itemNameKey(name)) ?? "0") : "0");

  const created: string[] = [];
  for (const line of lines) {
    const key = itemNameKey(line.name);
    if (!key || known.has(key) || line.itemSourceId || isGenerated(line)) continue;
    const rate = Number(line.unitCostAmount) || 0;
    if (key === "item" && rate === 0 && !line.description?.trim()) continue;
    known.add(key);
    const item = withStoredAmounts(() =>
      createTypedResource(db, "items", {
        name: (line.name ?? "").trim(),
        description: line.description ?? "",
        unitCostAmount: line.unitCostAmount ?? "0",
        ...(line.currencyCode ? { currencyCode: line.currencyCode } : {}),
        tax1SourceId: taxId(line.taxName1),
        tax2SourceId: taxId(line.taxName2),
      }),
    ) as { sourceId?: unknown } | undefined;
    if (item?.sourceId) created.push(String(item.sourceId));
  }
  return created;
}
