/**
 * Bank accounts and credit cards with a ledger account of their own (Accounting → Bank
 * Reconciliation → Posts To): each matched bank transaction moves from Cash to the account, so the
 * books show a balance per bank account and card.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import {
  bankConnections,
  bankTransactions,
  expenses,
  journalEntryDetails,
  periodCloses,
} from "../db/schema";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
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
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  if (r.status < 200 || r.status >= 300)
    throw Object.assign(new Error(String(r.json.error)), { status: r.status });
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", `resources/${kind}`, body);
const lock = (date: string | null) =>
  api("PUT", "settings/accounting", { financialLockDate: date ?? "" });

const bankAccount = async (accountName: string, accountType = "checking", accountMask = "1111") =>
  (
    await add("bankConnections", {
      institutionName: "Example Bank",
      accountName,
      accountType,
      accountMask,
      // Posting to Cash, as one added before #832 does: the tests below give it its account.
      accountSourceId: null,
    })
  ).sourceId as string;
/** A bank line. Positive: money out (a withdrawal or card charge). Negative: money in. */
const line = async (bankConnectionSourceId: string, date: string, amount: number) =>
  (await add("bankTransactions", { bankConnectionSourceId, date, amount, merchant: "Line" }))
    .sourceId as string;
const match = (tx: string, type: string, sourceId?: string) =>
  api("POST", `banking/transactions/${tx}/match`, { type, sourceId });
const matchSeveral = (tx: string, records: Array<{ type: string; sourceId: string }>) =>
  api("POST", `banking/transactions/${tx}/match-several`, { records });
const ownAccount = (connection: string) =>
  api("POST", `banking/connections/${connection}/ledger-account`);
const expense = async (date: string, amount: number) =>
  (await add("expenses", { vendor: "Example Supplies", date, amount: String(amount) }))
    .sourceId as string;
const otherIncome = async (date: string, amount: number) =>
  (await add("otherIncome", { source: "Example", category: "Other", date, amount: String(amount) }))
    .sourceId as string;

const report = (kind: string, start = "2026-01-01", end = "2026-12-31") =>
  runReport(app.db, kind, { currency: "USD", start, end, asOf: end, method: "accrual" });

/** The trial balance as { account: debits less credits }, accounts at zero left out. */
function balances(asOf = "2026-12-31") {
  const out: Record<string, number> = {};
  for (const r of report("trial-balance", "2026-01-01", asOf).rows) {
    if (r.kind !== "line") continue;
    const amount = Number(r.cells[1]) - Number(r.cells[2]);
    if (amount !== 0) out[r.label] = Math.round(amount * 100) / 100;
  }
  return out;
}
/** [in, out, net] of the Cash Flow report. */
const cashFlow = (end?: string) =>
  report("cash-flow", "2026-01-01", end)
    .rows.find((r) => r.kind === "total")!
    .cells.slice(0, 3);
const statusOf = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { status: number }) => e.status,
  );

const CHECKING = "Cash (1000) — Checking (1111) (1000-1)";
const CARD = "Cards Payable (2100) — Card (2222) (2100-1)";
const COST = "Operating Expenses (6000) — Uncategorized Expenses";

describe("balances per bank account and card", () => {
  it("posts as before until the bank account has an account of its own", async () => {
    const checking = await bankAccount("Checking");
    await match(await line(checking, "2026-03-04", 40), "expense", await expense("2026-03-02", 40));
    expect(balances()).toEqual({ "Cash (1000)": -40, [COST]: 40 });
    await ownAccount(checking);
    expect(balances()).toEqual({ [CHECKING]: -40, [COST]: 40 });
    await api("PUT", `resources/bankConnections/${checking}`, { accountSourceId: null });
    expect(balances()).toEqual({ "Cash (1000)": -40, [COST]: 40 });
  });

  it("moves the money on the bank's date, and leaves unmatched records in Cash", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const check = await otherIncome("2026-03-01", 100);
    await otherIncome("2026-03-02", 25);
    await match(await line(checking, "2026-03-09", -100), "other_income", check);
    // The check is in hand until the bank has it.
    expect(balances("2026-03-05")).toMatchObject({ "Cash (1000)": 125 });
    expect(balances("2026-03-09")).toMatchObject({ "Cash (1000)": 25, [CHECKING]: 100 });
    // Moving it to the bank account is not more cash in.
    expect(cashFlow()).toEqual([125, 0, 125]);
  });

  it("keeps card purchases out of cash until the card is paid", async () => {
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(checking);
    await ownAccount(card);
    await match(await line(card, "2026-03-03", 60), "expense", await expense("2026-03-03", 60));
    expect(balances()).toEqual({ [CARD]: -60, [COST]: 60 });
    expect(cashFlow()).toEqual([0, 0, 0]);

    // Paid from checking; the card shows the payment two days later.
    const out = await line(checking, "2026-03-20", 50);
    const back = await line(card, "2026-03-22", -50);
    await api("POST", `banking/transactions/${out}/transfer`, { counterpartSourceId: back });
    expect(balances("2026-03-20")).toEqual({
      "Cash (1000)": 50,
      [CHECKING]: -50,
      [CARD]: -60,
      [COST]: 60,
    });
    expect(balances()).toEqual({ [CHECKING]: -50, [CARD]: -10, [COST]: 60 });
    expect(cashFlow()).toEqual([0, 50, -50]);
  });

  it("moves owner's equity lines too, and stops when a line is unmatched", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const tx = await line(checking, "2026-03-04", -500);
    await match(tx, "owner_equity");
    expect(balances()).toEqual({ [CHECKING]: 500, "Owner's Equity (3000)": -500 });
    expect(cashFlow()).toEqual([500, 0, 500]);
    await api("POST", `banking/transactions/${tx}/unmatch`);
    expect(balances()).toEqual({});
  });

  it("moves a balance between two cards without any cash", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    const other = await bankAccount("Other card", "credit card", "3333");
    await ownAccount(card);
    await ownAccount(other);
    const from = await line(other, "2026-03-30", 50);
    const to = await line(card, "2026-03-30", -50);
    await api("POST", `banking/transactions/${from}/transfer`, { counterpartSourceId: to });
    expect(balances()).toEqual({
      [CARD]: 50,
      "Cards Payable (2100) — Other card (3333) (2100-2)": -50,
    });
    expect(cashFlow()).toEqual([0, 0, 0]);
  });

  it("shows a balance on its way between two cards in Cash and in the Cash Flow report", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    const other = await bankAccount("Other card", "credit card", "3333");
    await ownAccount(card);
    await ownAccount(other);
    const from = await line(other, "2026-03-30", 50);
    const to = await line(card, "2026-04-02", -50);
    await api("POST", `banking/transactions/${from}/transfer`, { counterpartSourceId: to });
    expect(cashFlow().at(-1)).toBe(0);
    expect(balances()["Cash (1000)"] ?? 0).toBe(0);
    expect(cashFlow("2026-03-31").at(-1)).toBe(balances("2026-03-31")["Cash (1000)"]);
  });

  it("holds a card receipt in Cash until the card has it", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(card);
    await match(await line(card, "2026-03-02", 60), "expense", await expense("2026-02-27", 60));
    expect(balances("2026-02-28")).toEqual({ "Cash (1000)": -60, [COST]: 60 });
    expect(balances()).toEqual({ [CARD]: -60, [COST]: 60 });
    expect(cashFlow()).toEqual([0, 0, 0]);
  });

  it("moves every kind of match, on a bank account and on a card", async () => {
    const billPayment = async () => {
      const vendor = (await add("billVendors", { name: "Example Landlord" })).sourceId;
      const bill = await add("bills", {
        vendorSourceId: vendor,
        issueDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [{ description: "Rent", quantity: 1, unitCost: "30.00" }],
      });
      return (
        await add("billPayments", {
          billSourceId: bill.sourceId,
          amount: "30.00",
          date: "2026-03-02",
        })
      ).sourceId as string;
    };
    // A refund is a negative payment.
    const taxPayment = async (amount: string) => {
      const body = { taxName: "Sales Tax", date: "2026-03-02", amount };
      const r = await app.request("POST", "/api/tax-payments", body);
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      return r.json.sourceId as string;
    };
    const cases: Array<[type: string, amount: number, record?: () => Promise<string>]> = [
      ["expense", 30, () => expense("2026-03-02", 30)],
      ["bill_payment", 30, billPayment],
      ["tax_payment", 30, () => taxPayment("30.00")],
      ["other_income", -30, () => otherIncome("2026-03-02", 30)],
      ["tax_payment", -30, () => taxPayment("-30.00")],
      ["owner_equity", 30],
      ["owner_equity", -30],
      ["loan", 30],
      ["loan", -30],
      ["expense_refund", -30],
    ];
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(checking);
    await ownAccount(card);
    for (const [name, connection, label] of [
      ["bank", checking, CHECKING],
      ["card", card, CARD],
    ] as const) {
      for (const [type, amount, record] of cases) {
        const [cashIn, cashOut] = cashFlow() as number[];
        const before = balances();
        await match(await line(connection, "2026-03-04", amount), type, await record?.());
        const after = balances();
        const what = `${name} ${type} ${amount}`;
        // All of it is in the account, and nothing is left in Cash.
        expect((after[label] ?? 0) - (before[label] ?? 0), what).toBe(-amount);
        expect(after["Cash (1000)"] ?? 0, what).toBe(before["Cash (1000)"] ?? 0);
        const total = Object.values(after).reduce((sum, v) => sum + v, 0);
        expect(Math.round(total * 100), what).toBe(0);
        const [nowIn, nowOut] = cashFlow() as number[];
        expect([nowIn! - cashIn!, nowOut! - cashOut!], what).toEqual(
          name === "card" ? [0, 0] : amount > 0 ? [0, 30] : [30, 0],
        );
      }
    }
  });

  it("moves a deposit matched to several records once, for what the bank received", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const sale = await otherIncome("2026-03-01", 250);
    const fee = await expense("2026-03-01", 10);
    const payout = await line(checking, "2026-03-04", -240);
    await matchSeveral(payout, [
      { type: "other_income", sourceId: sale },
      { type: "expense", sourceId: fee },
    ]);
    expect(balances()).toEqual({
      [CHECKING]: 240,
      [COST]: 10,
      "Other Income (4900) — Other": -250,
    });
    expect(cashFlow()).toEqual([250, 10, 240]);

    // Deleting one of them unmatches the payout: the other is in Cash again.
    await api("DELETE", `resources/expenses/${fee}`);
    expect(balances()).toEqual({ "Cash (1000)": 250, "Other Income (4900) — Other": -250 });
  });

  it("leaves imported records of a match to several where their own entries put them", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const sale = await otherIncome("2026-03-01", 250);
    const imported = await expense("2026-03-01", 10);
    const entry = { entryId: "imported-1", userEnteredDate: "2026-03-01", currencyCode: "USD" };
    for (const [sourceId, accountName, accountType, debitAmount, creditAmount] of [
      ["imported-1-1", "Imported Fees", "expense", "10.00", null],
      ["imported-1-2", "Imported Bank", "asset", null, "10.00"],
    ] as const)
      app.db
        .insert(journalEntryDetails)
        .values({
          ...entry,
          sourceId,
          accountName,
          accountType,
          debitAmount,
          creditAmount,
          expenseSourceId: imported,
          rawJson: {},
        })
        .run();
    await matchSeveral(await line(checking, "2026-03-04", -240), [
      { type: "other_income", sourceId: sale },
      { type: "expense", sourceId: imported },
    ]);
    const after = balances();
    expect(after[CHECKING]).toBe(250);
    expect(after["Cash (1000)"] ?? 0).toBe(0);
    expect(Object.entries(after).find(([k]) => k.startsWith("Imported Bank"))?.[1]).toBe(-10);
  });

  it("takes the money back when a matched bill payment is deleted", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const vendor = (await add("billVendors", { name: "Example Landlord" })).sourceId;
    const bill = await add("bills", {
      vendorSourceId: vendor,
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
      lines: [{ description: "Rent", quantity: 1, unitCost: "70.00" }],
    });
    const payment = (
      await add("billPayments", {
        billSourceId: bill.sourceId,
        amount: "70.00",
        date: "2026-03-02",
      })
    ).sourceId;
    const unpaid = { ...balances(), "Cash (1000)": 0 };
    const tx = await line(checking, "2026-03-04", 70);
    await match(tx, "bill_payment", payment);
    expect(balances()[CHECKING]).toBe(-70);

    // With the bill, and back with it, matched as before.
    await api("DELETE", `resources/bills/${bill.sourceId}`);
    expect(balances()).toEqual({});
    // A sync doesn't book the withdrawal as an expense in the meantime.
    await api("POST", `banking/connections/${checking}/sync`);
    expect(app.db.select().from(expenses).all()).toEqual([]);
    await api("POST", `resources/bills/${bill.sourceId}/actions/undelete`, {});
    expect(balances()[CHECKING]).toBe(-70);

    await api("DELETE", `resources/billPayments/${payment}`);
    expect(balances()[CHECKING]).toBeUndefined();
    expect(balances()["Cash (1000)"] ?? 0).toBe(unpaid["Cash (1000)"]);
  });

  it("keeps the balance sheet in balance", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(card);
    await match(await line(card, "2026-03-03", 60), "expense", await expense("2026-03-01", 60));
    const rows = report("balance-sheet").rows;
    const at = (label: string) => rows.find((r) => r.label.startsWith(label))?.cells[0];
    expect(at("Total Assets")).toBe(0);
    expect(at("Total Liabilities")).toBe(60);
    expect(at("Total Equity")).toBe(-60);
  });
});

describe("a card transaction matched to several records", () => {
  const several = (tx: string, records: Array<{ type: string; sourceId: string }>) =>
    api("POST", `banking/transactions/${tx}/match-several`, { records });

  it("posts the whole charge, refuses a locked line, and takes it back when a record is deleted", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    await ownAccount(card);
    const charge = await line(card, "2026-03-03", 50);
    const first = await expense("2026-03-03", 30);
    const second = await expense("2026-04-02", 20);
    await several(charge, [
      { type: "expense", sourceId: first },
      { type: "expense", sourceId: second },
    ]);
    expect(balances()).toEqual({ [CARD]: -50, [COST]: 50 });

    await lock("2026-03-31");
    const before = balances();
    // A locked line of a card with its own account can't be matched again.
    const other = await line(card, "2026-03-04", 20);
    const a = await expense("2026-04-03", 12);
    const b = await expense("2026-04-03", 8);
    expect(
      await statusOf(
        several(other, [
          { type: "expense", sourceId: a },
          { type: "expense", sourceId: b },
        ]),
      ),
    ).toBe(409);
    // The April expense is open, but deleting it would unmatch the locked line.
    expect(await statusOf(api("DELETE", `resources/expenses/${second}`))).toBe(409);
    expect(balances()).toEqual({
      ...before,
      "Cash (1000)": -20,
      [COST]: before[COST]! + 20,
    });

    await lock(null);
    await api("DELETE", `resources/expenses/${second}`);
    const tx = app.db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, charge))
      .get();
    expect(tx?.status).toBe("unmatched");
    // The charge no longer moves; the expense left is paid from Cash until it is matched.
    expect(balances()).toEqual({ "Cash (1000)": -50, [COST]: 50 });
  });
});

describe("opening balances", () => {
  it("opens the balance in the account's own account, or the card's", async () => {
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    for (const [id, amount] of [
      [checking, "1000.00"],
      [card, "250.00"],
    ])
      await api("PUT", `resources/bankConnections/${id}`, {
        openingBalance: amount,
        openingBalanceDate: "2026-01-01",
      });
    const cashOnly = balances();
    expect(cashOnly["Cash (1000)"]).toBe(750);
    await ownAccount(checking);
    await ownAccount(card);
    const own = balances();
    expect(own["Cash (1000)"]).toBeUndefined();
    expect(own[CHECKING]).toBe(1000);
    expect(own[CARD]).toBe(-250);
  });
});

describe("a new bank account or card (#832)", () => {
  it("gets an account of its own: under Cash for a bank account, Cards Payable for a card", async () => {
    const created = (body: Record<string, unknown>) =>
      add("bankConnections", { institutionName: "Example Bank", ...body }) as Promise<{
        sourceId: string;
        accountSourceId: string | null;
      }>;
    const checking = await created({ accountName: "Checking", accountMask: "1111" });
    const card = await created({
      accountName: "Card",
      accountType: "credit card",
      accountMask: "2222",
    });
    expect(checking.accountSourceId).toMatch(/^sub:/);
    expect(card.accountSourceId).toMatch(/^sub:/);
    await match(
      await line(card.sourceId, "2026-03-04", 25),
      "expense",
      await expense("2026-03-02", 25),
    );
    await match(
      await line(checking.sourceId, "2026-03-05", 40),
      "expense",
      await expense("2026-03-03", 40),
    );
    expect(balances()).toEqual({ [CHECKING]: -40, [CARD]: -25, [COST]: 65 });
    // One chosen when it is added, or Cash (null), is kept.
    expect(
      (await created({ accountName: "Savings", accountSourceId: null })).accountSourceId,
    ).toBeNull();
    expect(
      (await created({ accountName: "Other", accountSourceId: checking.accountSourceId }))
        .accountSourceId,
    ).toBe(checking.accountSourceId);
  });

  it("swaps its account for one of the right kind when it turns out to be a card", async () => {
    const created = (await add("bankConnections", {
      institutionName: "Example Bank",
      accountName: "Card",
      accountMask: "2222",
    })) as { sourceId: string };
    const changed = (await api("PUT", `resources/bankConnections/${created.sourceId}`, {
      accountType: "credit card",
    })) as { accountSourceId: string };
    await match(
      await line(created.sourceId, "2026-03-04", 25),
      "expense",
      await expense("2026-03-02", 25),
    );
    expect(balances()).toEqual({ [CARD]: -25, [COST]: 25 });
    const [cash] = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      subAccounts: unknown[];
    }>;
    expect(cash!.subAccounts).toEqual([]);
    expect(changed.accountSourceId).toMatch(/^sub:/);
  });

  it("gets one when it comes from an uploaded statement", async () => {
    const r = await app.request("POST", "/api/banking/import-statement", {
      content: "Date,Description,Amount\n2026-03-04,Coffee,-4.50\n",
      filename: "statement.csv",
      institutionName: "Example Bank",
      accountName: "Statement account",
    });
    expect(r.status).toBe(200);
    const conn = app.db.select().from(bankConnections).all()[0]!;
    expect(conn.accountSourceId).toMatch(/^sub:/);
  });
});

describe("choosing the account", () => {
  it("adds one account per bank account, and one parent for cards", async () => {
    const card = await bankAccount("Card", "credit card", "2222");
    const second = await bankAccount("Other card", "credit card", "3333");
    await ownAccount(card);
    await ownAccount(second);
    expect(await statusOf(ownAccount(card))).toBe(409);
    expect(await statusOf(ownAccount("nope"))).toBe(404);
    const accounts = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      accountName: string;
      defaultFor: string[];
      alsoFits: string[];
      subAccounts: Array<{ name: string }>;
    }>;
    const cards = accounts.filter((a) => a.accountName === "Cards Payable");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.subAccounts.map((s) => s.name)).toEqual(["Card (2222)", "Other card (3333)"]);
    // It never becomes the default account for something else.
    expect([...cards[0]!.defaultFor, ...cards[0]!.alsoFits]).toEqual([]);
  });

  it("takes a cash account for a bank account and a liability for a card", async () => {
    const checking = await bankAccount("Checking");
    const card = await bankAccount("Card", "credit card", "2222");
    await api("GET", "resources/journalEntryAccounts");
    const put = (connection: string, accountSourceId: string) =>
      statusOf(api("PUT", `resources/bankConnections/${connection}`, { accountSourceId }));
    expect(await put(checking, "default-1500")).toBe(400); // Equipment
    expect(await put(checking, "default-6000")).toBe(400); // Operating Expenses
    expect(await put(checking, "default-2000")).toBe(400); // Accounts Payable
    expect(await put(checking, "missing")).toBe(400);
    // The default Cash account is the same as none.
    expect(await put(checking, "default-1000")).toBe(200);
    expect(app.db.select().from(bankConnections).all()[0]!.accountSourceId).toBeNull();
    expect(await put(card, "default-1000")).toBe(400);
    expect(await put(card, "default-2000")).toBe(200);
    // A card that becomes a bank account needs an account of its new kind.
    const change = (body: Record<string, unknown>) =>
      statusOf(api("PUT", `resources/bankConnections/${card}`, body));
    expect(await change({ accountType: "checking" })).toBe(409);
    expect(await change({ accountType: "checking", accountSourceId: "default-2000" })).toBe(409);
    expect(await change({ accountType: "checking", accountSourceId: null })).toBe(200);
  });

  it("names two accounts called the same by their bank", async () => {
    await ownAccount(await bankAccount("Checking"));
    const second = await add("bankConnections", {
      institutionName: "Other Bank",
      accountName: "Checking",
      accountMask: "1111",
      accountSourceId: null,
    });
    await ownAccount(second.sourceId);
    await ownAccount(await bankAccount("Checking"));
    await ownAccount(await bankAccount("Checking"));
    const [cash] = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      subAccounts: Array<{ name: string }>;
    }>;
    expect(cash!.subAccounts.map((s) => s.name)).toEqual([
      "Checking (1111)",
      "Other Bank Checking (1111)",
      "Example Bank Checking (1111)",
      "Example Bank Checking (1111) 2",
    ]);
  });

  it("puts a loan under Loans Payable", async () => {
    await ownAccount(await bankAccount("Mortgage", "mortgage", "5555"));
    const accounts = (await api("GET", "resources/journalEntryAccounts")) as Array<{
      accountName: string;
      subAccounts: Array<{ name: string }>;
    }>;
    const loans = accounts.find((a) => a.accountName === "Loans Payable");
    expect(loans!.subAccounts.map((s) => s.name)).toEqual(["Mortgage (5555)"]);

    // A card that says "student" is a card when Plaid says so.
    const student = await bankAccount("Student card", "student", "6666");
    app.db
      .update(bankConnections)
      .set({ rawJson: { plaidType: "credit" } })
      .where(eq(bankConnections.sourceId, student))
      .run();
    await ownAccount(student);
    const after = (await api("GET", "resources/journalEntryAccounts")) as typeof accounts;
    expect(
      after.find((a) => a.accountName === "Cards Payable")!.subAccounts.map((s) => s.name),
    ).toEqual(["Student card (6666)"]);
  });

  it("keeps an account in use from being archived", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const [conn] = app.db.select().from(bankConnections).all();
    const id = conn!.accountSourceId!.replace("sub:", "");
    await expect(
      api("PUT", `resources/journalEntrySubAccounts/${id}`, { archived: true }),
    ).rejects.toThrow(/bank account "Checking/);
  });
});

describe("the lock date", () => {
  it("keeps a closed period's numbers when the account changes later", async () => {
    const checking = await bankAccount("Checking");
    await match(await line(checking, "2026-03-04", 40), "expense", await expense("2026-03-02", 40));
    await lock("2026-03-31");
    await ownAccount(checking);
    await match(await line(checking, "2026-04-04", 10), "expense", await expense("2026-04-02", 10));
    expect(balances("2026-03-31")).toEqual({ "Cash (1000)": -40, [COST]: 40 });
    expect(balances()).toEqual({ "Cash (1000)": -40, [CHECKING]: -10, [COST]: 50 });

    // Locked with the account, then taken off it: April stays as it was locked.
    await lock("2026-04-30");
    await api("PUT", `resources/bankConnections/${checking}`, { accountSourceId: null });
    expect(balances()).toEqual({ "Cash (1000)": -40, [CHECKING]: -10, [COST]: 50 });

    // A line can't move into a month the account still posted in, though it no longer does.
    const may = await line(checking, "2026-05-04", 15);
    await match(may, "expense", await expense("2026-05-02", 15));
    expect(
      await statusOf(api("PUT", `resources/bankTransactions/${may}`, { date: "2026-04-10" })),
    ).toBe(409);
    expect(balances("2026-04-30")).toEqual({ "Cash (1000)": -40, [CHECKING]: -10, [COST]: 50 });
  });

  it("refuses to match or unmatch a locked line of an account with its own account", async () => {
    const checking = await bankAccount("Checking");
    const plain = await bankAccount("Savings", "savings", "4444");
    await ownAccount(checking);
    const matched = await line(checking, "2026-03-04", 40);
    const cost = await expense("2026-04-02", 40);
    await match(matched, "expense", cost);
    const free = await line(checking, "2026-03-05", 15);
    const deposit = await line(checking, "2026-03-05", -50);
    const plainLine = await line(plain, "2026-03-05", 15);
    const later = await expense("2026-04-03", 15);
    await lock("2026-03-31");
    const before = balances();

    expect(await statusOf(match(free, "expense", later))).toBe(409);
    expect(
      await statusOf(
        api("PUT", `resources/bankTransactions/${free}`, { matchedExpenseSourceId: later }),
      ),
    ).toBe(409);
    expect(await statusOf(api("POST", `banking/transactions/${matched}/unmatch`))).toBe(409);
    // The expense is open, but deleting it would unmatch the locked line.
    expect(await statusOf(api("DELETE", `resources/expenses/${cost}`))).toBe(409);
    expect(await statusOf(api("DELETE", `banking/connections/${checking}`))).toBe(409);
    expect(balances()).toEqual(before);

    // Nor be matched to several records.
    const parts = [await otherIncome("2026-04-05", 20), await otherIncome("2026-04-05", 30)];
    const open = balances();
    const records = parts.map((sourceId) => ({ type: "other_income", sourceId }));
    expect(await statusOf(matchSeveral(deposit, records))).toBe(409);
    expect(balances()).toEqual(open);

    // Nor can one be added already matched.
    expect(
      await statusOf(
        add("bankTransactions", {
          bankConnectionSourceId: checking,
          date: "2026-03-06",
          amount: 15,
          matchedExpenseSourceId: later,
        }),
      ),
    ).toBe(409);
    expect(balances()).toEqual(open);

    // A bank account that posts to Cash is as it was: matching its lines posts nothing.
    expect(await statusOf(match(plainLine, "expense", later))).toBe(200);
    expect(balances()).toEqual(open);

    // An unmatched line has posted nothing in March, so it can be matched as it moves to April.
    const april = await expense("2026-04-04", 15);
    expect(
      await statusOf(
        api("PUT", `resources/bankTransactions/${free}`, {
          date: "2026-04-05",
          matchedExpenseSourceId: april,
        }),
      ),
    ).toBe(200);
  });

  it("refuses to delete one of several records matched to a locked line", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const deposit = await line(checking, "2026-03-05", -50);
    const parts = [await otherIncome("2026-04-05", 20), await otherIncome("2026-04-05", 30)];
    await matchSeveral(
      deposit,
      parts.map((sourceId) => ({ type: "other_income", sourceId })),
    );
    await lock("2026-03-31");
    const before = balances();
    expect(await statusOf(api("DELETE", `resources/otherIncome/${parts[0]}`))).toBe(409);
    expect(await statusOf(api("POST", `banking/transactions/${deposit}/unmatch`))).toBe(409);
    expect(balances()).toEqual(before);
  });

  it("refuses to turn one of several records of a locked line into a bill payment", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const vendor = await add("billVendors", { name: "Example Supplies" });
    const bill = await add("bills", {
      vendorSourceId: vendor.sourceId,
      issueDate: "2026-04-01",
      dueDate: "2026-12-31",
      lines: [{ description: "Rent", quantity: 1, unitCost: "40.00" }],
    });
    const costs = [await expense("2026-04-02", 40), await expense("2026-04-02", 30)];
    await matchSeveral(
      await line(checking, "2026-03-30", 70),
      costs.map((sourceId) => ({ type: "expense", sourceId })),
    );
    const pay = () =>
      statusOf(
        api("POST", "expenses/mark-bill-payment", {
          sourceIds: [costs[0]],
          billSourceId: bill.sourceId,
        }),
      );
    await lock("2026-03-31");
    const before = balances();
    expect(await pay()).toBe(409);
    expect(balances()).toEqual(before);
    await lock(null);
    expect(await pay()).toBe(200);
  });

  it("leaves an imported line unmatched when its match would post in a locked period", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    await expense("2026-03-02", 40);
    await expense("2026-04-02", 40);
    await lock("2026-03-31");
    const before = balances("2026-03-31");
    const res = await app.request("POST", "/api/banking/import-statement", {
      content:
        "Date,Description,Amount\n2026-03-02,Example Supplies,-40.00\n2026-04-02,Example Supplies,-40.00\n",
      filename: "statement.csv",
      bankConnectionSourceId: checking,
    });
    expect(res.status).toBe(200);
    expect(res.json.lockedPeriodCount).toBe(1);
    expect(balances("2026-03-31")).toEqual(before);
    expect(balances()[CHECKING]).toBe(-40);
  });

  it("refuses to bring back an expense whose bank line is locked", async () => {
    const checking = await bankAccount("Checking");
    await ownAccount(checking);
    const cost = await expense("2026-04-02", 40);
    await match(await line(checking, "2026-03-04", 40), "expense", cost);
    await api("DELETE", `resources/expenses/${cost}`);
    await lock("2026-03-31");
    expect(await statusOf(api("POST", `resources/expenses/${cost}/actions/undelete`, {}))).toBe(
      409,
    );
    expect(app.db.select().from(bankTransactions).all()[0]!.matchedExpenseSourceId).toBeNull();
    expect(balances()).toEqual({});
  });

  it("reads a period locked before bank accounts could have their own account", async () => {
    const checking = await bankAccount("Checking");
    await match(await line(checking, "2026-03-04", 40), "expense", await expense("2026-03-02", 40));
    await lock("2026-03-31");
    const [close] = app.db.select().from(periodCloses).all();
    const { bankAccounts: _, ...older } = close!.settingsJson as Record<string, unknown>;
    app.db
      .update(periodCloses)
      .set({ settingsJson: older })
      .where(eq(periodCloses.id, close!.id))
      .run();
    await ownAccount(checking);
    expect(balances()).toEqual({ "Cash (1000)": -40, [COST]: 40 });
  });
});
