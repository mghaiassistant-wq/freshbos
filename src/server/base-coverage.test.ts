import { it, expect } from "vite-plus/test";
import { billTaxBases, billTaxes } from "./repositories/bill-tax";

const taxed = {
  amount: { amount: "100.00" },
  tax_name1: "GST",
  tax_percent1: "5",
  tax_amount1: { amount: "5.00" },
};
const exempt = { amount: "50" };
const pst = { amount: "20", taxName1: "PST", taxPercent1: "7", taxAmount1: "1.40" };

it("adds two taxed lines and ignores an intervening exempt line in either order", () => {
  const line = { subtotal: "40", taxName1: "GST", taxAmount1: "2", taxPercent1: "5" };
  for (const lines of [
    [taxed, exempt, line],
    [line, exempt, taxed],
  ]) {
    expect(billTaxBases({ lines }).get("GST")).toBe(14000);
  }
});
it("keeps distinct bases with a shared line, GST-only, PST-only and exempt purchases", () => {
  const both = { ...taxed, tax_name2: "PST", tax_percent2: "7", tax_amount2: "7" };
  const data = JSON.stringify({ lines: [both, taxed, pst, exempt] });
  expect(Object.fromEntries(billTaxBases(data))).toEqual({ GST: 20000, PST: 12000 });
  expect(billTaxes(data).map((t) => t.amountMinor)).toEqual([1000, 840]);
});
it("preserves a named positive-rate line where tax rounded to zero and one rounded up", () => {
  const zero = { ...taxed, amount: "0.09", tax_amount1: "0" };
  const cent = { ...taxed, amount: "0.10", tax_amount1: "0.01" };
  expect(billTaxBases({ lines: [taxed, zero, cent] }).get("GST")).toBe(10019);
});
it("keeps the source line base when reversing the rounded tax would change it", () => {
  expect(billTaxBases({ lines: [{ ...taxed, amount: "99.99" }] }).get("GST")).toBe(9999);
});
it("leaves an unallocated tax total unknown", () => {
  const data = { tax_amount: "5" };
  expect(billTaxBases(data).size).toBe(0);
  expect(billTaxes(data)[0].amountMinor).toBe(500);
});
it("leaves untaxed documents empty", () => {
  expect(billTaxBases({ lines: [exempt] }).size).toBe(0);
});
it("avoids partial totals when a line is missing data or tax is overridden", () => {
  for (const invalid of [
    { amount: undefined },
    { tax_percent1: null },
    { amount: "150" },
    { tax_percent1: "0" },
    { tax_amount1: null },
    { tax_percent1: "bad" },
  ]) {
    const lines = [taxed, { ...taxed, ...invalid }, taxed, pst];
    expect(Object.fromEntries(billTaxBases({ lines }))).toEqual({ GST: null, PST: 2000 });
  }
});
it("does not count a repeated name twice on a single line", () => {
  const lines = [{ ...taxed, tax_name2: "GST", tax_percent2: "5", tax_amount2: "5" }];
  expect(billTaxBases({ lines }).get("GST")).toBeNull();
});
it("bases a compound second tax on the line plus the first tax (#323)", () => {
  // 100 × 5% GST = 5.00; QST compounds: (100 + 5) × 9.975% = 10.47 (rounded half away from zero).
  const qst = { ...taxed, tax_name2: "QST", tax_percent2: "9.975", tax_amount2: "10.47" };
  const lines = [{ ...qst, compounded_tax: true }, exempt];
  expect(Object.fromEntries(billTaxBases({ lines }))).toEqual({ GST: 10000, QST: 10500 });
  // The same amount without the compound flag doesn't match the line's rate: unknown.
  expect(billTaxBases({ lines: [qst] }).get("QST")).toBeNull();
});
