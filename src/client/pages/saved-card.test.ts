import { describe, expect, it } from "vite-plus/test";
import { autoPayDeclinedText, failureReason } from "./saved-card";

describe("AutoPay banner", () => {
  // Was a bug: "…pay with the invoice's link.. It won't be retried automatically".
  it("doesn't double the full stop after a message that has one", () => {
    expect(
      failureReason(
        "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
      ),
    ).toBe(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link",
    );
    expect(failureReason("Your card was declined")).toBe("Your card was declined");
    expect(failureReason(null)).toBe("the payment didn't go through");
    expect(failureReason("  ")).toBe("the payment didn't go through");
  });

  // Was a nit: "…pay with the invoice's link. It won't be retried automatically; the client can pay
  // with the invoice's link."
  it("says to use the invoice's link once", () => {
    const old = autoPayDeclinedText(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
    );
    expect(old.match(/invoice's link/g)).toHaveLength(1);
    expect(
      autoPayDeclinedText("The client's bank wants them to confirm this payment themselves."),
    ).toBe(
      "AutoPay declined: The client's bank wants them to confirm this payment themselves. It won't be retried automatically; the client can pay with the invoice's link.",
    );
  });
});
