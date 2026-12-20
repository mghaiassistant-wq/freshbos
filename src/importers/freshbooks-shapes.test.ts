/**
 * FreshBooks API shapes the importer must read correctly (https://www.freshbooks.com/api). Each case
 * was a bug found by importing the fake business in src/server/freshbooks/fake-freshbooks.ts.
 */
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { parsePage } from "../server/freshbooks/client";
import { allFreshBooksEndpoints } from "../shared/freshbooks-endpoints";
import { refOrNull, sourceId } from "./context";
import type { ImportContext } from "./context";
import { normalizeEstimateStatus, normalizeInvoiceStatus } from "./index";
import { importRecordBatch, recordSourceExport } from "./records";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function ctx(): ImportContext {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  recordSourceExport(sqlite as unknown as ImportContext["sqlite"], {
    id: "x",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    sqlite: sqlite as unknown as ImportContext["sqlite"],
    importedAt: "2026-01-01T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

const endpoint = (id: string) => allFreshBooksEndpoints.find((e) => e.id === id)!;
const list = (key: string, items: unknown[]) => ({
  response: { result: { [key]: items, page: 1, pages: 1, per_page: 100, total: items.length } },
});

describe("list keys", () => {
  it("reads bill payments, bill vendors and other income under the keys FreshBooks uses", () => {
    expect(parsePage(endpoint("billPayments"), list("bill_payments", [{ id: 1 }])).data).toEqual([
      { id: 1 },
    ]);
    expect(
      parsePage(endpoint("billVendors"), list("bill_vendors", [{ vendorid: 2 }])).data,
    ).toEqual([{ vendorid: 2 }]);
    expect(
      parsePage(endpoint("otherIncomes"), list("other_income", [{ incomeid: 3 }])).data,
    ).toEqual([{ incomeid: 3 }]);
    // The older keys still work.
    expect(parsePage(endpoint("billPayments"), list("billPayments", [{ id: 1 }])).data).toEqual([
      { id: 1 },
    ]);
  });
});

describe("ids", () => {
  it("uses other income's incomeid, not the userid of who entered it", () => {
    expect(sourceId({ incomeid: 1501, userid: 1 })).toBe("1501");
    expect(sourceId({ id: 7, userid: 7 })).toBe("7");
  });

  it("treats FreshBooks' 0 as no reference", () => {
    expect(refOrNull(0)).toBeNull();
    expect(refOrNull("0")).toBeNull();
    expect(refOrNull("")).toBeNull();
    expect(refOrNull(6101)).toBe("6101");
  });
});

describe("statuses", () => {
  it("maps FreshBooks invoice v3_status and numeric statuses onto Freshbos' statuses", () => {
    const s = (raw: Record<string, unknown>) => normalizeInvoiceStatus(raw);
    expect(s({ v3_status: "autopaid" })).toBe("paid");
    expect(s({ v3_status: "auto-paid" })).toBe("paid");
    expect(s({ v3_status: "deposit-paid" })).toBe("partial");
    expect(s({ v3_status: "deposit-partial" })).toBe("partial");
    expect(s({ v3_status: "created" })).toBe("draft");
    expect(s({ status: 5 })).toBe("paid");
    expect(s({ status: 8 })).toBe("partial");
    expect(s({ v3_status: "overdue" })).toBe("overdue");
  });

  it("maps estimate statuses: 4 is Replied, 5 Accepted, 6 Invoiced", () => {
    const s = (raw: Record<string, unknown>) => normalizeEstimateStatus(raw);
    expect(s({ status: 4, ui_status: "replied" })).toBe("viewed");
    expect(s({ status: 4 })).toBe("viewed");
    expect(s({ status: 5 })).toBe("accepted");
    expect(s({ status: 6 })).toBe("invoiced");
    expect(s({ ui_status: "created" })).toBe("draft");
    expect(s({ accepted: true, status: 2 })).toBe("accepted");
  });
});

describe("starter expense categories", () => {
  function seed(c: ImportContext) {
    const insert = c.sqlite.prepare(
      "INSERT INTO expense_categories (source_id, category, is_cogs, raw_json) VALUES (?, ?, 0, '{}')",
    );
    insert.run("1", "Advertising & Marketing");
    insert.run("2", "Meals & Entertainment");
    insert.run("3", "Travel");
    insert.run("4", "My own category");
    // An expense made in Freshbos before the import, in a starter category.
    c.sqlite
      .prepare(
        "INSERT INTO expenses (source_id, category_source_id, amount, currency_code, date, raw_json) VALUES ('900', '2', '10.00', 'USD', '2025-01-01', '{}')",
      )
      .run();
  }
  const rows = () =>
    sqlite!.prepare("SELECT source_id, category FROM expense_categories ORDER BY category").all();

  it("folds a starter category into FreshBooks' category of the same name, and moves a starter off a FreshBooks id", () => {
    const c = ctx();
    seed(c);
    const result = importRecordBatch(c, { exportId: "x", mode: "merge" }, "expenseCategories", [
      { id: 5003, categoryid: 5003, category: "Meals and Entertainment", vis_state: 0 },
      // FreshBooks' category 3 is not Travel: the starter Travel moves to a free id.
      { id: 3, categoryid: 3, category: "Hosting", vis_state: 0 },
      // A category the owner made is a real clash, still reported.
      { id: 4, categoryid: 4, category: "Rent", vis_state: 0 },
    ]);
    expect(result).toMatchObject({ imported: 2, conflicts: ["4"] });
    expect(rows()).toEqual([
      { source_id: "1", category: "Advertising & Marketing" },
      { source_id: "3", category: "Hosting" },
      { source_id: "5003", category: "Meals and Entertainment" },
      { source_id: "4", category: "My own category" },
      { source_id: "5004", category: "Travel" },
    ]);
    // The expense that used the starter category now uses FreshBooks' one.
    expect(
      sqlite!.prepare("SELECT category_source_id AS c FROM expenses WHERE source_id = '900'").get(),
    ).toEqual({ c: "5003" });
  });
});

describe("a record that can't be saved", () => {
  it("imports the rest of the batch and reports it", () => {
    const c = ctx();
    c.sqlite
      .prepare(
        `CREATE TRIGGER fail_one BEFORE INSERT ON clients WHEN NEW.source_id = '2'
         BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`,
      )
      .run();
    const result = importRecordBatch(c, { exportId: "x", mode: "merge" }, "clients", [
      { id: 1, organization: "Acme Inc." },
      { id: 2, organization: "Globex Corp" },
      { id: 3, organization: "Initech LLC" },
    ]);
    expect(result).toMatchObject({
      imported: 2,
      failed: [{ id: "2", message: "disk on fire" }],
    });
    expect(sqlite!.prepare("SELECT source_id FROM clients ORDER BY source_id").all()).toEqual([
      { source_id: "1" },
      { source_id: "3" },
    ]);
    // Nothing half-written for the failed one.
    expect(
      sqlite!.prepare("SELECT 1 FROM source_records WHERE source_id = '2'").get(),
    ).toBeUndefined();
  });
});
