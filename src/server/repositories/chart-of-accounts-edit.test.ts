/**
 * Chart of Accounts: editing, archiving and deleting accounts and sub-accounts, mapping expense
 * categories and taxes to sub-accounts, and the General Ledger drill-down to one account.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { ensureDefaultChartOfAccounts } from "./chart-of-accounts";
import { runReport } from "./reports";
import type { Report } from "./reports";
import {
  createTypedResource,
  deleteTypedResource,
  listResources,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;
const YEAR = { start: "2024-01-01", end: "2024-12-31" };

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  ensureDefaultChartOfAccounts(t.db, "USD");
  const db = t.db;
  const account = (body: Record<string, unknown>) =>
    any(createTypedResource(db, "journalEntryAccounts", body)).sourceId as string;
  const sub = (parentAccountSourceId: string, name: string, subAccountNumber: string) =>
    any(
      createTypedResource(db, "journalEntrySubAccounts", {
        parentAccountSourceId,
        name,
        subAccountNumber,
      }),
    ).sourceId as string;
  return { db, account, sub };
}

function statusOf(fn: () => unknown): number | null {
  try {
    fn();
    return null;
  } catch (err) {
    return (err as { status?: number }).status ?? 500;
  }
}

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return "";
}

const tbRow = (r: Report, prefix: string) => r.rows.find((x) => x.label.startsWith(prefix));

describe("editing accounts", () => {
  it("renames and renumbers an account the business added", () => {
    const { db, account } = setup();
    const id = account({ accountName: "Checking", accountNumber: "1010", accountType: "asset" });
    updateTypedResource(db, "journalEntryAccounts", id, {
      accountName: "Business Checking",
      accountNumber: "1020",
      description: "Main account",
    });
    const row = any(listResources(db, "journalEntryAccounts", "")).find(
      (a: { sourceId: string }) => a.sourceId === id,
    );
    expect(row).toMatchObject({
      accountName: "Business Checking",
      accountNumber: "1020",
      description: "Main account",
      archived: false,
    });
  });

  it("refuses to edit a built-in account", () => {
    const { db } = setup();
    expect(
      statusOf(() =>
        updateTypedResource(db, "journalEntryAccounts", "default-6000", { accountName: "Costs" }),
      ),
    ).toBe(409);
    expect(statusOf(() => deleteTypedResource(db, "journalEntryAccounts", "default-6000"))).toBe(
      409,
    );
  });

  it("refuses to change the type of an account that has transactions", () => {
    const { db, account } = setup();
    const id = account({ accountName: "Checking", accountNumber: "1010", accountType: "asset" });
    createTypedResource(db, "manualJournalEntries", {
      name: "Opening",
      userEnteredDate: "2024-01-02",
      lines: [
        { accountSourceId: id, debit: 100 },
        { accountSourceId: "default-3000", credit: 100 },
      ],
    });
    expect(
      statusOf(() =>
        updateTypedResource(db, "journalEntryAccounts", id, { accountType: "expense" }),
      ),
    ).toBe(409);
  });
});

describe("archiving and deleting", () => {
  it("deletes an account nothing uses, and archives one with transactions instead", () => {
    const { db, account } = setup();
    const unused = account({
      accountName: "Petty Cash",
      accountNumber: "1050",
      accountType: "asset",
    });
    deleteTypedResource(db, "journalEntryAccounts", unused);
    expect(
      any(listResources(db, "journalEntryAccounts", "")).some(
        (a: { sourceId: string }) => a.sourceId === unused,
      ),
    ).toBe(false);

    const used = account({ accountName: "Savings", accountNumber: "1060", accountType: "asset" });
    createTypedResource(db, "manualJournalEntries", {
      name: "Transfer",
      userEnteredDate: "2024-02-01",
      lines: [
        { accountSourceId: used, debit: 50 },
        { accountSourceId: "default-1000", credit: 50 },
      ],
    });
    expect(errorOf(() => deleteTypedResource(db, "journalEntryAccounts", used))).toMatch(
      /Archive it instead/,
    );
    updateTypedResource(db, "journalEntryAccounts", used, { archived: true });
    // Archived: its transactions stay in the books.
    expect(tbRow(runReport(db, "trial-balance", { asOf: "2024-12-31" }), "Savings")?.cells[1]).toBe(
      50,
    );
    updateTypedResource(db, "journalEntryAccounts", used, { archived: false });
  });

  it("won't archive an account a category maps to, and won't map to an archived account", () => {
    const { db, account, sub } = setup();
    const id = account({ accountName: "Software", accountNumber: "6100", accountType: "expense" });
    createTypedResource(db, "expenseCategories", { category: "Apps", accountSourceId: id });
    expect(
      errorOf(() => updateTypedResource(db, "journalEntryAccounts", id, { archived: true })),
    ).toMatch(/expense category "Apps"/);

    const subId = sub("default-6000", "Subscriptions", "6150");
    updateTypedResource(db, "journalEntrySubAccounts", subId, { archived: true });
    expect(
      statusOf(() =>
        createTypedResource(db, "expenseCategories", {
          category: "SaaS",
          accountSourceId: `sub:${subId}`,
        }),
      ),
    ).toBe(400);
  });
});

describe("sub-account mappings", () => {
  // Was a bug: categories and taxes could only map to top-level accounts.
  it("an expense category mapped to a sub-account posts to its parent and that sub-account", () => {
    const { db, sub } = setup();
    const subId = sub("default-6000", "Subscriptions", "6150");
    const cat = any(
      createTypedResource(db, "expenseCategories", {
        category: "SaaS",
        accountSourceId: `sub:${subId}`,
      }),
    ).sourceId;
    createTypedResource(db, "expenses", {
      vendor: "Northwind Software",
      amount: 25,
      date: "2024-03-01",
      categorySourceId: cat,
    });
    const tb = runReport(db, "trial-balance", { asOf: "2024-12-31" });
    expect(tbRow(tb, "Operating Expenses (6000) — Subscriptions (6000-6150)")?.cells[1]).toBe(25);
    const balances = runReport(db, "account-balances", { start: "2024-12-31", end: "2024-12-31" });
    const subBalance = balances.rows.find((r) => r.cells[1] === subId);
    expect(subBalance?.cells.at(-1)).toBe(25);
    // A sub-account with postings can't be deleted.
    expect(statusOf(() => deleteTypedResource(db, "journalEntrySubAccounts", subId))).toBe(409);
  });

  it("a tax mapped to a sub-account of a liability account posts there", () => {
    const { db, sub } = setup();
    const subId = sub("default-2200", "GST Payable", "1");
    createTypedResource(db, "taxes", { name: "GST", amount: "5", accountSourceId: `sub:${subId}` });
    createTypedResource(db, "invoices", {
      status: "sent",
      createDate: "2024-04-01",
      lines: [{ name: "Work", qty: 1, unitCost: 100, taxName1: "GST", taxPercent1: 5 }],
    });
    const tb = runReport(db, "trial-balance", { asOf: "2024-12-31" });
    expect(tbRow(tb, "Sales Taxes Payable (2200) — GST Payable (2200-1)")?.cells[2]).toBe(5);
  });
});

describe("general ledger for one account", () => {
  it("shows only that account, with its starting balance", () => {
    const { db, account } = setup();
    const id = account({ accountName: "Checking", accountNumber: "1010", accountType: "asset" });
    const je = (date: string, amount: number) =>
      createTypedResource(db, "manualJournalEntries", {
        name: "Deposit",
        userEnteredDate: date,
        lines: [
          { accountSourceId: id, debit: amount },
          { accountSourceId: "default-3000", credit: amount },
        ],
      });
    je("2023-12-01", 1000);
    je("2024-05-01", 10);
    const gl = runReport(db, "general-ledger", { ...YEAR, account: id });
    const sections = gl.rows.filter((r) => r.kind === "section").map((r) => r.label);
    expect(sections).toEqual(["1010 · Checking"]);
    expect(gl.subtitle).toBe("1010 · Checking (USD)");
    expect(gl.rows.find((r) => r.kind === "subtotal")?.cells[3]).toBe(1010);
  });

  it("a sub-account drill-down shows only that sub-account, even when ids overlap", () => {
    const { db, account, sub } = setup();
    // Account and sub-account ids are separate sequences, so these can share an id.
    const acct = account({ accountName: "Checking", accountNumber: "1010", accountType: "asset" });
    const subId = sub("default-6000", "Subscriptions", "6150");
    createTypedResource(db, "manualJournalEntries", {
      name: "Software",
      userEnteredDate: "2024-05-01",
      lines: [
        { accountSourceId: "default-6000", subAccountSourceId: subId, debit: 25 },
        { accountSourceId: acct, credit: 25 },
      ],
    });
    const gl = runReport(db, "general-ledger", { ...YEAR, account: `sub:${subId}` });
    expect(gl.rows.filter((r) => r.kind === "section").map((r) => r.label)).toEqual([
      "6000 · Operating Expenses — Subscriptions",
    ]);
    expect(gl.subtitle).toBe("6000 · Operating Expenses — Subscriptions (USD)");
  });
});

describe("account numbers are unique (FreshBooks refuses a duplicate)", () => {
  it("refuses a new account with a number already in use, archived or not", () => {
    const { db, account } = setup();
    expect(
      statusOf(() =>
        account({ accountName: "Petty Cash", accountNumber: "1000", accountType: "asset" }),
      ),
    ).toBe(409);
    expect(
      errorOf(() =>
        account({ accountName: "Petty Cash", accountNumber: " 1000 ", accountType: "asset" }),
      ),
    ).toMatch(/Account number 1000 is already used by Cash/);
    const id = account({ accountName: "Old Savings", accountNumber: "1010", accountType: "asset" });
    updateTypedResource(db, "journalEntryAccounts", id, { archived: true });
    expect(
      statusOf(() =>
        account({ accountName: "Savings", accountNumber: "1010", accountType: "asset" }),
      ),
    ).toBe(409);
  });

  it("refuses renumbering an account to another's number; keeping its own is fine", () => {
    const { db, account } = setup();
    const id = account({ accountName: "Checking", accountNumber: "1010", accountType: "asset" });
    expect(
      statusOf(() =>
        updateTypedResource(db, "journalEntryAccounts", id, { accountNumber: "1200" }),
      ),
    ).toBe(409);
    expect(
      statusOf(() =>
        updateTypedResource(db, "journalEntryAccounts", id, {
          accountName: "Business Checking",
          accountNumber: "1010",
        }),
      ),
    ).toBeNull();
  });

  it("sub-account numbers are unique under their parent only", () => {
    const { db, sub } = setup();
    const a = sub("default-6000", "Software", "6250");
    expect(statusOf(() => sub("default-6000", "Hosting", "6250"))).toBe(409);
    expect(statusOf(() => sub("default-5000", "Materials", "6250"))).toBeNull();
    const b = sub("default-6000", "Hosting", "6260");
    expect(
      statusOf(() =>
        updateTypedResource(db, "journalEntrySubAccounts", b, { subAccountNumber: "6250" }),
      ),
    ).toBe(409);
    expect(
      statusOf(() => updateTypedResource(db, "journalEntrySubAccounts", a, { name: "SaaS" })),
    ).toBeNull();
  });
});
