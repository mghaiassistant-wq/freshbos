import { describe, expect, it } from "vite-plus/test";
import type { ExpenseRow } from "../../lib/api";
import { billableExpenseLines } from "./projects";

const row = (r: Record<string, unknown>) => r as unknown as ExpenseRow;

describe("billableExpenseLines", () => {
  it("bills the project's unbilled billable expenses in the invoice currency, with markup", () => {
    const { lines, otherCurrency } = billableExpenseLines(
      [
        row({
          source_id: "1",
          project_source_id: "p1",
          billable: 1,
          status: 1,
          amount: "133.94",
          markup_percent: "10",
          currency_code: "USD",
          vendor: "Paper Co",
          date: "2026-12-01",
        }),
        row({
          source_id: "2",
          project_source_id: "p1",
          billable: 1,
          status: 2,
          invoice_source_id: "9",
          amount: "50",
          currency_code: "USD",
        }),
        row({
          source_id: "3",
          project_source_id: "p1",
          billable: 0,
          status: 0,
          amount: "50",
          currency_code: "USD",
        }),
        row({
          source_id: "4",
          project_source_id: "p2",
          billable: 1,
          status: 1,
          amount: "50",
          currency_code: "USD",
        }),
        row({
          source_id: "5",
          project_source_id: "p1",
          billable: 1,
          status: 1,
          amount: "50",
          currency_code: "EUR",
        }),
        row({
          source_id: "6",
          project_source_id: "p1",
          billable: 1,
          status: 1,
          amount: "50",
          currency_code: "USD",
          visibility_state: 2,
        }),
      ],
      "p1",
      "USD",
    );
    expect(lines).toEqual([
      {
        name: "Paper Co",
        description: "2026-12-01 · incl. 10% markup",
        qty: 1,
        unitCost: 147.33,
        modernTimeEntries: [],
        expenseSourceId: "1",
      },
    ]);
    expect(otherCurrency).toBe(1);
  });
});

describe("expenseBilledAmount", () => {
  it("rounds the markup half-up in cents (108.50 + 15% = 124.775 → 124.78)", async () => {
    const { expenseBilledAmount } = await import("../../../shared/project-expenses");
    expect(expenseBilledAmount({ amount: "108.50", markup_percent: "15" })).toBe(124.78);
    expect(expenseBilledAmount({ amount: 108.5, markup_percent: 15 })).toBe(124.78);
    expect(expenseBilledAmount({ amount: "100", markup_percent: null })).toBe(100);
    expect(expenseBilledAmount({ amount: "10.00", markup_percent: "12.5" })).toBe(11.25);
  });
});
