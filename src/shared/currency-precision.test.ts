// One currency-precision rule for input, storage, document totals and display (R5 payments bug 2, #380).
import { describe, expect, it } from "vite-plus/test";
import { computeDocumentMath } from "./document-math";
import { requestedDepositMinor } from "./deposit";
import {
  minorStep,
  moneyAmountProblem,
  moneyDecimals,
  moneyFractionDigits,
  moneyText,
  roundMinorToCurrency,
} from "./money";
import { installmentAmountsMinor } from "./payment-schedule";

describe("moneyDecimals", () => {
  it("is 0 for whole-unit currencies (ISO and Stripe's ×100 ones), 3 for KWD and BHD, else 2", () => {
    for (const c of ["JPY", "jpy", "KRW", "CLP", "VND", "UGX", "ISK", "XOF", "MGA"])
      expect(moneyDecimals(c), c).toBe(0);
    for (const c of ["USD", "EUR", "CAD", "HUF", "TWD", "XYZ", null, undefined])
      expect(moneyDecimals(c), String(c)).toBe(2);
    for (const c of ["KWD", "BHD"]) expect(moneyDecimals(c), c).toBe(3);
    expect(minorStep("JPY")).toBe(100);
    expect(minorStep("USD")).toBe(1);
  });

  it("refuses decimals in a whole-unit currency, and keeps the 2-decimal rule elsewhere", () => {
    expect(moneyAmountProblem("1234.50", "JPY")).toMatch(/JPY amounts are whole numbers/);
    expect(moneyAmountProblem(100.5, "jpy")).toMatch(/JPY amounts are whole numbers/);
    expect(moneyAmountProblem("100000.50", "UGX")).toMatch(/UGX/);
    expect(moneyAmountProblem("1234", "JPY")).toBeNull();
    expect(moneyAmountProblem("1234.00", "JPY")).toBeNull();
    expect(moneyAmountProblem("1234.50", "USD")).toBeNull();
    expect(moneyAmountProblem("1.005", "USD")).toMatch(/2 decimal places/);
    expect(moneyAmountProblem("10.005", "KWD")).toBeNull();
    expect(moneyAmountProblem("10.0051", "KWD")).toMatch(/3 decimal places/);
  });

  it("rounds, formats and shows amounts in the currency's decimals", () => {
    expect(roundMinorToCurrency(1_234_550, "JPY")).toBe(1_234_600);
    expect(roundMinorToCurrency(-150, "JPY")).toBe(-200);
    expect(roundMinorToCurrency(149, "JPY")).toBe(100);
    expect(roundMinorToCurrency(1234, "USD")).toBe(1234);
    expect(moneyText(12345, "JPY")).toBe("12345");
    expect(moneyText("999.5", "JPY")).toBe("1000");
    expect(moneyText(12.5, "USD")).toBe("12.50");
    expect(
      new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "JPY",
        ...moneyFractionDigits("JPY"),
      }).format(1234),
    ).toBe("¥1,234");
    expect(
      new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "KWD",
        ...moneyFractionDigits("KWD"),
      }).format(1000.125),
    ).toMatch(/^KWD\s1,000\.125$/);
  });
});

describe("document totals in whole-unit currencies", () => {
  it("rounds tax to whole units: 1,234 UGX + 18% is 1,456, not 1,456.12 (#380)", () => {
    const line = { qty: 1, unitCost: 1234, taxRate1: 18 };
    const ugx = computeDocumentMath([line], { currency: "UGX" });
    expect(ugx.tax1Minor).toEqual([22_200]);
    expect(ugx.totalMinor).toBe(145_600);
    // The same lines in USD keep the cents.
    expect(computeDocumentMath([line], { currency: "USD" }).totalMinor).toBe(145_612);
    expect(computeDocumentMath([line]).totalMinor).toBe(145_612);
  });

  it("rounds lines, discounts and compound tax to whole units, and they still add up", () => {
    const m = computeDocumentMath(
      [
        { qty: 1.5, unitCost: 333, taxRate1: 10, taxRate2: 5, compoundedTax: true },
        { qty: 1, unitCost: 0.4 },
        { qty: 3, unitCost: 101 },
      ],
      { currency: "JPY", discountPercent: 7.5 },
    );
    for (const v of [
      ...m.lineMinor,
      ...m.lineDiscountMinor,
      ...m.tax1Minor,
      ...m.tax2Minor,
      m.discountMinor,
      m.totalMinor,
    ])
      expect(v % 100).toBe(0);
    expect(m.lineMinor).toEqual([50_000, 0, 30_300]);
    expect(m.lineDiscountMinor.reduce((a, b) => a + b, 0)).toBe(m.discountMinor);
    expect(m.totalMinor).toBe(m.subtotalMinor - m.discountMinor + m.taxMinor);
    // A fixed discount with decimals is rounded to whole yen.
    expect(
      computeDocumentMath([{ qty: 1, unitCost: 1000 }], { currency: "JPY", discountAmount: "10.6" })
        .discountMinor,
    ).toBe(1_100);
  });

  it("makes deposits and installments whole units", () => {
    const raw = { depositPercent: 30 };
    expect(requestedDepositMinor(raw, 1_234_500, { currencyCode: "JPY" }).amountMinor).toBe(
      370_400,
    );
    expect(requestedDepositMinor(raw, 1_234_500).amountMinor).toBe(370_350);
    const schedule = {
      mode: "percent" as const,
      installments: [
        { value: "33.3333", dueDate: "2027-01-01" },
        { value: "33.3333", dueDate: "2027-02-01" },
        { value: "33.3334", dueDate: "2027-03-01" },
      ],
    };
    const amounts = installmentAmountsMinor(schedule, 1_000_000, "JPY");
    expect(amounts.every((a) => a % 100 === 0)).toBe(true);
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(1_000_000);
  });
});
