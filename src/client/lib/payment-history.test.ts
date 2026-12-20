import { describe, expect, it } from "vite-plus/test";
import { paymentHistoryEntries, refundReasonLabel } from "./payment-history";

describe("paymentHistoryEntries", () => {
  it("keeps the payment at what was charged and lists each refund on its own", () => {
    const entries = paymentHistoryEntries({
      date: "2026-12-17",
      amount: "475.00",
      type: "Credit Card",
      rawJson: {
        original_amount: "522.50",
        refunded_amount: "47.50",
        stripe_refunds: [
          {
            id: "re_1",
            amount: "47.50",
            status: "succeeded",
            reason: "requested_by_customer",
            date: "2026-12-18",
            source: "freshbos",
          },
          // Not refunded (yet): no money went back.
          { id: "re_2", amount: "10.00", status: "pending", reason: null, date: "2026-12-18" },
        ],
      },
    });
    expect(entries).toEqual([
      { kind: "payment", date: "2026-12-17", amount: 522.5, detail: "Credit Card" },
      { kind: "refund", date: "2026-12-18", amount: 47.5, detail: "Requested by customer" },
    ]);
  });

  it("shows a payment without refunds as it is", () => {
    expect(paymentHistoryEntries({ date: "2026-12-01", amount: "100.00", type: "Cash" })).toEqual([
      { kind: "payment", date: "2026-12-01", amount: 100, detail: "Cash" },
    ]);
  });

  it("labels Stripe's refund reasons", () => {
    expect(refundReasonLabel("duplicate")).toBe("Duplicate");
    expect(refundReasonLabel("fraudulent")).toBe("Fraudulent");
    expect(refundReasonLabel(null)).toBeNull();
  });

  it("carries when the payment and refund were recorded, for ordering History", () => {
    const entries = paymentHistoryEntries({
      date: "2026-12-17",
      amount: "0.00",
      rawJson: {
        recorded_at: "2026-12-17T15:00:00.000Z",
        original_amount: "50.00",
        refunded_amount: "50.00",
        stripe_refunds: [
          {
            id: "r1",
            amount: "50.00",
            status: "succeeded",
            date: "2026-12-18",
            at: "2026-12-18T09:30:00.000Z",
          },
        ],
      },
    });
    expect(entries.map((e) => e.at)).toEqual([
      "2026-12-17T15:00:00.000Z",
      "2026-12-18T09:30:00.000Z",
    ]);
    // A backdated payment keeps its own date's place.
    const backdated = paymentHistoryEntries({
      date: "2026-12-01",
      amount: "10.00",
      rawJson: { recorded_at: "2026-12-17T15:00:00.000Z" },
    });
    expect(backdated[0].at).toBeUndefined();
  });

  it("keeps the time of a payment recorded late in the evening in the business's time zone", () => {
    // 10:30 pm in Toronto on Dec 18 is 03:30 on Dec 19 in UTC.
    const late = {
      date: "2026-12-18",
      amount: "10.00",
      rawJson: { recorded_at: "2026-12-19T03:30:00.000Z" },
    };
    expect(paymentHistoryEntries(late, "America/Toronto")[0].at).toBe("2026-12-19T03:30:00.000Z");
    expect(paymentHistoryEntries(late)[0].at).toBeUndefined();
  });
});
