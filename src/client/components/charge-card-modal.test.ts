import { describe, expect, it } from "vite-plus/test";
import {
  ANOTHER_PAYMENT_STARTED,
  defaultChargeChoice,
  PAID_ANOTHER_WAY,
  queriesChangedByCharge,
  savedMethodText,
  typedChargeFailure,
  typedChargeOutcome,
  pendingCheckMessage,
  chargeAmountError,
} from "./charge-card-modal";

describe("Charge Card", () => {
  it("refreshes the open invoice, not only the lists, after a charge", () => {
    const keys = queriesChangedByCharge("inv-1");
    // The invoice page reads ["resource", "invoices", id] (useResource in src/client/lib/api.ts).
    expect(keys).toContainEqual(["resource", "invoices", "inv-1"]);
    expect(keys).toContainEqual(["resources", "invoices"]);
    expect(keys).toContainEqual(["resources", "payments"]);
  });
});

describe("Charge Card with a saved method", () => {
  const base = {
    available: true,
    reason: null,
    publishableKey: "pk_test_x",
    outstanding: "100.00",
    currencyCode: "USD",
    canSaveCard: true,
  };
  const visa = {
    kind: "card" as const,
    brand: "visa",
    last4: "4242",
    expMonth: 3,
    expYear: 2030,
    label: "Visa ending 4242",
    expired: false,
  };

  it("opens on the card on file, and on a new card when there's none or it can't be charged", () => {
    expect(defaultChargeChoice({ ...base, savedMethod: visa })).toBe("saved");
    expect(defaultChargeChoice({ ...base, savedMethod: null })).toBe("new");
    expect(defaultChargeChoice({ ...base, savedMethod: { ...visa, expired: true } })).toBe("new");
    expect(
      defaultChargeChoice({
        ...base,
        savedMethod: visa,
        pendingCharge: { card: "Visa ending 4242", method: "card" },
      }),
    ).toBe("new");
  });

  it("names the card with its expiry, and a bank account by its label", () => {
    expect(savedMethodText(visa)).toBe("Visa ending 4242 · expires 03/2030");
    expect(savedMethodText({ ...visa, expired: true })).toBe("Visa ending 4242 · expired 03/2030");
    expect(
      savedMethodText({
        ...visa,
        kind: "bank",
        brand: "bank",
        expMonth: null,
        expYear: null,
        label: "Bank account ending 6789",
      }),
    ).toBe("Bank account ending 6789");
  });
});

describe("Charge Card with a typed card", () => {
  it("says the invoice was paid another way only when nothing is left to pay (#632, #659)", () => {
    const raw =
      "This PaymentIntent's payment_method could not be updated because it has a status of canceled.";
    expect(typedChargeFailure("canceled", raw, "0.00")).toBe(PAID_ANOTHER_WAY);
    expect(PAID_ANOTHER_WAY).toMatch(/nothing was charged/);
    // The client only opened their payment page, or another form started a charge: still owed.
    expect(typedChargeFailure("canceled", raw, "100.00")).toBe(ANOTHER_PAYMENT_STARTED);
    expect(ANOTHER_PAYMENT_STARTED).toMatch(/still unpaid/);
    expect(typedChargeFailure("canceled", raw, null)).toBe(ANOTHER_PAYMENT_STARTED);
    // A decline is still Stripe's own message.
    expect(typedChargeFailure("requires_payment_method", "Your card was declined.", "100.00")).toBe(
      "Your card was declined.",
    );
    expect(typedChargeFailure(null, "Your card was declined.")).toBe("Your card was declined.");
  });
});

describe("Charge Card after Stripe.js reports an error (#659)", () => {
  it("closes as charged when the PaymentIntent went through, and keeps the request when unknown", () => {
    expect(typedChargeOutcome("succeeded")).toBe("charged");
    expect(typedChargeOutcome("processing")).toBe("processing");
    expect(typedChargeOutcome("requires_payment_method")).toBe("not_charged");
    expect(typedChargeOutcome("canceled")).toBe("not_charged");
    // Freshbos couldn't read it back: not known, so the next click reuses this charge.
    expect(typedChargeOutcome(null)).toBe("unknown");
  });
});

describe("Check with Stripe (#659)", () => {
  it("says what Stripe found", () => {
    expect(pendingCheckMessage("recorded")).toMatch(/recorded/);
    expect(pendingCheckMessage("cleared")).toMatch(/Nothing was charged/);
    expect(pendingCheckMessage("waiting")).toMatch(/Try again/);
  });
});

describe("Charge Card's amount (#764, #766)", () => {
  it("refuses zero, negatives, too much, three decimals and less than Stripe charges", () => {
    expect(chargeAmountError("", "33.33", "USD")).toBeNull();
    expect(chargeAmountError("0", "33.33", "USD")).toBe("Enter an amount greater than zero.");
    expect(chargeAmountError("-1", "33.33", "USD")).not.toBeNull();
    expect(chargeAmountError("40", "33.33", "USD")).toMatch(/up to/);
    expect(chargeAmountError("5.555", "33.33", "USD")).not.toBeNull();
    expect(chargeAmountError("0.49", "33.33", "USD")).toMatch(/less than/);
    expect(chargeAmountError("0.50", "33.33", "USD")).toBeNull();
    expect(chargeAmountError("49", "10000", "JPY")).toMatch(/less than/);
  });
});
