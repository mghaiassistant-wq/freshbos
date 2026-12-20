import { describe, expect, it } from "vite-plus/test";
import { isNotesOnlyPayment, owedBeforePayment, paymentEditBody } from "./payment-edit";

const values = { amount: "450", date: "2026-01-15", type: "Check", notes: "Cheque #12" };

describe("editing a payment from the invoice (#360 item 9)", () => {
  it("changes every field of a payment entered by hand", () => {
    const manual = { sourceId: "p1", amount: "400.00", gateway: null };
    expect(isNotesOnlyPayment(manual)).toBe(false);
    expect(paymentEditBody(manual, values)).toEqual({
      amount: "450.00",
      date: "2026-01-15",
      type: "Check",
      note: "Cheque #12",
    });
  });

  it("sends only what changed, so stale values from the invoice page aren't written back (#427)", () => {
    // Loaded before someone else changed the amount; only the notes were edited here.
    const loaded = {
      sourceId: "p1",
      amount: "400.00",
      date: "2026-01-10",
      type: "Check",
      note: "",
      gateway: null,
    };
    expect(
      paymentEditBody(loaded, {
        amount: "400.00",
        date: "2026-01-10",
        type: "Check",
        notes: "Cheque #12",
      }),
    ).toEqual({ note: "Cheque #12" });
    expect(
      paymentEditBody(loaded, { amount: "400", date: "2026-01-10", type: "Check", notes: "" }),
    ).toEqual({});
  });

  it("changes only the notes of a Stripe or PayPal payment", () => {
    for (const gateway of ["Stripe", "PayPal"]) {
      const online = { sourceId: "p2", amount: "400.00", gateway };
      expect(isNotesOnlyPayment(online)).toBe(true);
      expect(paymentEditBody(online, values)).toEqual({ note: "Cheque #12" });
    }
    // Credit applied to the invoice isn't an online payment.
    expect(isNotesOnlyPayment({ gateway: "Stripe", fromCredit: true })).toBe(false);
  });

  it("checks an edited amount against what was owed before this payment", () => {
    // $1,000 invoice, $400 paid: $600 left, so the payment can go up to $1,000 without overpaying.
    expect(owedBeforePayment(600, { sourceId: "p1", amount: "400.00" })).toBe(1000);
    expect(owedBeforePayment(0, { sourceId: "p1", amount: "0.10" })).toBe(0.1);
  });

  it("keeps a three-decimal currency's fils (KWD)", () => {
    const kwd = { sourceId: "p3", amount: "28.861", gateway: null };
    expect(
      paymentEditBody(kwd, { amount: "28.862", date: "", type: "Bank Transfer", notes: "" }, "KWD"),
    ).toMatchObject({ amount: "28.862" });
    expect(
      paymentEditBody(kwd, { amount: "28.861", date: "", type: "Bank Transfer", notes: "" }, "KWD"),
    ).not.toHaveProperty("amount");
    expect(owedBeforePayment(0.001, kwd)).toBe(28.862);
  });
});
