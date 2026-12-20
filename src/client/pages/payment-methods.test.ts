import { describe, expect, it } from "vite-plus/test";
import { PAYMENT_METHODS, paymentMethodFilterOptions, paymentMethodOptions } from "./forms";

describe("paymentMethodOptions", () => {
  it("offers manual payment methods including Other", () => {
    const values = PAYMENT_METHODS.map((o) => o.value);
    expect(values).toContain("Other");
    expect(values).not.toContain("Stripe");
    expect(values).not.toContain("Credit Note");
    expect(paymentMethodOptions("Other")).toBe(PAYMENT_METHODS);
    expect(paymentMethodOptions("")).toBe(PAYMENT_METHODS);
    expect(paymentMethodOptions(null)).toBe(PAYMENT_METHODS);
  });

  it("keeps an existing payment's older or imported type", () => {
    for (const older of ["VISA", "MASTERCARD", "AMEX", "Credit", "Debit", "Stripe"]) {
      const values = paymentMethodOptions(older).map((o) => o.value);
      expect(values).toContain("Other");
      expect(values[values.length - 1]).toBe(older);
    }
  });
});

describe("paymentMethodFilterOptions", () => {
  it("lists manual types first, then any extra stored types and the active filter", () => {
    const values = paymentMethodFilterOptions(
      ["Bank Transfer", "check", "VISA", "Credit", " ", null, "visa", "Stripe"],
      "MASTERCARD",
    ).map((o) => o.value);
    expect(values).toEqual([
      ...PAYMENT_METHODS.map((o) => o.value),
      "VISA",
      "Credit",
      "Stripe",
      "MASTERCARD",
    ]);
  });

  it("does not duplicate an active filter already matched case-insensitively", () => {
    const values = paymentMethodFilterOptions(["VISA"], "other").map((o) => o.value);
    expect(values).toEqual([...PAYMENT_METHODS.map((o) => o.value), "VISA"]);
  });
});
