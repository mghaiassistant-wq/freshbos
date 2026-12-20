// Regression tests for #362 (reported by tommyent): Other Income edits that changed the books.
// Each test follows one of the issue's reproduction steps, with fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { bankConnections, bankTransactions } from "../db/schema";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Example Trading", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function call(method: string, path: string, body?: unknown) {
  return app.request(method, "/api/" + path, body);
}
async function api(method: string, path: string, body?: unknown) {
  const r = await call(method, path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}

const base = {
  sourceName: "Example Shop",
  categoryName: "Royalties",
  paymentType: "Bank Transfer",
  amount: "100.00",
  currencyCode: "USD",
  date: "2026-03-15",
};
const add = (body: Record<string, unknown> = {}) =>
  api("POST", "resources/otherIncomes", { ...base, ...body }) as Promise<{ sourceId: string }>;
const edit = (id: string, body: Record<string, unknown>) =>
  call("PUT", `resources/otherIncomes/${id}`, body);

const range = (currency = "USD") => ({
  currency,
  start: "2026-01-01",
  end: "2026-12-31",
  asOf: "2026-12-31",
});
function plOtherIncome(currency = "USD", method = "accrual") {
  const row = runReport(app.db, "profit-loss", { ...range(currency), method }).rows.find(
    (r) => r.label === "Other Income",
  );
  return Number(row?.cells.at(-1) ?? 0);
}
function salesTax() {
  const row = runReport(app.db, "tax-summary", range()).rows.find((r) => r.label === "Sales Tax");
  return row ? { taxable: Number(row.cells[1]), tax: Number(row.cells[2]) } : null;
}
function trialBalance(prefix: string) {
  return runReport(app.db, "trial-balance", range())
    .rows.filter((r) => r.label.startsWith(prefix))
    .map((r) => r.label);
}

describe("#362 Other Income edits", () => {
  it("1. a currency change is saved, and moves the entry between currency reports", async () => {
    const { sourceId } = await add();
    const r = await edit(sourceId, { ...base, currencyCode: "EUR" });
    expect(r.status).toBe(200);
    expect(r.json.data.currencyCode).toBe("EUR");
    expect(plOtherIncome("USD")).toBe(0);
    expect(plOtherIncome("EUR")).toBe(100);
  });

  it("1. an amount edit updates the stored raw record too", async () => {
    const { sourceId } = await add();
    const r = await edit(sourceId, { amount: "120.00" });
    expect(r.json.data.rawJson.amount).toEqual({ amount: "120.00", code: "USD" });
  });

  it("1. a bad currency is refused", async () => {
    const { sourceId } = await add();
    expect((await edit(sourceId, { currencyCode: "" })).status).toBe(400);
    expect((await edit(sourceId, { currencyCode: "EURO" })).status).toBe(400);
  });

  it("2. an amount edit on a taxed entry asks for the tax, and saves the one it's given", async () => {
    const tax = [{ name: "Sales Tax", percent: "10", amount: "10.00" }];
    const { sourceId } = await add({ amount: "110.00", taxes: tax });
    expect(salesTax()).toEqual({ taxable: 100, tax: 10 });

    // Without taxes, the old $10 would stay on a $5 entry (Other Income −$5): refused.
    const refused = await edit(sourceId, { amount: "5.00" });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/sales tax/i);
    expect(plOtherIncome()).toBe(100);

    // With the new tax it saves, and the reports follow.
    const ok = await edit(sourceId, {
      amount: "55.00",
      taxes: [{ name: "Sales Tax", percent: "10", amount: "5.00" }],
    });
    expect(ok.status).toBe(200);
    expect(plOtherIncome()).toBe(50);
    expect(plOtherIncome("USD", "cash")).toBe(50);
    expect(salesTax()).toEqual({ taxable: 50, tax: 5 });

    // An empty list removes the tax.
    expect((await edit(sourceId, { amount: "5.00", taxes: [] })).status).toBe(200);
    expect(plOtherIncome()).toBe(5);
    expect(salesTax()).toBeNull();
  });

  it("2. tax larger than the amount is refused", async () => {
    const r = await call("POST", "resources/otherIncomes", {
      ...base,
      amount: "5.00",
      taxes: [{ name: "Sales Tax", amount: "10.00" }],
    });
    expect(r.status).toBe(400);
    const { sourceId } = await add();
    expect((await edit(sourceId, { taxes: [{ name: "Sales Tax", amount: "150" }] })).status).toBe(
      400,
    );
  });

  it("2. Duplicate keeps the sales tax", async () => {
    const tax = [{ name: "Sales Tax", percent: "10", amount: "10.00" }];
    const { sourceId } = await add({ amount: "110.00", taxes: tax });
    await api("POST", `resources/otherIncomes/${sourceId}/actions/duplicate`, {});
    expect(plOtherIncome()).toBe(200);
    expect(salesTax()).toEqual({ taxable: 200, tax: 20 });
  });

  it("3. a save that doesn't name a category keeps it, and the list row has the category", async () => {
    const { sourceId } = await add({ categoryName: "In-Person Sales" });
    const list = (await api("GET", "resources/otherIncomes")) as Array<Record<string, unknown>>;
    expect(list.find((r) => r.sourceId === sourceId)?.categoryName).toBe("In-Person Sales");
    await edit(sourceId, { note: "Fixed a note" });
    expect(trialBalance("Other Income")).toEqual(["Other Income (4900) — In-Person Sales"]);
  });

  it("4. clearing the date is refused, so the entry stays in the reports", async () => {
    const { sourceId } = await add();
    const r = await edit(sourceId, { date: "" });
    expect(r.status).toBe(400);
    expect((await edit(sourceId, { date: "15/03/2026" })).status).toBe(400);
    expect(plOtherIncome()).toBe(100);
    expect(trialBalance("Other Income")).toHaveLength(1);
  });

  it("5. deleting an income matched to a bank line unmatches the line", async () => {
    app.db
      .insert(bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        accountType: "checking",
        currencyCode: "USD",
        status: "manual",
        rawJson: {},
      })
      .run();
    app.db
      .insert(bankTransactions)
      .values({
        sourceId: "tx-in",
        bankConnectionSourceId: "acct-1",
        date: "2026-03-15",
        merchant: "Example Shop",
        description: "",
        amount: "-100.00",
        currencyCode: "USD",
        status: "unmatched",
        rawJson: {},
      })
      .run();
    const { sourceId } = await add();
    await api("POST", "banking/transactions/tx-in/match", {
      type: "other_income",
      sourceId,
    });
    expect((await call("DELETE", `resources/otherIncomes/${sourceId}`)).status).toBe(200);
    const tx = app.db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, "tx-in"))
      .get();
    expect(tx?.status).toBe("unmatched");
    // The deposit can be recorded again.
    const created = await call("POST", "banking/transactions/tx-in/create-income", {});
    expect(created.status).toBe(201);
  });

  it("6. a stale save is refused, and a deleted entry can't be edited", async () => {
    const { sourceId } = await add();
    const opened = (await call("GET", `resources/otherIncomes/${sourceId}`)).json.version;
    expect(opened).toBeTruthy();
    expect((await edit(sourceId, { amount: "120.00" })).status).toBe(200);
    const stale = await edit(sourceId, { amount: "100.00", expectedVersion: opened });
    expect(stale.status).toBe(409);
    expect(plOtherIncome()).toBe(120);

    await api("DELETE", `resources/otherIncomes/${sourceId}`);
    const r = await edit(sourceId, { amount: "50.00" });
    expect(r.status).toBe(409);
    // Restore still works.
    await api("POST", `resources/otherIncomes/${sourceId}/actions/restore`, {});
    expect(plOtherIncome()).toBe(120);
  });
});

describe("#362 FreshBooks parity", () => {
  async function client(organization: string) {
    return (await api("POST", "resources/clients", {
      organization,
      email: "jane@example.com",
    })) as { sourceId: string };
  }
  function collected(paymentFor?: string) {
    return runReport(app.db, "payments-collected", { ...range(), paymentFor });
  }
  const total = (r: ReturnType<typeof runReport>) =>
    Number(r.summaryCards?.find((c) => c.label === "Total Collected")?.value);

  it("12. Payments Collected lists other income, with a Payment For filter", async () => {
    const acme = await client("Acme Inc.");
    const inv = (await api("POST", "resources/invoices", {
      clientSourceId: acme.sourceId,
      createDate: "2026-03-01",
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 50 }],
    })) as { sourceId: string };
    await api("POST", "resources/payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: acme.sourceId,
      amount: "50.00",
      date: "2026-03-02",
    });
    await add({ note: "Market stall" });

    const all = collected();
    expect(total(all)).toBe(150);
    expect(all.columns.map((c) => c.label)).toContain("Payment For");
    const income = all.rows.find((r) => r.cells[1] === "Other Income");
    expect(income?.cells).toEqual([
      "Example Shop",
      "Other Income",
      "—",
      "Bank Transfer",
      "Market stall",
      100,
    ]);
    expect(total(collected("other-income"))).toBe(100);
    expect(total(collected("invoice"))).toBe(50);
  });

  it("10. other income can be assigned to a client, and counts as theirs in Revenue by Client", async () => {
    const acme = await client("Acme Inc.");
    const { sourceId } = await add({ clientSourceId: acme.sourceId });
    const rev = runReport(app.db, "revenue-by-client", range());
    expect(rev.rows.find((r) => r.label === "Acme Inc.")?.cells.at(-1)).toBe(100);
    expect(rev.rows.some((r) => r.label.startsWith("Other Income (not billed"))).toBe(false);
    expect(collected().rows[0].cells[0]).toBe("Acme Inc.");

    // Cleared again, it is "not billed to a client".
    await edit(sourceId, { clientSourceId: null });
    const after = runReport(app.db, "revenue-by-client", range());
    expect(after.rows.some((r) => r.label.startsWith("Other Income (not billed"))).toBe(true);

    // An unknown client is refused.
    expect((await edit(sourceId, { clientSourceId: "999" })).status).toBe(400);
  });

  it("11. an archived entry stays in the books; a deleted one can be restored", async () => {
    const { sourceId } = await add();
    expect((await edit(sourceId, { visibilityState: 2 })).status).toBe(200);
    expect(plOtherIncome()).toBe(100);
    await api("DELETE", `resources/otherIncomes/${sourceId}`);
    expect(plOtherIncome()).toBe(0);
    const deleted = (await api(
      "GET",
      "resources/otherIncomes?includeArchived=true&includeDeleted=true",
    )) as Array<{ sourceId: string; visibilityState: number }>;
    expect(deleted.find((r) => r.sourceId === sourceId)?.visibilityState).toBe(1);
    expect((await edit(sourceId, { visibilityState: 0 })).status).toBe(200);
    expect(plOtherIncome()).toBe(100);
  });
});
