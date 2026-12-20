// Duplicate expense detection in the books (#301): the check before saving, the Expenses page's
// groups, emailed receipts waiting for review and bank lines.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parseAndImportBankStatement } from "../services/banking-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Rec = Record<string, any>;

async function owner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  const app = t;
  const expense = async (body: Rec): Promise<string> => {
    const r = await app.request("POST", "/api/expenses", { currencyCode: "USD", ...body });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return String(r.json.data.sourceId);
  };
  const check = async (body: Rec): Promise<Rec[]> => {
    const r = await app.request("POST", "/api/expenses/duplicates/check", {
      currencyCode: "USD",
      ...body,
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json.data;
  };
  // A stored file with this content hash (what /api/files/upload records).
  let files = 0;
  const upload = async (sha256: string) => {
    const id = `local-file:${++files}`;
    app.sqlite
      .prepare(
        "INSERT INTO files (source_id, original_filename, media_type, sha256, storage_status, raw_json) VALUES (?, 'receipt.png', 'image/png', ?, 'stored', '{}')",
      )
      .run(id, sha256);
    return id;
  };
  return { app, expense, check, upload };
}

describe("the check before saving an expense", () => {
  it("finds a near-duplicate: same amount, two days apart, the merchant written another way", async () => {
    const { expense, check } = await owner();
    const id = await expense({ vendor: "Amazon", amount: "42.50", date: "2027-03-01" });
    await expense({ vendor: "Amazon", amount: "42.51", date: "2027-03-01" });
    await expense({ vendor: "Initech", amount: "42.50", date: "2027-03-03" });
    const hits = await check({
      vendor: "AMZN Mktp US*2K4AB1",
      amount: "42.50",
      date: "2027-03-03",
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      sourceId: id,
      kind: "expense",
      vendor: "Amazon",
      amount: "42.50",
      date: "2027-03-01",
      fromBank: false,
    });
    expect(hits[0].reasons).toEqual(["Same amount", "2 days apart", "Same merchant"]);
    // Editing that expense: it isn't its own duplicate.
    expect(
      await check({ vendor: "Amazon", amount: "42.50", date: "2027-03-01", excludeSourceId: id }),
    ).toEqual([]);
  });

  it("compares the total the expense would be saved with (tax added on top)", async () => {
    const { expense, check } = await owner();
    await expense({ vendor: "Acme Inc.", amount: "113.00", date: "2027-03-01" });
    const hits = await check({
      vendor: "Acme Inc.",
      amount: "100.00",
      taxName1: "HST",
      taxPercent1: "13",
      taxInclusive: false,
      date: "2027-03-01",
    });
    expect(hits).toHaveLength(1);
  });

  it("finds the same receipt file uploaded twice, whatever was typed", async () => {
    const { expense, check, upload } = await owner();
    const first = await upload("aaa");
    const id = await expense({
      vendor: "Acme Inc.",
      amount: "10.00",
      date: "2027-01-01",
      receiptFileSourceId: first,
    });
    const again = await upload("aaa");
    const hits = await check({
      vendor: "Somewhere else",
      amount: "99.00",
      date: "2027-06-01",
      receiptFileSourceId: again,
    });
    expect(hits.map((h) => [h.sourceId, h.score, h.reasons])).toEqual([
      [id, 100, ["The same receipt file is attached"]],
    ]);
    expect(
      await check({ vendor: "X", amount: "99.00", receiptFileSourceId: await upload("bbb") }),
    ).toEqual([]);
  });

  it("follows the business's sensitivity, and can be turned off", async () => {
    const { app, expense, check } = await owner();
    await expense({ vendor: "Acme", amount: "20.00", date: "2027-03-01" });
    const later = { vendor: "Acme", amount: "20.00", date: "2027-03-06" };
    expect(await check(later)).toHaveLength(0); // 5 days: past balanced's 3
    writeSettingsSection(app.db, "expenseDuplicates", { sensitivity: "loose" });
    expect(await check(later)).toHaveLength(1);
    writeSettingsSection(app.db, "expenseDuplicates", { sensitivity: "off" });
    expect(await check({ ...later, date: "2027-03-01" })).toHaveLength(0);
  });
});

describe("the Expenses page's duplicate groups", () => {
  it("groups near-duplicates with a score and reasons, and leaves out reviewed groups", async () => {
    const { app, expense } = await owner();
    const a = await expense({ vendor: "Amazon.com", amount: "42.50", date: "2027-03-01" });
    const b = await expense({ vendor: "AMZN Mktp US", amount: "42.50", date: "2027-03-02" });
    await expense({ vendor: "Globex", amount: "42.50", date: "2027-03-02" });
    const res = await app.request("GET", "/api/expenses/duplicates");
    expect(res.json.count).toBe(1);
    const [g] = res.json.data;
    expect(g.signature).toBe([a, b].sort().join(","));
    expect(g.reasons).toEqual(["Same amount", "1 day apart", "Same merchant"]);
    expect(g.expenses.map((e: Rec) => e.source_id).sort()).toEqual([a, b].sort());
    writeSettingsSection(app.db, "expenseDuplicates", { ignoredGroups: [g.signature] });
    expect((await app.request("GET", "/api/expenses/duplicates")).json.count).toBe(0);
  });
});

describe("emailed receipts waiting for review", () => {
  it("say which expense they look like", async () => {
    const { app, expense } = await owner();
    const id = await expense({ vendor: "Acme Inc.", amount: "18.40", date: "2027-02-10" });
    const staff = (app.sqlite.prepare("SELECT source_id FROM users LIMIT 1").get() as Rec)
      .source_id;
    app.sqlite
      .prepare(
        `INSERT INTO expense_drafts (source_id, staff_source_id, file_source_id, fields_json, review_json, created_at)
         VALUES ('expense-draft:1', ?, NULL, ?, '{}', '2027-02-11T00:00:00Z')`,
      )
      .run(
        staff,
        JSON.stringify({
          vendor: "ACME INC",
          amount: "18.40",
          date: "2027-02-10",
          currencyCode: "USD",
        }),
      );
    const drafts = (await app.request("GET", "/api/expenses/drafts")).json.data as Rec[];
    expect(drafts[0].duplicates).toHaveLength(1);
    expect(drafts[0].duplicates[0]).toMatchObject({ sourceId: id, kind: "expense" });
    // And the check while reviewing it doesn't flag the draft itself.
    const r = await app.request("POST", "/api/expenses/duplicates/check", {
      vendor: "ACME INC",
      amount: "18.40",
      date: "2027-02-10",
      currencyCode: "USD",
      draftSourceId: "expense-draft:1",
    });
    expect(r.json.data.map((h: Rec) => h.kind)).toEqual(["expense"]);
  });
});

describe("a bank line for an expense already entered by hand", () => {
  it("is held with a Match suggestion instead of becoming a second expense", async () => {
    const { app, expense } = await owner();
    const manual = await expense({ vendor: "Paper Store", amount: "19.00", date: "2027-03-01" });
    app.sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')`,
      )
      .run();
    const result = parseAndImportBankStatement(app.db, {
      content: [
        "Date,Description,Amount",
        "2027-03-02,PAPER STORE #0042,-19.00",
        "2027-03-02,Coffee Shop,-4.75",
      ].join("\n"),
      filename: "s.csv",
      bankConnectionSourceId: "bank-1",
      autoConvertExpenses: true,
    });
    expect(result.importedTransactionsCount).toBe(2);
    expect(result.createdExpensesCount).toBe(1);
    const held = app.sqlite
      .prepare(
        "SELECT status, matched_expense_source_id AS matched, raw_json FROM bank_transactions WHERE description LIKE 'PAPER%'",
      )
      .get() as Rec;
    const raw = JSON.parse(held.raw_json);
    expect([held.status, held.matched]).toEqual(["unmatched", null]);
    expect(raw).toMatchObject({
      reviewReason: "possible duplicate",
      suggestedExpenseSourceId: manual,
      suggestedExpense: { vendor: "Paper Store", amount: "19.00", date: "2027-03-01" },
    });
    // The bank check before "Create expense" offers it too.
    const r = await app.request("POST", "/api/expenses/duplicates/check", {
      vendor: "PAPER STORE #0042",
      amount: "19.00",
      date: "2027-03-02",
      currencyCode: "USD",
      onlyUnmatchedManual: true,
    });
    expect(r.json.data.map((h: Rec) => h.sourceId)).toEqual([manual]);
  });
});

describe("the duplicate check for an import (#338)", () => {
  const batch = async (app: NonNullable<typeof t>, rows: Rec[]) => {
    const r = await app.request("POST", "/api/expenses/duplicates/batch", { rows });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json as { data: Array<{ index: number; matches: Rec[] }>; sensitivity: string };
  };

  it("checks every row against the books in one request", async () => {
    const { app, expense } = await owner();
    const amazon = await expense({ vendor: "Amazon", amount: "42.50", date: "2027-03-01" });
    const acme = await expense({ vendor: "Acme Inc.", amount: "10.00", date: "2027-05-10" });
    await expense({ vendor: "Acme Inc.", amount: "10.00", date: "2027-06-30" });
    const res = await batch(app, [
      { vendor: "AMZN Mktp US*2K4AB1", amount: "42.50", date: "2027-03-02", currencyCode: "USD" },
      { vendor: "Acme Inc.", amount: 10, date: "2027-05-10", currencyCode: "USD" },
      { vendor: "Initech", amount: "42.50", date: "2027-03-01", currencyCode: "USD" },
      { vendor: "Acme Inc.", amount: "10.00", date: "2027-05-10", currencyCode: "EUR" },
      { vendor: "Acme Inc.", amount: "10.01", date: "2027-05-10", currencyCode: "USD" },
    ]);
    expect(res.sensitivity).toBe("balanced");
    expect(res.data.map((d) => d.index)).toEqual([0, 1, 2, 3, 4]);
    expect(res.data[0].matches.map((m) => m.sourceId)).toEqual([amazon]);
    expect(res.data[0].matches[0].reasons).toEqual(["Same amount", "1 day apart", "Same merchant"]);
    expect(res.data[1].matches).toHaveLength(1);
    expect(res.data[1].matches[0]).toMatchObject({ sourceId: acme, score: 100, kind: "expense" });
    expect(res.data[2].matches).toEqual([]); // a different merchant
    expect(res.data[3].matches).toEqual([]); // another currency
    expect(res.data[4].matches).toEqual([]); // another amount
  });

  it("uses a fixed number of SQL parameters for a 500-row file", async () => {
    const { app, expense } = await owner();
    const id = await expense({ vendor: "Acme Inc.", amount: "5.00", date: "2027-01-01" });
    const rows = Array.from({ length: 500 }, (_, i) => ({
      vendor: "Acme Inc.",
      amount: i === 499 ? "5.00" : String(100 + i),
      date: i === 499 ? "2027-01-01" : `2027-${String((i % 12) + 1).padStart(2, "0")}-15`,
      currencyCode: "USD",
    }));
    const res = await batch(app, rows);
    expect(res.data).toHaveLength(500);
    expect(res.data[499].matches.map((m) => m.sourceId)).toEqual([id]);
    const tooMany = await app.request("POST", "/api/expenses/duplicates/batch", {
      rows: [...rows, rows[0]],
    });
    expect(tooMany.status).toBe(400);
  });

  it("finds receipts emailed in and waiting for review", async () => {
    const { app } = await owner();
    const staff = (app.sqlite.prepare("SELECT source_id FROM users LIMIT 1").get() as Rec)
      .source_id;
    app.sqlite
      .prepare(
        `INSERT INTO expense_drafts (source_id, staff_source_id, file_source_id, fields_json, review_json, created_at)
         VALUES ('draft-1', ?, NULL, ?, '{}', '2027-03-01T00:00:00Z')`,
      )
      .run(
        staff,
        JSON.stringify({
          vendor: "Acme Inc.",
          amount: 12,
          date: "2027-03-01",
          currencyCode: "USD",
        }),
      );
    const res = await batch(app, [
      { vendor: "Acme Inc.", amount: "12.00", date: "2027-03-01", currencyCode: "USD" },
    ]);
    expect(res.data[0].matches[0]).toMatchObject({ sourceId: "draft-1", kind: "draft" });
  });

  it("checks nothing when duplicate detection is off", async () => {
    const { app, expense } = await owner();
    await expense({ vendor: "Acme Inc.", amount: "5.00", date: "2027-01-01" });
    writeSettingsSection(app.db, "expenseDuplicates", { sensitivity: "off" });
    const res = await batch(app, [
      { vendor: "Acme Inc.", amount: "5.00", date: "2027-01-01", currencyCode: "USD" },
    ]);
    expect(res).toEqual({ data: [{ index: 0, matches: [] }], sensitivity: "off" });
  });
});
