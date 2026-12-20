import { describe, expect, it } from "vite-plus/test";
import {
  daysOverdue,
  isReceivableInvoice,
  receivableBalance,
  summarizeReceivables,
} from "./receivables";

const sent = (over: Record<string, unknown> = {}) => ({
  status: "sent",
  currencyCode: "USD",
  amount: "100.00",
  outstanding: "100.00",
  createDate: "2026-01-01",
  dueDate: "2026-01-31",
  visibilityState: 0,
  ...over,
});

describe("receivables rule", () => {
  it("counts archived unpaid invoices, but not drafts, deleted or paid ones", () => {
    expect(receivableBalance(sent({ visibilityState: 2 }))).toBe(100);
    expect(receivableBalance(sent({ visibilityState: 1 }))).toBe(0);
    expect(receivableBalance(sent({ status: "draft" }))).toBe(0);
    expect(receivableBalance(sent({ status: "1" }))).toBe(0);
    expect(receivableBalance(sent({ paymentStatus: "paid", outstanding: "0.00" }))).toBe(0);
    expect(isReceivableInvoice(sent({ status: "paid" }))).toBe(true);
  });

  it("ages from the due date, else the issue date", () => {
    expect(daysOverdue(sent(), "2026-02-10")).toBe(10);
    expect(daysOverdue(sent({ dueDate: null }), "2026-01-11")).toBe(10);
  });

  it("sums one currency into current and aging ranges", () => {
    const s = summarizeReceivables(
      [
        sent(),
        sent({ visibilityState: 2, outstanding: "40.00", dueDate: "2025-11-01" }),
        sent({ dueDate: "2026-03-01", outstanding: "5.10" }),
        sent({ currencyCode: "EUR" }),
        sent({ status: "draft" }),
      ],
      { currency: "usd", asOf: "2026-02-10", defaultCurrency: "USD" },
    );
    expect(s).toEqual({
      total: 145.1,
      notYetOverdue: 5.1,
      overdue: 140,
      aging: { "1-30": 100, "31-60": 0, "61-90": 0, "91+": 40 },
    });
  });
});
