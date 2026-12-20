import { describe, expect, it } from "vite-plus/test";
import { normalizeOnlineStatus, refundedAmountOf } from "./online-payment-list";

describe("online payment status", () => {
  it("lists a partly refunded payment as partially refunded, not refunded", () => {
    expect(normalizeOnlineStatus("partially_refunded", "Unknown")).toBe("Partially Refunded");
    expect(normalizeOnlineStatus("refunded", "Unknown")).toBe("Refunded");
    expect(normalizeOnlineStatus("paid", "Unknown")).toBe("Succeeded");
    expect(normalizeOnlineStatus("", "Succeeded")).toBe("Succeeded");
    expect(normalizeOnlineStatus("mystery", "Succeeded")).toBe("Unknown");
  });

  it("reads the refunded amount from the order", () => {
    expect(refundedAmountOf({ refunded_amount: "15.00" })).toBe("15.00");
    expect(refundedAmountOf({ refunded_amount: "0.00" })).toBeNull();
    expect(refundedAmountOf({})).toBeNull();
    expect(refundedAmountOf(null)).toBeNull();
  });
});
