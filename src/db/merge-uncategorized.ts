/**
 * One "Uncategorized Expenses" expense category (#430). Bank imports used to add a category named
 * "Uncategorized" next to FreshBooks' "Uncategorized Expenses", so pickers offered the same choice
 * twice. This merges every category with an Uncategorized name into one, named "Uncategorized
 * Expenses": expenses, recurring expenses, mileage trips, bill lines, AI suggestions, drafts,
 * bank-transaction caches and subcategories that point at another one are moved to it, and the
 * others are deleted (visibility_state 1, as deleting a category does).
 *
 * Locked periods keep their numbers: a category is merged only when it posts exactly as the one it
 * joins (same expense account and Cost of Goods Sold flag) today and in every closed period's
 * recorded settings. Reports already show every Uncategorized category as one row (#315), so
 * nothing moves there either. One that posts elsewhere is left as it is.
 *
 * Kept free of app imports so it stays what the migration ran. Safe to re-run. A FreshBooks import
 * runs it too, when it brings in an Uncategorized category and at the end of every import.
 */
import type { MigratableDatabase } from "./migrations";

export const UNCATEGORIZED_CATEGORY_NAME = "Uncategorized Expenses";
const UNCATEGORIZED = /^uncategori[sz]ed(?: expenses?)?$/i;

/** Tables that record history (or the categories themselves): never rewritten. */
const SKIP_TABLES = new Set([
  "expense_categories",
  "period_closes",
  "schema_migrations",
  "app_events",
  "source_records",
  "source_exports",
  "freshbooks_import_jobs",
  "report_runs",
  "report_rows",
  "sent_emails",
  "webhook_deliveries",
]);
const JSON_COLUMNS = new Set(["raw_json", "template_json", "fields_json"]);
const ID_KEYS = new Set(["categoryid", "category_id", "categoryId", "categorySourceId"]);
const NAME_KEYS = ["category_name", "categoryName"];

type CategoryRow = {
  id: number;
  source_id: string;
  category: string | null;
  visibility_state: number | null;
  account_source_id: string | null;
  is_cogs: number | null;
};

type Posting = { accountSourceId?: string | null; isCogs?: boolean | null } | undefined;

/** Where a category's expenses post: a missing category posts to the default Expenses account. */
const postingKey = (c: Posting) => `${c?.accountSourceId || ""}|${c?.isCogs ? 1 : 0}`;

function parse(text: unknown): unknown {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Points category ids in `value` from a merged category to the kept one. True when it changed. */
function repoint(value: unknown, merged: Map<string, string>): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) changed = repoint(item, merged) || changed;
    return changed;
  }
  if (!isRecord(value)) return false;
  let changed = false;
  let moved = false;
  for (const [key, item] of Object.entries(value)) {
    if (ID_KEYS.has(key) && (typeof item === "string" || typeof item === "number")) {
      const to = merged.get(String(item));
      if (to) {
        value[key] = to;
        changed = moved = true;
      }
    } else if (key === "category" && isRecord(item)) {
      // An imported category object: { categoryid | id, category | name }.
      const id = item.categoryid ?? item.id;
      const to = id === undefined || id === null ? undefined : merged.get(String(id));
      if (to) {
        if ("categoryid" in item) item.categoryid = to;
        if ("id" in item) item.id = to;
        if (typeof item.category === "string") item.category = UNCATEGORIZED_CATEGORY_NAME;
        if (typeof item.name === "string") item.name = UNCATEGORIZED_CATEGORY_NAME;
        changed = true;
      }
      changed = repoint(item, merged) || changed;
    } else if (typeof item === "object" && item !== null) {
      changed = repoint(item, merged) || changed;
    }
  }
  if (moved) {
    // The name stored next to the id follows it.
    for (const key of NAME_KEYS)
      if (typeof value[key] === "string") value[key] = UNCATEGORIZED_CATEGORY_NAME;
    if (typeof value.category === "string" && UNCATEGORIZED.test(value.category.trim()))
      value.category = UNCATEGORIZED_CATEGORY_NAME;
  }
  return changed;
}

function columnsOf(db: MigratableDatabase, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

export function mergeUncategorizedCategories(
  db: MigratableDatabase,
  options: {
    /**
     * Categories to keep before any other (a FreshBooks import keeps FreshBooks' own, so its
     * expenses, which a re-import points back at it, stay where they are).
     */
    prefer?: (sourceId: string) => boolean;
  } = {},
): {
  keptSourceId: string | null;
  mergedSourceIds: string[];
  skippedSourceIds: string[];
} {
  const categories = (
    db
      .prepare(
        "SELECT id, source_id, category, visibility_state, account_source_id, is_cogs FROM expense_categories ORDER BY id",
      )
      .all() as CategoryRow[]
  ).filter(
    (c) =>
      c.source_id &&
      (c.visibility_state ?? 0) !== 1 &&
      UNCATEGORIZED.test((c.category ?? "").trim()),
  );
  if (categories.length === 0)
    return { keptSourceId: null, mergedSourceIds: [], skippedSourceIds: [] };

  // Keep the one named exactly "Uncategorized Expenses" (FreshBooks' own), then one that isn't
  // hidden, then the oldest.
  const rank = (c: CategoryRow) =>
    (options.prefer?.(c.source_id) ? 0 : 4) +
    ((c.category ?? "").trim().toLowerCase() === UNCATEGORIZED_CATEGORY_NAME.toLowerCase()
      ? 0
      : 2) +
    ((c.visibility_state ?? 0) === 0 ? 0 : 1);
  const kept = categories.reduce((best, c) => (rank(c) < rank(best) ? c : best));
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  if ((kept.category ?? "").trim() !== UNCATEGORIZED_CATEGORY_NAME) {
    db.prepare(
      `UPDATE expense_categories SET category = ?, updated_at = ?,
         raw_json = CASE WHEN json_valid(raw_json) AND json_type(raw_json, '$.category') = 'text'
           THEN json_set(raw_json, '$.category', ?) ELSE raw_json END
       WHERE id = ?`,
    ).run(UNCATEGORIZED_CATEGORY_NAME, now, UNCATEGORIZED_CATEGORY_NAME, kept.id);
  }

  // Each closed period's recorded category settings (a locked period posts with these, #170).
  const snapshots = (
    db.prepare("SELECT settings_json FROM period_closes").all() as Array<{ settings_json: unknown }>
  ).map((row) => {
    const settings = parse(row.settings_json);
    const list =
      isRecord(settings) && Array.isArray(settings.categories) ? settings.categories : [];
    return new Map(
      list.filter(isRecord).map((c) => [String(c.sourceId), c as NonNullable<Posting>]),
    );
  });
  const live = (c: CategoryRow): Posting => ({
    accountSourceId: c.account_source_id,
    isCogs: Boolean(c.is_cogs),
  });
  const postsTheSame = (c: CategoryRow) =>
    postingKey(live(c)) === postingKey(live(kept)) &&
    snapshots.every(
      (snap) => postingKey(snap.get(c.source_id)) === postingKey(snap.get(kept.source_id)),
    );

  const merged = new Map<string, string>();
  const skipped: string[] = [];
  for (const c of categories) {
    if (c.id === kept.id) continue;
    if (postsTheSame(c)) merged.set(c.source_id, kept.source_id);
    else skipped.push(c.source_id);
  }
  if (merged.size === 0)
    return { keptSourceId: kept.source_id, mergedSourceIds: [], skippedSourceIds: skipped };

  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  )
    .map((t) => t.name)
    .filter((name) => !SKIP_TABLES.has(name) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));

  for (const table of tables) {
    const columns = columnsOf(db, table);
    const jsonColumns = columns.filter((c) => JSON_COLUMNS.has(c));
    for (const [from, to] of merged) {
      if (columns.includes("category_source_id")) {
        db.prepare(
          `UPDATE "${table}" SET category_source_id = ?${
            columns.includes("category_name") ? ", category_name = ?" : ""
          } WHERE category_source_id = ?`,
        ).run(
          ...(columns.includes("category_name")
            ? [to, UNCATEGORIZED_CATEGORY_NAME, from]
            : [to, from]),
        );
      }
      for (const column of jsonColumns) {
        const rows = db
          .prepare(
            `SELECT rowid AS row_id, "${column}" AS value FROM "${table}" WHERE "${column}" LIKE ?`,
          )
          .all(`%${from}%`) as Array<{ row_id: number; value: unknown }>;
        const update = db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`);
        for (const row of rows) {
          const value = parse(row.value);
          // A bank line's own data is the bank's (Plaid has its own category_id): only the AI
          // category cached on it names one of ours.
          const target =
            table === "bank_transactions" ? (isRecord(value) ? value.aiCategory : null) : value;
          if (value !== null && repoint(target, merged))
            update.run(JSON.stringify(value), row.row_id);
        }
      }
    }
  }

  for (const [from, to] of merged) {
    // A Reconcile "Expense refund" names the category it lowers.
    db.prepare(
      "UPDATE bank_transaction_matches SET match_source_id = ? WHERE match_type = 'expense_refund' AND match_source_id = ?",
    ).run(to, from);
    // Subcategories move under the kept one; the merged one is deleted.
    db.prepare(
      "UPDATE expense_categories SET parent_source_id = ?, updated_at = ? WHERE parent_source_id = ?",
    ).run(to, now, from);
    db.prepare(
      "UPDATE expense_categories SET visibility_state = 1, updated_at = ? WHERE source_id = ?",
    ).run(now, from);
  }
  return {
    keptSourceId: kept.source_id,
    mergedSourceIds: [...merged.keys()],
    skippedSourceIds: skipped,
  };
}

/** Categories a FreshBooks import brought in (it records each one in source_records). */
export function importedFromFreshBooks(db: MigratableDatabase): (sourceId: string) => boolean {
  const ids = new Set(
    (
      db
        .prepare("SELECT source_id FROM source_records WHERE endpoint_id = 'expenseCategories'")
        .all() as Array<{ source_id: string }>
    ).map((r) => String(r.source_id)),
  );
  return (sourceId) => ids.has(sourceId);
}

/** True when more than one Uncategorized category is in use (nothing to merge otherwise). */
export function hasUncategorizedDuplicates(db: MigratableDatabase): boolean {
  const names = db
    .prepare(
      "SELECT category FROM expense_categories WHERE COALESCE(visibility_state, 0) != 1 AND LOWER(TRIM(category)) LIKE 'uncategori%'",
    )
    .all() as Array<{ category: string | null }>;
  return names.filter((r) => UNCATEGORIZED.test((r.category ?? "").trim())).length > 1;
}
