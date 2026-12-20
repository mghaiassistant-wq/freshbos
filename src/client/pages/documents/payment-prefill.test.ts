import { describe, expect, it } from "vite-plus/test";
import { paymentPrefill } from "./payment-prefill";

const today = "2026-03-01";
const schedule = {
  mode: "percent",
  installments: [
    { dueDate: "2026-02-01", value: "25" },
    { dueDate: "2026-03-01", value: "25" },
    { dueDate: "2026-04-01", value: "50" },
  ],
};

describe("Add a Payment's amount (#360 item 11)", () => {
  it("is the full balance on an ordinary invoice", () => {
    expect(paymentPrefill({ rawJson: {}, amount: "1000", outstanding: "600", today })).toEqual({
      amount: 600,
      kind: "balance",
    });
    expect(paymentPrefill({ rawJson: {}, amount: "1000", outstanding: "0", today }).amount).toBe(0);
  });

  it("is the deposit still due while the deposit isn't paid", () => {
    const raw = { depositPercent: 30 };
    expect(paymentPrefill({ rawJson: raw, amount: "1000", outstanding: "1000", today })).toEqual({
      amount: 300,
      kind: "deposit",
    });
    // $100 paid toward the deposit: $200 of it left.
    expect(paymentPrefill({ rawJson: raw, amount: "1000", outstanding: "900", today })).toEqual({
      amount: 200,
      kind: "deposit",
    });
    // Deposit paid: the rest of the balance.
    expect(paymentPrefill({ rawJson: raw, amount: "1000", outstanding: "700", today })).toEqual({
      amount: 700,
      kind: "balance",
    });
    // A flat deposit.
    expect(
      paymentPrefill({
        rawJson: { depositAmount: 250 },
        amount: "1000",
        outstanding: "1000",
        today,
      }).amount,
    ).toBe(250);
  });

  it("is the next installment of a payment schedule", () => {
    const raw = { paymentSchedule: schedule };
    expect(paymentPrefill({ rawJson: raw, amount: "1000", outstanding: "1000", today })).toEqual({
      amount: 250,
      kind: "installment",
      position: 1,
      count: 3,
    });
    // First installment paid, $50 of the second: $200 left on the second.
    expect(
      paymentPrefill({ rawJson: raw, amount: "1000", outstanding: "700", today }),
    ).toMatchObject({ amount: 200, kind: "installment", position: 2 });
    // Only the last installment left: that's the balance.
    expect(
      paymentPrefill({ rawJson: raw, amount: "1000", outstanding: "500", today }),
    ).toMatchObject({ amount: 500, kind: "balance", position: 3 });
  });
});

describe("Add a Payment's deposit with a late fee (#427, reported by tommyent)", () => {
  it("leaves the late fee out of a percentage deposit, as the client portal does", () => {
    const lines = [
      { name: "Consulting", rate: 1000, qty: 1 },
      { name: "Late fee", rate: 50, qty: 1, lateFee: true },
    ];
    expect(
      paymentPrefill({
        rawJson: { depositPercent: 30 },
        lines,
        amount: "1050",
        outstanding: "1050",
        today,
      }),
    ).toEqual({ amount: 300, kind: "deposit" });
  });
});
