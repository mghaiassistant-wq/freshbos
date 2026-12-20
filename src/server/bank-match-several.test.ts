/**
 * One bank transaction matched to several records that add up to it (a payout is payments less their
 * fees; one deposit is several cheques).
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { bankTransactions, expenses } from "../db/schema";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
let bank: string;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      locale: "en-US",
    },
    owner: TEST_OWNER,
  });
  bank = (
    await add("bankConnections", { institutionName: "Example Bank", accountName: "Checking" })
  ).sourceId;
});
afterEach(() => app.close());

async function request(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  if (r.status < 200 || r.status >= 300)
    throw Object.assign(new Error(String(r.json.error)), { status: r.status });
  return r.json;
}
const api = async (method: string, path: string, body?: unknown) =>
  (await request(method, path, body)).data;
const add = (kind: string, body: unknown) => api("POST", `resources/${kind}`, body);
const failure = (p: Promise<unknown>) =>
  p.then(
    () => "",
    (e: Error & { status?: number }) => `${e.status} ${e.message}`,
  );

type Rec = { type: string; sourceId: string };
/** Positive: money out. Negative: money in. */
const line = async (amount: number, date = "2026-03-10") =>
  (
    await add("bankTransactions", {
      bankConnectionSourceId: bank,
      date,
      amount,
      merchant: "Payout",
    })
  ).sourceId as string;
const income = async (amount: string, extra = {}): Promise<Rec> => ({
  type: "other_income",
  sourceId: (
    await add("otherIncome", {
      source: "Example",
      category: "Other",
      date: "2026-03-08",
      amount,
      ...extra,
    })
  ).sourceId,
});
const fee = async (amount: string): Promise<Rec> => ({
  type: "expense",
  sourceId: (await add("expenses", { vendor: "Example Processor", date: "2026-03-08", amount }))
    .sourceId,
});
const several = (tx: string, records: Rec[]) =>
  request("POST", `banking/transactions/${tx}/match-several`, { records });
const txRow = async (id: string) =>
  (
    (await api("GET", "resources/bankTransactions")) as Array<{
      sourceId: string;
      status: string;
      matchLabel?: string | null;
    }>
  ).find((t) => t.sourceId === id)!;

describe("matching one bank transaction to several records", () => {
  it("matches a payout to its payments less the fees", async () => {
    const tx = await line(-240);
    const records = [await income("150.00"), await income("100.00"), await fee("10.00")];
    const res = await several(tx, records);
    expect(res.transaction.match).toMatchObject({ type: "multiple", label: "3 records" });
    expect(res.transaction.match.records.map((r: { label: string }) => r.label)).toEqual([
      "Other income — Example",
      "Other income — Example",
      "Expense — Example Processor",
    ]);
    expect(await txRow(tx)).toMatchObject({ status: "matched", matchLabel: "3 records" });
    const report = runReport(app.db, "bank-reconciliation", {
      currency: "USD",
      start: "2026-03-01",
      end: "2026-03-31",
      asOf: "2026-03-31",
      method: "accrual",
    });
    expect(JSON.stringify(report.rows)).toContain("Matched (3 records)");
  });

  it("refuses records that don't add up, repeat, or are too few", async () => {
    const tx = await line(-240);
    const a = await income("150.00");
    const b = await income("100.00");
    expect(await failure(several(tx, [a, b]))).toMatch(/^400 .*add up to 250\.00.*is 240\.00/);
    expect(await failure(several(tx, [a, a]))).toMatch(/^400 Each record/);
    expect(await failure(several(tx, [a]))).toMatch(/^400/);
    // Money out reads as positive, like the bank shows it.
    expect(
      await failure(several(await line(50), [await fee("15.00"), await fee("25.00")])),
    ).toMatch(/^400 .*add up to 40\.00.*is 50\.00/);
    const nothing = [await income("10.00"), await fee("10.00")];
    expect(await failure(several(await line(0), nothing))).toMatch(/^400/);
    expect(await failure(several(tx, [a, { type: "expense", sourceId: "nope" }]))).toMatch(/^404/);
    const eur = await income("90.00", { currencyCode: "EUR" });
    expect(await failure(several(tx, [a, eur]))).toMatch(/^400 .*EUR/);
    expect((await txRow(tx)).status).not.toBe("matched");
  });

  it("uses each record once", async () => {
    const tx = await line(-240);
    const [a, b, f] = [await income("150.00"), await income("100.00"), await fee("10.00")];
    await several(tx, [a, b, f]);
    const other = await line(-150);
    expect(await failure(request("POST", `banking/transactions/${other}/match`, a))).toMatch(
      /^409/,
    );
    const c = await income("5.00");
    expect(await failure(several(await line(-155), [a, c]))).toMatch(/^409/);
    const offered = (await request("GET", `banking/transactions/${other}/match?several=1`))
      .candidates as Rec[];
    expect(offered.map((r) => r.sourceId)).toEqual([c.sourceId]);

    const put = { matchedExpenseSourceId: f.sourceId };
    expect(await failure(api("PUT", `resources/bankTransactions/${other}`, put))).toMatch(/^409/);
    const post = { bankConnectionSourceId: bank, date: "2026-03-10", amount: 10, ...put };
    expect(await failure(add("bankTransactions", post))).toMatch(/^409/);

    // Its own records are offered first, to change the match to a set that keeps some of them.
    const own = (await request("GET", `banking/transactions/${tx}/match?several=1`))
      .candidates as Rec[];
    expect(
      own
        .slice(0, 3)
        .map((r) => r.sourceId)
        .sort(),
    ).toEqual([a, b, f].map((r) => r.sourceId).sort());
    const d = await income("90.00");
    await several(tx, [a, d]);
    await request("POST", `banking/transactions/${tx}/unmatch`);
    await request("POST", `banking/transactions/${other}/match`, a);
  });

  it("lists nearby records of any amount and direction, closest first", async () => {
    const tx = await line(-240);
    const f = await fee("10.00");
    const a = await income("150.00", { date: "2026-03-10" });
    await income("99.00", { date: "2025-01-01" });
    const { candidates } = await request("GET", `banking/transactions/${tx}/match?several=1`);
    expect(
      candidates.map((c: Rec & { moneyIn: boolean; amount: string }) => [
        c.sourceId,
        c.moneyIn,
        c.amount,
      ]),
    ).toEqual([
      [a.sourceId, true, "150.00"],
      [f.sourceId, false, "10.00"],
    ]);
    // Without it, only records of the same amount, as before.
    expect((await request("GET", `banking/transactions/${tx}/match`)).candidates).toEqual([]);
  });

  it("searches the records by name, amount and date", async () => {
    const tx = await line(-240);
    const a = await income("150.00", { source: "Consulting" });
    const b = await income("99.00", { date: "2026-03-01" });
    const search = async (q: string) =>
      (
        (
          await request(
            "GET",
            `banking/transactions/${tx}/match?several=1&q=${encodeURIComponent(q)}`,
          )
        ).candidates as Rec[]
      ).map((c) => c.sourceId);
    expect(await search("consult")).toEqual([a.sourceId]);
    expect(await search("99.0")).toEqual([b.sourceId]);
    expect(await search("2026-03-01")).toEqual([b.sourceId]);
    expect(await search("nobody")).toEqual([]);
  });

  it("finds records at both ends of the 90 days", async () => {
    const tx = await line(-240, "2026-06-01");
    const at = async (date: string) => (await income("10.00", { date })).sourceId;
    const first = await at("2026-03-03");
    const last = await at("2026-08-30");
    await at("2026-03-02");
    await at("2026-08-31");
    const { candidates } = await request("GET", `banking/transactions/${tx}/match?several=1`);
    expect(candidates.map((c: Rec) => c.sourceId).sort()).toEqual([first, last].sort());
  });

  it("can be matched to one of its own records instead", async () => {
    const tx = await line(-100);
    const [a, b, f] = [await income("100.00"), await income("5.00"), await fee("5.00")];
    await several(tx, [a, b, f]);
    const { transaction } = await request("POST", `banking/transactions/${tx}/match`, a);
    expect(transaction.match).toMatchObject({ type: "other_income", sourceId: a.sourceId });
    // The records it no longer has are free again.
    await several(await line(-5), [b, await fee("1.00"), await income("1.00")]);
  });

  it("takes invoice payments, and a refund paid to a client until it is deleted", async () => {
    const client = await add("clients", { organization: "Acme Co." });
    const invoice = await add("invoices", {
      clientSourceId: client.sourceId,
      createDate: "2026-03-01",
      lines: [{ name: "Work", quantity: 1, unitCost: "80.00" }],
    });
    const payment = await add("payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "80.00",
      date: "2026-03-08",
      type: "Check",
    });
    const credit = await add("creditNotes", {
      clientSourceId: client.sourceId,
      createDate: "2026-03-01",
      amount: "30.00",
      creditType: "prepayment",
    });
    const action = (name: string, body: unknown) =>
      request("POST", `resources/creditNotes/${credit.sourceId}/actions/${name}`, body);
    await action("refund_credit", { amount: "30.00", date: "2026-03-08" });
    const tx = await line(-50);
    const { candidates } = await request("GET", `banking/transactions/${tx}/match?several=1`);
    const refund = (candidates as Rec[]).find((c) => c.type === "credit_refund")!;
    expect((candidates as Rec[]).map((c) => c.sourceId)).toContain(payment.sourceId);
    await several(tx, [
      { type: "payment", sourceId: payment.sourceId },
      { type: "credit_refund", sourceId: refund.sourceId },
    ]);
    await action("delete_refund", { refundId: refund.sourceId.split(":").at(-1) });
    expect((await txRow(tx)).status).toBe("unmatched");
  });

  it("keeps the expense made from the transaction only when it is one of the records", async () => {
    for (const keep of [true, false]) {
      const tx = await line(50);
      await api("POST", `banking/connections/${bank}/sync`);
      const made = app.db
        .select()
        .from(expenses)
        .where(eq(expenses.transactionSourceId, tx))
        .get()!;
      await api("PUT", `resources/expenses/${made.sourceId}`, { amount: "30.00" });
      const rest = [await fee("20.00"), ...(keep ? [] : [await fee("30.00")])];
      const own = { type: "expense", sourceId: made.sourceId };
      const res = await several(tx, keep ? [own, ...rest] : rest);
      expect(res.deletedExpenseSourceId).toBe(keep ? null : made.sourceId);
      if (!keep) continue;
      // Removing the bank account leaves the expense, no longer tied to the transaction.
      const other = bank;
      bank = (
        await add("bankConnections", { institutionName: "Example Bank", accountName: "Second" })
      ).sourceId;
      await api("DELETE", `banking/connections/${other}`);
      const left = app.db
        .select()
        .from(expenses)
        .where(eq(expenses.sourceId, made.sourceId))
        .get()!;
      expect([left.visibilityState === 1, left.transactionSourceId]).toEqual([false, null]);
    }
  });

  it("goes back to unmatched when one of the records is deleted", async () => {
    for (const which of [0, 1]) {
      const tx = await line(-90);
      const records = [await income("100.00"), await fee("10.00")];
      await several(tx, records);
      const r = records[which]!;
      await api(
        "DELETE",
        `resources/${r.type === "expense" ? "expenses" : "otherIncome"}/${r.sourceId}`,
      );
      expect((await txRow(tx)).status).toBe("unmatched");
      // The other record is free again.
      const left = records[1 - which]!;
      const alone = await line(left.type === "expense" ? 10 : -100);
      await request("POST", `banking/transactions/${alone}/match`, left);
    }
  });

  it("doesn't book an expense for the whole amount beside the records after a sync", async () => {
    const count = async () => ((await api("GET", "resources/expenses")) as unknown[]).length;
    const tx = await line(50);
    const records = [await fee("30.00"), await fee("20.00")];
    await several(tx, records);
    await api("DELETE", `resources/expenses/${records[1]!.sourceId}`);
    const before = await count();
    await api("POST", `banking/connections/${bank}/sync`);
    expect(await count()).toBe(before);
    expect((await txRow(tx)).status).toBe("unmatched");
  });

  it("marks a deleted record only, and forgets it once the transaction is matched again", async () => {
    const deletedMatch = (id: string) => {
      const raw = app.db
        .select({ rawJson: bankTransactions.rawJson })
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, id))
        .get()?.rawJson as Record<string, unknown> | null | undefined;
      return raw?.deletedMatch;
    };
    // A manual Unmatch leaves the line like any other unmatched line.
    const tx = await line(70);
    const records = [await fee("50.00"), await fee("20.00")];
    await several(tx, records);
    await request("POST", `banking/transactions/${tx}/unmatch`);
    expect((await txRow(tx)).status).toBe("unmatched");
    expect(deletedMatch(tx)).toBeUndefined();

    // Deleting a record marks it; matching it again, to several or to one, clears the mark.
    for (const again of ["several", "one"]) {
      const records = [await fee("40.00"), await fee("30.00")];
      await several(tx, records);
      await api("DELETE", `resources/expenses/${records[1]!.sourceId}`);
      expect(deletedMatch(tx)).toEqual({ matchType: "multiple" });
      if (again === "several") await several(tx, [records[0]!, await fee("30.00")]);
      else await request("POST", `banking/transactions/${tx}/match`, await fee("70.00"));
      expect(deletedMatch(tx)).toBeUndefined();
      await request("POST", `banking/transactions/${tx}/unmatch`);
      expect(deletedMatch(tx)).toBeUndefined();
    }
  });

  it("follows a bill payment: one made from a matched expense, then deleted", async () => {
    const tx = await line(50);
    const rent = await fee("30.00");
    await several(tx, [rent, await fee("20.00")]);
    const vendor = await add("billVendors", { name: "Example Processor" });
    const bill = await add("bills", {
      vendorSourceId: vendor.sourceId,
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
      lines: [{ description: "Rent", quantity: 1, unitCost: "30.00" }],
    });
    await request("POST", "expenses/mark-bill-payment", {
      sourceIds: [rent.sourceId],
      billSourceId: bill.sourceId,
    });
    const { transaction } = await request("GET", `banking/transactions/${tx}/match?several=1`);
    expect(transaction.match.records.map((r: Rec) => r.type)).toEqual(["bill_payment", "expense"]);
    await api("DELETE", `resources/bills/${bill.sourceId}`);
    expect((await txRow(tx)).status).toBe("unmatched");
  });

  it("is unmatched when one of its sales tax payments is deleted, and not booked again", async () => {
    const tx = await line(50);
    const tax = await request("POST", "tax-payments", {
      taxName: "Sales Tax",
      date: "2026-03-08",
      amount: "30.00",
    });
    await several(tx, [{ type: "tax_payment", sourceId: tax.sourceId }, await fee("20.00")]);
    await request("DELETE", `tax-payments/${tax.sourceId}`);
    await api("POST", `banking/connections/${bank}/sync`);
    expect((await txRow(tx)).status).toBe("unmatched");
    expect(await api("GET", "resources/expenses")).toHaveLength(1);
  });

  it("adds up in a currency without cents", async () => {
    const yen = { currencyCode: "JPY" };
    const tx = await add("bankTransactions", {
      bankConnectionSourceId: bank,
      date: "2026-03-10",
      amount: -2500,
      merchant: "Payout",
      ...yen,
    });
    const records = [await income("1500", yen), await income("1000", yen)];
    const res = await several(tx.sourceId, records);
    expect(res.transaction.match.records).toHaveLength(2);
  });

  it("adds up in a currency with three decimals", async () => {
    const dinar = { currencyCode: "KWD" };
    const tx = await add("bankTransactions", {
      bankConnectionSourceId: bank,
      date: "2026-03-10",
      amount: -2.505,
      merchant: "Payout",
      ...dinar,
    });
    const records = [await income("1.250", dinar), await income("1.255", dinar)];
    const res = await several(tx.sourceId, records);
    expect(res.transaction.match.records).toHaveLength(2);
  });

  it("locks every record once the transaction is reconciled", async () => {
    const tx = await line(-90);
    const records = [await income("100.00"), await fee("10.00")];
    await several(tx, records);
    const { reconciliation } = await request("POST", "banking/reconciliations", {
      bankConnectionSourceId: bank,
      statementStartDate: "2026-03-01",
      statementEndDate: "2026-03-31",
      openingBalance: "0",
      endingBalance: "90.00",
    });
    const id = reconciliation.sourceId;
    await request("POST", `banking/reconciliations/${id}/clear`, {
      transactionSourceIds: [tx],
      cleared: true,
    });
    await request("POST", `banking/reconciliations/${id}/finish`);
    expect(await failure(api("DELETE", `resources/expenses/${records[1]!.sourceId}`))).toMatch(
      /^409/,
    );
    expect(
      await failure(
        api("PUT", `resources/otherIncome/${records[0]!.sourceId}`, { amount: "101.00" }),
      ),
    ).toMatch(/^409/);
    expect(await failure(several(tx, records))).toMatch(/^409/);
  });

  it("doesn't offer a matched expense as a duplicate of a new bank charge", async () => {
    const f = await fee("10.00");
    await several(await line(-90), [await income("100.00"), f]);
    const r = await request("POST", "expenses/duplicates/check", {
      vendor: "Example Processor",
      date: "2026-03-08",
      amount: "10.00",
      onlyUnmatchedManual: true,
    });
    expect(JSON.stringify(r)).not.toContain(`"sourceId":"${f.sourceId}"`);
  });
});
