// #437: a second (compound) tax on other income, and restoring a deleted other income or payment
// matches it back to its bank line. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { bankConnections, bankTransactionMatches, bankTransactions } from "../db/schema";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Example Trading", country: "CA", currency: "CAD", timezone: "UTC" },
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
  categoryName: "Online Sales",
  paymentType: "Bank Transfer",
  amount: "100.00",
  currencyCode: "CAD",
  date: "2026-03-15",
};
const add = (body: Record<string, unknown> = {}) =>
  api("POST", "resources/otherIncomes", { ...base, ...body }) as Promise<{ sourceId: string }>;

function bankLine(sourceId: string, amount = "-100.00") {
  if (!app.db.select().from(bankConnections).where(eq(bankConnections.sourceId, "acct-1")).get())
    app.db
      .insert(bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        accountType: "checking",
        currencyCode: "CAD",
        status: "manual",
        rawJson: {},
      })
      .run();
  app.db
    .insert(bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId: "acct-1",
      date: "2026-03-15",
      merchant: "Example Shop",
      description: "",
      amount,
      currencyCode: "CAD",
      status: "unmatched",
      rawJson: {},
    })
    .run();
}
const line = (id: string) =>
  app.db.select().from(bankTransactions).where(eq(bankTransactions.sourceId, id)).get();
const matchOf = (id: string) =>
  app.db
    .select()
    .from(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, id))
    .get();

describe("#437 restoring re-matches the bank line", () => {
  it("restoring a deleted other income matches its bank line again", async () => {
    bankLine("tx-in");
    const { sourceId } = await add();
    await api("POST", "banking/transactions/tx-in/match", { type: "other_income", sourceId });
    await api("DELETE", `resources/otherIncomes/${sourceId}`);
    expect(line("tx-in")?.status).toBe("unmatched");
    expect(matchOf("tx-in")).toBeUndefined();

    await api("POST", `resources/otherIncomes/${sourceId}/actions/restore`, {});
    expect(line("tx-in")?.status).toBe("matched");
    expect(matchOf("tx-in")).toMatchObject({ matchType: "other_income", matchSourceId: sourceId });
    expect((line("tx-in")!.rawJson as Record<string, unknown>).deletedMatch).toBeUndefined();
  });

  it("leaves the line alone when it was matched to something else meanwhile", async () => {
    bankLine("tx-in");
    const first = await add();
    const second = await add({ sourceName: "Example Market" });
    await api("POST", "banking/transactions/tx-in/match", {
      type: "other_income",
      sourceId: first.sourceId,
    });
    await api("DELETE", `resources/otherIncomes/${first.sourceId}`);
    await api("POST", "banking/transactions/tx-in/match", {
      type: "other_income",
      sourceId: second.sourceId,
    });

    await api("POST", `resources/otherIncomes/${first.sourceId}/actions/restore`, {});
    expect(matchOf("tx-in")).toMatchObject({ matchSourceId: second.sourceId });
  });

  it("restoring a deleted payment matches its bank line again", async () => {
    bankLine("tx-pay", "-50.00");
    const client = (await api("POST", "resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })) as { sourceId: string };
    const inv = (await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      createDate: "2026-03-01",
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: 50 }],
    })) as { sourceId: string };
    const pay = (await api("POST", "resources/payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: client.sourceId,
      amount: "50.00",
      date: "2026-03-15",
    })) as { sourceId: string };
    await api("POST", "banking/transactions/tx-pay/match", {
      type: "payment",
      sourceId: pay.sourceId,
    });
    await api("DELETE", `resources/payments/${pay.sourceId}`);
    expect(line("tx-pay")?.status).toBe("unmatched");

    await api("POST", `resources/payments/${pay.sourceId}/actions/restore`, {});
    expect(line("tx-pay")?.status).toBe("matched");
    expect(matchOf("tx-pay")).toMatchObject({ matchType: "payment", matchSourceId: pay.sourceId });
  });
});

describe("#437 second tax", () => {
  function taxRow(label: string) {
    const row = runReport(app.db, "tax-summary", {
      currency: "CAD",
      start: "2026-01-01",
      end: "2026-12-31",
    }).rows.find((r) => r.label === label);
    return row ? { taxable: Number(row.cells[1]), tax: Number(row.cells[2]) } : null;
  }

  it("keeps two taxes, and a compound second tax is charged on the amount plus the first", async () => {
    await api("POST", "resources/taxes", { name: "GST", amount: "5" });
    await api("POST", "resources/taxes", { name: "QST", amount: "9", compound: true });
    const { sourceId } = await add({
      amount: "114.45",
      taxes: [
        { name: "GST", percent: "5", amount: "5.00" },
        { name: "QST", percent: "9", amount: "9.45" },
      ],
    });
    const saved = (await api("GET", `resources/otherIncomes/${sourceId}`)) as {
      taxesJson: Array<{ name: string; amount: string }>;
    };
    expect(saved.taxesJson.map((t) => [t.name, t.amount])).toEqual([
      ["GST", "5.00"],
      ["QST", "9.45"],
    ]);
    expect(taxRow("GST")).toEqual({ taxable: 100, tax: 5 });
    expect(taxRow("QST")).toEqual({ taxable: 105, tax: 9.45 });
  });

  it("works out the compound base when the compound tax is listed first", async () => {
    await api("POST", "resources/taxes", { name: "GST", amount: "5" });
    await api("POST", "resources/taxes", { name: "QST", amount: "9", compound: true });
    await add({
      amount: "114.45",
      taxes: [
        { name: "QST", percent: "9", amount: "9.45" },
        { name: "GST", percent: "5", amount: "5.00" },
      ],
    });
    expect(taxRow("GST")).toEqual({ taxable: 100, tax: 5 });
    expect(taxRow("QST")).toEqual({ taxable: 105, tax: 9.45 });
  });
});
