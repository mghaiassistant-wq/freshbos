import { describe, expect, it } from "vite-plus/test";
import {
  expenseEntryTotals,
  expenseTaxesForEntry,
  expenseTaxesOnSubtotal,
  expenseTotals,
  splitExpenseTotal,
} from "./expense-tax";

describe("expenseTaxesOnSubtotal rounding", () => {
  it("rounds half away from zero in cents", () => {
    const amounts = (subtotal: string | number, percent: string | number) =>
      expenseTaxesOnSubtotal(subtotal, [{ percent }])[0].amount;
    expect(amounts(100, "8.5")).toBe("8.50");
    expect(amounts("42.50", 19)).toBe("8.08");
    expect(amounts(50, "14.975")).toBe("7.49");
  });

  it("charges a compound tax on the subtotal plus the primary tax", () => {
    const isCompound = (n: string) => n === "QST";
    const taxes = expenseTaxesOnSubtotal(
      100,
      [
        { name: "GST", percent: 5 },
        { name: "QST", percent: 10 },
      ],
      isCompound,
    );
    expect(taxes.map((t) => t.amount)).toEqual(["5.00", "10.50"]);
  });
});

describe("expenseTaxesOnSubtotal (the full form)", () => {
  it("recalculates taxes with a rate and keeps fixed amounts", () => {
    const taxes = expenseTaxesOnSubtotal(50, [
      { id: "a", name: "GST", percent: "5", amount: "0.00" },
      { id: "b", name: "Levy", percent: "", amount: "1.25" },
    ]);
    expect(taxes).toEqual([
      { id: "a", name: "GST", percent: "5", amount: "2.50" },
      { id: "b", name: "Levy", percent: "", amount: "1.25" },
    ]);
  });

  it("gives two taxes on the same subtotal", () => {
    const taxes = expenseTaxesOnSubtotal("50", [
      { name: "GST", percent: 5 },
      { name: "PST", percent: 7 },
    ]);
    expect(taxes.map((t) => t.amount)).toEqual(["2.50", "3.50"]);
    expect(expenseTotals("50", taxes)).toEqual({
      subtotal: "50.00",
      tax: "6.00",
      total: "56.00",
    });
  });
});

describe("splitExpenseTotal (the quick-edit drawer)", () => {
  // QA bug: changing the drawer's total to 217 with Sales Tax 8.5% kept the old 8.50 tax.
  it("backs the tax out of a new total", () => {
    const r = splitExpenseTotal("217", [{ name: "Sales Tax", percent: "8.5", amount: "8.50" }]);
    expect([r.subtotal, r.tax, r.total]).toEqual(["200.00", "17.00", "217.00"]);
    expect(r.taxes[0]).toEqual({ name: "Sales Tax", percent: "8.5", amount: "17.00" });
  });

  it("splits two rates and always adds back up to the total", () => {
    const r = splitExpenseTotal(56, [
      { name: "GST", percent: 5 },
      { name: "PST", percent: 7 },
    ]);
    expect([r.subtotal, ...r.taxes.map((t) => t.amount)]).toEqual(["50.00", "2.50", "3.50"]);
    for (const total of ["0.01", "1.00", "9.99", "133.94", "1234.57"]) {
      const s = splitExpenseTotal(total, [{ percent: "13" }, { percent: "14.975" }]);
      expect(expenseTotals(s.subtotal, s.taxes).total).toBe(s.total);
    }
  });

  it("takes fixed tax amounts off first", () => {
    const r = splitExpenseTotal("111.25", [
      { name: "VAT", percent: "10" },
      { name: "Levy", percent: null, amount: "1.25" },
    ]);
    expect([r.subtotal, r.taxes[0].amount, r.taxes[1].amount]).toEqual(["100.00", "10.00", "1.25"]);
  });

  it("backs a compound tax out of the total", () => {
    const isCompound = (n: string) => n === "QST";
    const r = splitExpenseTotal(
      "115.50",
      [
        { name: "GST", percent: 5 },
        { name: "QST", percent: 10 },
      ],
      isCompound,
    );
    expect([r.subtotal, ...r.taxes.map((t) => t.amount)]).toEqual(["100.00", "5.00", "10.50"]);
  });

  // #315: the form and POST /api/resources/expenses split 115.49 the same way (100.01 / 5.00 / 10.48).
  it("splits a tax-included compound total the way the API does", () => {
    const isCompound = (n: string) => n === "QST";
    const r = splitExpenseTotal(
      "115.49",
      [
        { name: "GST", percent: 5 },
        { name: "QST", percent: 9.975 },
      ],
      isCompound,
    );
    expect([r.subtotal, ...r.taxes.map((t) => t.amount)]).toEqual(["100.01", "5.00", "10.48"]);
  });

  it("with no taxes the subtotal is the total", () => {
    expect(splitExpenseTotal("42", [])).toMatchObject({ subtotal: "42.00", tax: "0.00" });
  });

  it("returns a negative subtotal when fixed taxes are more than the total", () => {
    expect(Number(splitExpenseTotal("1", [{ amount: "5" }]).subtotal)).toBeLessThan(0);
  });
});

describe("expense form: amount includes tax", () => {
  const gstPst = [
    { name: "GST", percent: "5", amount: "" },
    { name: "PST", percent: "7", amount: "" },
  ];

  it("backs both taxes out of a receipt total (56.00 → 50 + 2.50 + 3.50)", () => {
    const taxes = expenseTaxesForEntry("56.00", gstPst, true);
    expect(taxes.map((t) => t.amount)).toEqual(["2.50", "3.50"]);
    expect(expenseEntryTotals("56.00", taxes, true)).toEqual({
      subtotal: "50.00",
      tax: "6.00",
      total: "56.00",
    });
  });

  it("keeps the total to the cent when the split rounds (10.00 → 8.92 + 0.45 + 0.63)", () => {
    const taxes = expenseTaxesForEntry("10.00", gstPst, true);
    expect(taxes.map((t) => t.amount)).toEqual(["0.45", "0.63"]);
    expect(expenseEntryTotals("10.00", taxes, true)).toEqual({
      subtotal: "8.92",
      tax: "1.08",
      total: "10.00",
    });
  });

  it("adds the taxes on top when the amount is the subtotal (112.00 → 125.44)", () => {
    const taxes = expenseTaxesForEntry("112.00", gstPst, false);
    expect(expenseEntryTotals("112.00", taxes, false).total).toBe("125.44");
  });

  it("leaves the taxes alone until an amount is typed", () => {
    expect(expenseTaxesForEntry("", gstPst, true).map((t) => t.amount)).toEqual(["", ""]);
  });
});
