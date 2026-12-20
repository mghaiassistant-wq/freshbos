// Migration 45 (#466): other-income categories imported as FreshBooks keys read as FreshBooks'
// labels; rows made or renamed in Freshbos keep their names.
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vite-plus/test";
import { migrateDatabase, MIGRATIONS } from "./migrations";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

const relabel = MIGRATIONS.find((m) => m.name === "relabel_imported_other_income_categories")!;

function income(db: Database.Database, sourceId: string, category: string | null) {
  db.prepare(
    `INSERT INTO other_incomes (source_id, category_name, amount, currency_code, raw_json)
     VALUES (?, ?, '10.00', 'USD', ?)`,
  ).run(sourceId, category, JSON.stringify({ incomeid: sourceId, category_name: category }));
}

function imported(db: Database.Database, sourceId: string, category: string | null) {
  db.prepare(
    `INSERT OR IGNORE INTO source_exports (id, created_at, manifest_json) VALUES ('e1', '2026-01-01', '{}')`,
  ).run();
  db.prepare(
    `INSERT INTO source_records (id, export_id, endpoint_id, source_id, raw_json, imported_at)
     VALUES (?, 'e1', 'otherIncomes', ?, ?, '2026-01-01')`,
  ).run(`otherIncomes:${sourceId}`, sourceId, JSON.stringify({ category_name: category }));
}

it("relabels imported keys and leaves rows made or renamed in Freshbos alone", () => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  income(sqlite, "1", "online_sales");
  imported(sqlite, "1", "online_sales");
  income(sqlite, "2", "in_person_sales");
  imported(sqlite, "2", "in_person_sales");
  income(sqlite, "3", "rentals");
  imported(sqlite, "3", "rentals");
  // Made in Freshbos with a key-like name: no source record.
  income(sqlite, "4", "online_sales");
  // Imported, then renamed in Freshbos.
  income(sqlite, "5", "Shop Sales");
  imported(sqlite, "5", "online_sales");
  // Imported with an unknown key, and with no category.
  income(sqlite, "6", "gift_cards");
  imported(sqlite, "6", "gift_cards");
  income(sqlite, "7", null);
  imported(sqlite, "7", null);

  relabel.up(sqlite);
  relabel.up(sqlite); // safe to re-run

  const names = sqlite
    .prepare("SELECT source_id, category_name FROM other_incomes ORDER BY source_id")
    .all() as Array<{ source_id: string; category_name: string | null }>;
  expect(Object.fromEntries(names.map((r) => [r.source_id, r.category_name]))).toEqual({
    "1": "Online Sales",
    "2": "In-Person Sales",
    "3": "Rental Income",
    "4": "online_sales",
    "5": "Shop Sales",
    "6": "gift_cards",
    "7": null,
  });
  // The FreshBooks record is history: unchanged.
  const raw = sqlite.prepare("SELECT raw_json FROM source_records WHERE source_id = '1'").get() as {
    raw_json: string;
  };
  expect(JSON.parse(raw.raw_json).category_name).toBe("online_sales");
});
