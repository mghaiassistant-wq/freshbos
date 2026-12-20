// New Expense from a client's page (#227, #242): the expense is billable to that client, so the
// client field shows and is saved.
import { describe, expect, it } from "vite-plus/test";
import {
  expenseFieldProblem,
  expenseProblem,
  expenseValuesFromDraft,
  expenseValuesToPayload,
  newExpenseValues,
} from "./forms";

describe("new expense values", () => {
  it("are billable to the client when opened from a client's page", () => {
    const v = newExpenseValues("2026-12-18", "c-1");
    expect(v.billable).toBe(true);
    expect(v.clientSourceId).toBe("c-1");
  });

  it("start without a client otherwise", () => {
    const v = newExpenseValues("2026-12-18", null);
    expect(v.clientSourceId).toBe("");
    expect(v.billable).toBe(false);
  });
});

describe("expense form body (#276)", () => {
  it("keeps the client and project of a non-billable expense or recurring template", () => {
    const v = {
      ...newExpenseValues("2026-12-18", null),
      amount: "10",
      clientSourceId: "c-1",
      projectSourceId: "p-1",
    };
    const body = expenseValuesToPayload(v);
    expect(body.billable).toBe(false);
    expect(body.clientSourceId).toBe("c-1");
    expect(body.projectSourceId).toBe("p-1");
  });
});

describe("expense form amount (#276)", () => {
  it("allows a $0 grand total only when editing a saved expense (a full refund)", () => {
    const v = {
      ...newExpenseValues("2026-12-18", null),
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      amount: "0",
    };
    expect(expenseProblem(v)).toMatch(/greater than zero/);
    expect(expenseProblem(v, true)).toBeNull();
  });
});

describe("new expense amount entry (#315)", () => {
  it("starts from the receipt's grand total, like the quick panel and FreshBooks", () => {
    const v = {
      ...newExpenseValues("2026-12-18", null),
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      amount: "105.00",
      taxes: [{ id: "t1", name: "GST", percent: "5", amount: "5.00" }],
    };
    expect(v.amountIncludesTax).toBe(true);
    expect(expenseValuesToPayload(v).amount).toBe("105.00");
  });

  it("starts pre-tax when the business enters expenses before tax", () => {
    expect(newExpenseValues("2026-12-18", null, false).amountIncludesTax).toBe(false);
  });
});

describe("full expense form parity (#315)", () => {
  it("saves without a category (Uncategorized Expenses)", () => {
    const v = { ...newExpenseValues("2026-12-18", null), vendor: "Paper Co.", amount: "10" };
    expect(expenseProblem(v)).toBeNull();
    expect(expenseValuesToPayload(v).categorySourceId).toBeNull();
  });

  it("takes a tax that isn't saved in Settings, and drops an empty one", () => {
    const base = {
      ...newExpenseValues("2026-12-18", null, false),
      vendor: "Paper Co.",
      amount: "100",
    };
    const named = {
      ...base,
      taxes: [{ id: "t1", name: "City levy", percent: "", amount: "2.50" }],
    };
    expect(expenseProblem(named)).toBeNull();
    expect(expenseValuesToPayload(named)).toMatchObject({
      amount: "102.50",
      taxName1: "City levy",
    });
    const unnamed = { ...base, taxes: [{ id: "t1", name: "", percent: "", amount: "2.50" }] };
    expect(expenseProblem(unnamed)).toMatch(/name/);
    const empty = { ...base, taxes: [{ id: "t1", name: "", percent: "", amount: "" }] };
    expect(expenseProblem(empty)).toBeNull();
    expect(expenseValuesToPayload(empty)).toMatchObject({ amount: "100.00", taxName1: null });
  });

  it("opens with what was typed in the quick panel", () => {
    const v = expenseValuesFromDraft(newExpenseValues("2026-12-18", null), {
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      date: "2026-12-10",
      notes: "Printer paper",
      amount: "105.00",
      amountIncludesTax: true,
      currencyCode: "CAD",
      tax: { name: "GST", percent: "5", amount: "" },
      clientSourceId: "c-1",
      projectSourceId: "p-1",
      billable: true,
      receipt: null,
    });
    expect(v).toMatchObject({
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      date: "2026-12-10",
      description: "Printer paper",
      currencyCode: "CAD",
      clientSourceId: "c-1",
      projectSourceId: "p-1",
      billable: true,
    });
    expect(v.taxes).toMatchObject([{ name: "GST", percent: "5", amount: "5.00" }]);
    expect(expenseValuesToPayload(v).amount).toBe("105.00");
  });
});

// Issue #416: the message is shown on the field it's about.
describe("expense validation fields", () => {
  it("names the field each problem is about", () => {
    const base = { ...newExpenseValues("2026-12-18", null), vendor: "Acme Inc.", amount: "10" };
    expect(expenseFieldProblem(base)).toBeNull();
    expect(expenseFieldProblem({ ...base, vendor: " " })?.field).toBe("vendor");
    expect(expenseFieldProblem({ ...base, amount: "0" })?.field).toBe("amount");
    expect(expenseFieldProblem({ ...base, billable: true, markupPercent: "5000" })).toMatchObject({
      field: "markup",
      message: "Markup must be between 0 and 1000%.",
    });
    expect(expenseProblem({ ...base, vendor: "" })).toBe("Enter the merchant or vendor.");
  });
});
