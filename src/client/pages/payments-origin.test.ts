import { describe, expect, it } from "vite-plus/test";
import { paymentOrigin } from "./payments";

const row = (extra: Record<string, unknown>) =>
  ({ sourceId: "p1", amount: "100.00", ...extra }) as Parameters<typeof paymentOrigin>[0];

describe("payment rows: online blue, manual green (#360 item 12)", () => {
  it("marks Stripe and PayPal payments as online", () => {
    for (const gateway of ["Stripe", "PayPal"])
      expect(paymentOrigin(row({ gateway }))).toEqual({
        kind: "online",
        color: "var(--blue)",
        label: "Online payment",
      });
    // A FreshBooks import's online payment carries its order instead.
    expect(paymentOrigin(row({ orderId: "42" })).kind).toBe("online");
  });

  it("marks payments entered by hand, and applied credit, as manual", () => {
    expect(paymentOrigin(row({ type: "Check" }))).toEqual({
      kind: "manual",
      color: "var(--green)",
      label: "Manual payment",
    });
    expect(paymentOrigin(row({ fromCredit: true, gateway: "Stripe" })).kind).toBe("manual");
    expect(paymentOrigin(row({ creditNoteSourceId: "c1" })).kind).toBe("manual");
  });
});
