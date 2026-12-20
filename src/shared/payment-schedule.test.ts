import { describe, expect, it } from "vite-plus/test";
import { chosenAmountError, paymentChoices } from "./deposit";
import {
  addMonths,
  convertedSchedule,
  evenSchedule,
  installmentAmountsMinor,
  invoicePaymentSchedule,
  nextInstallment,
  normalizePaymentSchedule,
  resizedInstallments,
  scheduleProgress,
  validatePaymentSchedule,
} from "./payment-schedule";
import type { PaymentSchedule } from "./payment-schedule";

const pct = (...rows: Array<[string, string]>): PaymentSchedule => ({
  mode: "percent",
  installments: rows.map(([dueDate, value]) => ({ dueDate, value })),
});
const amt = (...rows: Array<[string, string]>): PaymentSchedule => ({
  mode: "amount",
  installments: rows.map(([dueDate, value]) => ({ dueDate, value })),
});

describe("validatePaymentSchedule", () => {
  it("takes 2 to 12 installments, dated forward, adding up to the invoice", () => {
    expect(validatePaymentSchedule(pct(["2027-01-01", "50"], ["2027-02-01", "50"]), 10000)).toBe(
      null,
    );
    expect(validatePaymentSchedule(pct(["2027-01-01", "100"]), 10000)).toMatch(/2 to 12/);
    expect(validatePaymentSchedule(evenSchedule(12, "2027-01-01"), 10000)).toBe(null);
    const thirteen = evenSchedule(12, "2027-01-01");
    thirteen.installments.push({ dueDate: "2028-06-01", value: "1" });
    expect(validatePaymentSchedule(thirteen, 10000)).toMatch(/2 to 12/);
    expect(validatePaymentSchedule(pct(["2027-02-01", "50"], ["2027-01-01", "50"]), 1)).toMatch(
      /after installment 1/,
    );
    expect(validatePaymentSchedule(pct(["", "50"], ["2027-01-01", "50"]), 1)).toMatch(/due date/);
    expect(validatePaymentSchedule(pct(["2027-01-01", "60"], ["2027-02-01", "50"]), 1)).toMatch(
      /100%/,
    );
    expect(
      validatePaymentSchedule(
        pct(["2027-01-01", "33.33"], ["2027-02-01", "33.33"], ["2027-03-01", "33.34"]),
        1,
      ),
    ).toBe(null);
    expect(validatePaymentSchedule(amt(["2027-01-01", "40"], ["2027-02-01", "60"]), 10000)).toBe(
      null,
    );
    expect(validatePaymentSchedule(amt(["2027-01-01", "40"], ["2027-02-01", "50"]), 10000)).toMatch(
      /90.00, not the invoice total of 100.00/,
    );
    expect(validatePaymentSchedule(amt(["2027-01-01", "0"], ["2027-02-01", "100"]), 10000)).toMatch(
      /needs an amount/,
    );
  });
});

describe("installmentAmountsMinor", () => {
  it("rounds percents and gives the last installment what's left", () => {
    expect(installmentAmountsMinor(evenSchedule(3, "2027-01-01"), 10000)).toEqual([
      3333, 3333, 3334,
    ]);
    expect(installmentAmountsMinor(pct(["a", "25"], ["b", "75"]), 999)).toEqual([250, 749]);
  });

  it("fits fixed amounts that no longer add up, from the last installment back", () => {
    expect(installmentAmountsMinor(amt(["a", "40"], ["b", "60"]), 12000)).toEqual([4000, 8000]);
    expect(installmentAmountsMinor(amt(["a", "40"], ["b", "60"]), 3000)).toEqual([3000, 0]);
  });
});

describe("scheduleProgress", () => {
  const schedule = amt(["2027-01-01", "40"], ["2027-02-01", "60"]);

  it("pays installments in order and marks late ones overdue", () => {
    const rows = scheduleProgress({
      schedule,
      baseMinor: 10000,
      coveredMinor: 0,
      today: "2027-01-02",
    });
    expect(rows.map((r) => [r.status, r.dueMinor])).toEqual([
      ["overdue", 4000],
      ["due", 6000],
    ]);
    const after = scheduleProgress({
      schedule,
      baseMinor: 10000,
      coveredMinor: 5000,
      today: "2026-12-01",
    });
    expect(after.map((r) => [r.status, r.paidMinor, r.dueMinor])).toEqual([
      ["paid", 4000, 0],
      ["partial", 1000, 5000],
    ]);
    expect(nextInstallment(after)?.position).toBe(2);
    const paid = scheduleProgress({ schedule, baseMinor: 10000, coveredMinor: 10000, today: "x" });
    expect(nextInstallment(paid)).toBe(null);
  });

  it("adds a late fee to the installment that was late, else the last", () => {
    const base = { schedule, baseMinor: 10000, coveredMinor: 0, today: "2026-12-01" };
    expect(
      scheduleProgress({ ...base, lateFeeMinor: 500, lateFeeInstallment: 1 }).map(
        (r) => r.amountMinor,
      ),
    ).toEqual([4500, 6000]);
    expect(scheduleProgress({ ...base, lateFeeMinor: 500 }).map((r) => r.amountMinor)).toEqual([
      4000, 6500,
    ]);
  });
});

describe("reading a schedule", () => {
  it("reads the saved shape, or FreshBooks-style snake case, from raw JSON or a string", () => {
    expect(
      invoicePaymentSchedule({
        paymentSchedule: { mode: "amount", installments: [{ dueDate: "2027-01-01", value: 10 }] },
      }),
    ).toEqual({ mode: "amount", installments: [{ dueDate: "2027-01-01", value: "10" }] });
    expect(
      normalizePaymentSchedule(
        JSON.stringify({ installments: [{ due_date: "2027-01-01", percent: "50" }] }),
      ),
    ).toEqual({ mode: "percent", installments: [{ dueDate: "2027-01-01", value: "50" }] });
    expect(invoicePaymentSchedule({})).toBe(null);
    expect(normalizePaymentSchedule({ installments: [] })).toBe(null);
  });

  it("spaces an even split a month apart, keeping to the month's end", () => {
    expect(evenSchedule(2, "2027-01-31").installments).toEqual([
      { dueDate: "2027-01-31", value: "50" },
      { dueDate: "2027-02-28", value: "50" },
    ]);
    expect(addMonths("2027-11-15", 3)).toBe("2028-02-15");
  });
});

describe("paying an installment", () => {
  it("lets the client pay the next installment, the balance, or (partial payments on) an amount", () => {
    const choices = paymentChoices({
      outstandingMinor: 10000,
      paidMinor: 0,
      depositMinor: 0,
      allowPartial: false,
      installment: { dueMinor: 4000, position: 1, count: 2, dueDate: "2027-01-01" },
    });
    expect(chosenAmountError(choices, 4000)).toBe(null);
    expect(chosenAmountError(choices, 10000)).toBe(null);
    expect(chosenAmountError(choices, 3000)).toMatch(/next installment/);
    expect(chosenAmountError({ ...choices, allowPartial: true }, 3000)).toBe(null);
    expect(
      paymentChoices({
        outstandingMinor: 1000,
        paidMinor: 0,
        depositMinor: 0,
        allowPartial: false,
        installment: { dueMinor: 4000, position: 1, count: 2, dueDate: "2027-01-01" },
      }).installment?.dueMinor,
    ).toBe(1000);
  });
});

// #314: the editor's schedule controls, and the API's percent check.
describe("editing a schedule (#314)", () => {
  it("accepts percents kept to 4 decimals that add up to exactly 100", () => {
    expect(
      validatePaymentSchedule(
        pct(["2027-01-01", "33.3333"], ["2027-02-01", "33.3333"], ["2027-03-01", "33.3334"]),
        1,
      ),
    ).toBe(null);
    expect(
      validatePaymentSchedule(
        pct(["2027-01-01", "33.3333"], ["2027-02-01", "33.3333"], ["2027-03-01", "33.3333"]),
        1,
      ),
    ).toMatch(/100%/);
  });

  it("adds installments a month apart, in order, when the count goes up by more than one", () => {
    const two = [
      { dueDate: "2027-01-15", value: "50" },
      { dueDate: "2027-02-15", value: "50" },
    ];
    const four = resizedInstallments(two, evenSchedule(4, "2027-01-15").installments);
    expect(four.map((i) => i.dueDate)).toEqual([
      "2027-01-15",
      "2027-02-15",
      "2027-03-15",
      "2027-04-15",
    ]);
    expect(four.map((i) => i.value)).toEqual(["25", "25", "25", "25"]);
    expect(validatePaymentSchedule({ mode: "percent", installments: four }, 1)).toBe(null);
    // The second date moved to Jun 15 first: the new ones follow it.
    const moved = resizedInstallments(
      [two[0], { dueDate: "2027-06-15", value: "50" }],
      evenSchedule(4, "2027-01-15").installments,
    );
    expect(moved.map((i) => i.dueDate)).toEqual([
      "2027-01-15",
      "2027-06-15",
      "2027-07-15",
      "2027-08-15",
    ]);
    // Going down keeps the first dates.
    expect(
      resizedInstallments(four, evenSchedule(2, "2027-01-15").installments).map((i) => i.dueDate),
    ).toEqual(["2027-01-15", "2027-02-15"]);
  });

  it("switches Flat Amount to % adding up to exactly 100, and back", () => {
    const flat = amt(["2027-01-01", "100.00"], ["2027-02-01", "100.00"], ["2027-03-01", "100.00"]);
    const percent = convertedSchedule(flat, "percent", 30000);
    expect(percent.installments.map((i) => i.value)).toEqual(["33.33", "33.33", "33.34"]);
    expect(validatePaymentSchedule(percent, 30000)).toBe(null);
    const back = convertedSchedule(percent, "amount", 30000);
    expect(back.installments.map((i) => i.value)).toEqual(["100.00", "100.00", "100.00"]);
    expect(validatePaymentSchedule(back, 30000)).toBe(null);
    expect(convertedSchedule(flat, "amount", 30000)).toBe(flat);
  });

  it("keeps an even split even with odd cents, both ways", () => {
    const thirds = evenSchedule(3, "2027-01-17");
    const flat = convertedSchedule(thirds, "amount", 108501);
    expect(flat.installments.map((i) => i.value)).toEqual(["361.67", "361.67", "361.67"]);
    const uneven: PaymentSchedule = {
      mode: "amount",
      installments: [
        { dueDate: "2027-01-17", value: "361.63" },
        { dueDate: "2027-02-17", value: "361.63" },
        { dueDate: "2027-03-17", value: "361.75" },
      ],
    };
    const percent = convertedSchedule(uneven, "percent", 108501);
    expect(percent.installments.map((i) => i.value)).toEqual(["33.33", "33.33", "33.34"]);
    expect(validatePaymentSchedule(percent, 108501)).toBe(null);
  });
});

describe("paying several installments at once (#314)", () => {
  const open = [
    { position: 1, dueDate: "2027-01-15", dueMinor: 40000 },
    { position: 2, dueDate: "2027-02-15", dueMinor: 30000 },
    { position: 3, dueDate: "2027-03-15", dueMinor: 30000 },
  ];
  const choices = paymentChoices({
    outstandingMinor: 100000,
    paidMinor: 0,
    depositMinor: 0,
    allowPartial: false,
    installment: { dueMinor: 40000, position: 1, count: 3, dueDate: "2027-01-15" },
    openInstallments: open,
  });

  it("takes the next installment plus the ones after it, in order", () => {
    expect(chosenAmountError(choices, 40000)).toBe(null);
    expect(chosenAmountError(choices, 70000)).toBe(null);
    expect(chosenAmountError(choices, 100000)).toBe(null);
    // Installments 2 and 3 without 1: payments count toward the installments in order.
    expect(chosenAmountError(choices, 60000)).toMatch(/next installment/);
  });
});

describe("a deposit with partial payments on (#314)", () => {
  it("asks for the full deposit before any smaller amount", () => {
    const choices = paymentChoices({
      outstandingMinor: 100000,
      paidMinor: 0,
      depositMinor: 30000,
      allowPartial: true,
    });
    expect(choices.minimumMinor).toBe(30000);
    expect(chosenAmountError(choices, 5000)).toMatch(/between 300.00/);
    expect(chosenAmountError(choices, 30000)).toBe(null);
    expect(chosenAmountError(choices, 45000)).toBe(null);
    // Paid: back to the usual minimum.
    expect(
      paymentChoices({
        outstandingMinor: 70000,
        paidMinor: 30000,
        depositMinor: 30000,
        allowPartial: true,
      }).minimumMinor,
    ).toBe(50);
  });
});
