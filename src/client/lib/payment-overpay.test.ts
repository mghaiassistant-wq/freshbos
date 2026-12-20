import { describe, expect, it } from "vite-plus/test";
import { overpaymentThousandths } from "./payment-overpay";

describe("overpaymentThousandths (#360)", () => {
  it("counts what a new payment pays past the balance", () => {
    expect(
      overpaymentThousandths({
        amount: "1200.00",
        invoiceSourceId: "i1",
        invoiceOutstanding: "1000.00",
        editing: null,
      }),
    ).toEqual({ owedThousandths: 1000000, extraThousandths: 200000 });
    expect(
      overpaymentThousandths({
        amount: "400",
        invoiceSourceId: "i1",
        invoiceOutstanding: "1000",
        editing: null,
      }).extraThousandths,
    ).toBe(0);
  });

  it("asks when a payment is edited upward past what the invoice owed", () => {
    // The issue's case: a $1,000 payment paid a $1,000 invoice in full; edited to $1,200.
    const edit = (amount: string) =>
      overpaymentThousandths({
        amount,
        invoiceSourceId: "i1",
        invoiceOutstanding: "0.00",
        editing: { invoiceSourceId: "i1", amount: "1000.00" },
      });
    expect(edit("1200.00")).toEqual({ owedThousandths: 1000000, extraThousandths: 200000 });
    expect(edit("1000.00").extraThousandths).toBe(0);
    expect(edit("800.00").extraThousandths).toBe(0);
  });

  it("doesn't count the old amount when the edit moves the payment to another invoice", () => {
    expect(
      overpaymentThousandths({
        amount: "600",
        invoiceSourceId: "i2",
        invoiceOutstanding: "500",
        editing: { invoiceSourceId: "i1", amount: "600" },
      }).extraThousandths,
    ).toBe(100000);
  });

  it("counts a KWD overpayment to the fils", () => {
    expect(
      overpaymentThousandths({
        amount: "38.983",
        invoiceSourceId: "i1",
        invoiceOutstanding: "38.982",
        editing: null,
      }),
    ).toEqual({ owedThousandths: 38982, extraThousandths: 1 });
  });
});
