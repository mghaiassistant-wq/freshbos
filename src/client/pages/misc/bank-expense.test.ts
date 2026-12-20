import { describe, expect, it } from "vite-plus/test";
import {
  bankExpensePayload,
  bankExpenseProblem,
  hasCategorySuggestion,
  initialBankExpenseValues,
  shouldPrefillAiCategory,
  suggestionSourceLabel,
} from "./bank-expense";

const suggestion = {
  transactionSourceId: "tx1",
  date: "2026-03-05",
  amount: "105.00",
  currencyCode: "USD",
  vendor: "Example Paper Co.",
  notes: "EXAMPLE PAPER 001",
  categorySourceId: "cat-1",
  categoryName: "Office Supplies",
  source: "merchant:example paper",
  suggested: true,
  taxName1: "GST",
  taxPercent1: "5",
};

describe("Create expense dialog", () => {
  it("starts from the suggestion and sends the choices", () => {
    const v = initialBankExpenseValues(suggestion);
    expect(v).toMatchObject({ categorySourceId: "cat-1", tax: "GST|5", billable: false });
    expect(bankExpenseProblem(v)).toBeNull();
    expect(bankExpensePayload(v)).toEqual({
      categorySourceId: "cat-1",
      vendor: "Example Paper Co.",
      notes: "EXAMPLE PAPER 001",
      taxName1: "GST",
      taxPercent1: "5",
      clientSourceId: null,
      projectSourceId: null,
      billable: false,
    });
    expect(bankExpensePayload({ ...v, tax: "" })).toMatchObject({
      taxName1: null,
      taxPercent1: null,
    });
    expect(
      bankExpensePayload({ ...v, clientSourceId: "c1", billable: true, markupPercent: "10" }),
    ).toMatchObject({ clientSourceId: "c1", billable: true, markupPercent: "10" });
  });

  it("needs a category, and a client to bill", () => {
    const v = initialBankExpenseValues({ ...suggestion, categorySourceId: null, suggested: false });
    expect(bankExpenseProblem(v)).toBe("Choose a category.");
    expect(bankExpenseProblem({ ...v, categorySourceId: "c", billable: true })).toBe(
      "Choose the client to bill.",
    );
  });

  it("offers one click only with a real suggestion", () => {
    expect(hasCategorySuggestion({ categoryName: "Travel", reviewReason: null })).toBe(true);
    expect(hasCategorySuggestion({ categoryName: "Uncategorized", reviewReason: null })).toBe(
      false,
    );
    expect(
      hasCategorySuggestion({ categoryName: "Uncategorized Expenses", reviewReason: null }),
    ).toBe(false);
    expect(hasCategorySuggestion({ categoryName: "", reviewReason: null })).toBe(false);
    expect(hasCategorySuggestion({ categoryName: "Travel", reviewReason: "transfer" })).toBe(false);
    expect(suggestionSourceLabel("plaid:TRAVEL")).toBe("from the bank's category");
    expect(suggestionSourceLabel("none")).toBe("");
  });
});

describe("AI category in the Create expense dialog (#288)", () => {
  const ai = {
    available: true,
    categorySourceId: "cat-9",
    categoryName: "Travel",
    probability: 0.93,
    model: "@cf/cloudflare/clef",
    confident: true,
    reason: "93% sure",
    cached: false,
  };
  it("pre-fills only a confident pick when the rules found nothing and nothing was chosen", () => {
    expect(shouldPrefillAiCategory({ suggested: false }, ai, "")).toBe(true);
    expect(shouldPrefillAiCategory({ suggested: true }, ai, "")).toBe(false);
    expect(shouldPrefillAiCategory({ suggested: false }, ai, "cat-1")).toBe(false);
    expect(shouldPrefillAiCategory({ suggested: false }, { ...ai, confident: false }, "")).toBe(
      false,
    );
    expect(shouldPrefillAiCategory({ suggested: false }, undefined, "")).toBe(false);
  });
});
