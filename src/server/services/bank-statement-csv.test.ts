import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parseCsvStatement, parseMoneyCell } from "./bank-statement-csv";

const fixture = (name: string) =>
  readFileSync(path.join(__dirname, "__fixtures__/bank-statements", name), "utf-8");

/** [direction, amount, description] for each row. */
const summary = (name: string, sign?: Parameters<typeof parseCsvStatement>[1]) =>
  parseCsvStatement(fixture(name), sign).rows.map((r) => [r.direction, r.amount, r.description]);

describe("parseMoneyCell", () => {
  it.each([
    ["660.00", 660],
    ["-105.00", -105],
    ["+660", 660],
    ["$1,234.56", 1234.56],
    ["-$45.00", -45],
    ["(45.00)", -45],
    ["45.00-", -45],
    ["45.00 DR", -45],
    ["45.00 CR", 45],
    ["1.234,56", 1234.56],
    ["1,234", 1234],
    ["12,50", 12.5],
    ["", null],
    ["n/a", null],
  ])("%s → %s", (cell, expected) => {
    expect(parseMoneyCell(cell)).toBe(expected);
  });

  it("reads a decimal comma when the file is not comma-separated", () => {
    expect(parseMoneyCell("660,000", true)).toBe(660);
  });
});

describe("bank statement CSV layouts", () => {
  // Was a bug: with one signed Amount column every row was a charge, so a +660 deposit imported
  // as "Money out $660" and the statement could never reconcile.
  it("reads a signed Amount column as positive = money in", () => {
    expect(summary("signed-amount.csv")).toEqual([
      ["in", 660, "Deposit Acme Inc"],
      ["out", 105, "Northwind Supplies"],
    ]);
    expect(parseCsvStatement(fixture("signed-amount.csv")).amountSign).toBe("positive-in");
  });

  it("follows an explicit sign convention", () => {
    expect(summary("signed-amount.csv", "positive-out").map((r) => r[0])).toEqual(["out", "in"]);
    expect(summary("signed-amount.csv", "positive-in").map((r) => r[0])).toEqual(["in", "out"]);
  });

  it("checking account with Details and Type columns (Chase style)", () => {
    expect(summary("chase-checking.csv")).toEqual([
      ["in", 2500, "ACME INC PAYROLL PPD ID: 0000000000"],
      ["out", 89.99, "NORTHWIND SUPPLIES 555-0100 ST"],
      ["out", 400, "CHECK 1042"],
    ]);
  });

  it("card with negative charges and a positive payment (Chase card style)", () => {
    expect(summary("chase-card.csv")).toEqual([
      ["out", 4.5, "ACME COFFEE"],
      ["in", 250, "Payment Thank You-Mobile"],
      ["in", 15, "NORTHWIND SUPPLIES"],
    ]);
  });

  it("card with positive charges and a negative payment (Amex style) is detected", () => {
    const parsed = parseCsvStatement(fixture("amex.csv"));
    expect(parsed.amountSign).toBe("positive-out");
    expect(summary("amex.csv")).toEqual([
      ["out", 4.5, "ACME COFFEE"],
      ["out", 120, "NORTHWIND SUPPLIES"],
      ["in", 300, "AUTOPAY PAYMENT - THANK YOU"],
      ["in", 20, "NORTHWIND SUPPLIES CREDIT"],
    ]);
  });

  it("card with positive charges (Discover style) is detected", () => {
    expect(summary("discover.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 4.5],
      ["in", 50],
    ]);
  });

  it("separate Debit and Credit columns (Capital One style)", () => {
    expect(summary("capital-one.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 4.5],
      ["in", 75],
    ]);
  });

  it("skips the summary block above the header and the opening balance row (Bank of America style)", () => {
    expect(summary("bofa-checking.csv")).toEqual([
      ["in", 1250, "ACME INC DES:DEPOSIT"],
      ["out", 60.25, "NORTHWIND SUPPLIES PURCHASE"],
    ]);
  });

  it("headerless date, amount, *, blank, description (Wells Fargo style)", () => {
    expect(summary("wells-fargo.csv")).toEqual([
      ["out", 45, "NORTHWIND SUPPLIES PURCHASE"],
      ["in", 660, "ONLINE TRANSFER FROM ACME INC"],
    ]);
  });

  it("Withdrawals and Deposits columns with a balance column", () => {
    expect(summary("withdrawals-deposits.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 1045.1],
      ["in", 660],
    ]);
  });

  it("two description columns and a currency-named amount column (RBC style)", () => {
    expect(summary("rbc.csv")).toEqual([
      ["in", 2500, "Payroll Deposit ACME INC"],
      ["out", 32.1, "Interac purchase NORTHWIND SUPPLIES"],
    ]);
  });

  it("Money out and Money in columns with a currency column (Monzo style)", () => {
    const rows = parseCsvStatement(fixture("monzo.csv")).rows;
    expect(rows.map((r) => [r.direction, r.amount, r.merchant, r.currency])).toEqual([
      ["out", 4.5, "Acme Coffee", "GBP"],
      ["in", 660, "Acme Inc", "GBP"],
    ]);
  });

  it("semicolon-separated with decimal commas", () => {
    expect(summary("semicolon-decimal-comma.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 1234.56],
      ["in", 660],
    ]);
  });

  it("unsigned amounts with a Dr/Cr column", () => {
    expect(summary("dr-cr-indicator.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 105],
      ["in", 660],
    ]);
    expect(parseCsvStatement(fixture("dr-cr-indicator.csv")).amountSign).toBe("unsigned");
  });

  it("headerless date, description, debit, credit, balance", () => {
    expect(summary("headerless-debit-credit.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 105],
      ["in", 660],
    ]);
  });

  it("all-positive amounts with no Dr/Cr column fall back to the description", () => {
    const rows = parseCsvStatement(
      "Date,Description,Amount\n2026-12-01,Acme Coffee,4.50\n2026-12-02,Refund Northwind,10.00\n",
    ).rows;
    expect(rows.map((r) => r.direction)).toEqual(["out", "in"]);
  });
});
