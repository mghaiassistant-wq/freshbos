import { describe, expect, it } from "vite-plus/test";
import {
  createdAmount,
  emailHistoryText,
  historyDate,
  historySortKey,
  sortHistory,
} from "./history";
import type { RecordChange } from "./history";

const ev = (sortKey: string, text: string) => ({ sortKey, date: "", actor: "", text });

describe("invoice History", () => {
  it("lists Cc recipients of a sent email (#704)", () => {
    expect(
      emailHistoryText({
        status: "sent",
        toEmail: "jane@example.com",
        ccEmail: "ops@example.com, books@example.com",
      }),
    ).toBe("Invoice sent by email to jane@example.com, cc ops@example.com, books@example.com");
  });

  it("says the amount a document was created for, not its current amount (#704)", () => {
    const change = (
      action: RecordChange["action"],
      changes: RecordChange["changes"],
    ): RecordChange => ({
      id: 1,
      at: "",
      localAt: "",
      timeZone: "UTC",
      type: "invoices",
      action,
      actor: "",
      changes,
      summary: "",
    });
    expect(
      createdAmount(
        [
          change("create", [{ field: "amount", from: null, to: "10.00" }]),
          change("update", [{ field: "amount", from: "10.00", to: "12.35" }]),
        ],
        12.35,
      ),
    ).toBe(10);
    // Created before auditing: the first audited edit says what it was.
    expect(
      createdAmount([change("update", [{ field: "amount", from: "8.00", to: "12.35" }])], 12.35),
    ).toBe(8);
    expect(createdAmount([], 12.35)).toBe(12.35);
  });

  it("labels each logged email by what it was", () => {
    const to = "jane@example.com";
    expect(emailHistoryText({ type: null, status: "sent", toEmail: to })).toBe(
      "Invoice sent by email to jane@example.com",
    );
    expect(emailHistoryText({ type: "invoice", status: "sent", toEmail: to })).toBe(
      "Invoice sent by email to jane@example.com",
    );
    expect(emailHistoryText({ type: "reminder", status: "sent", toEmail: to })).toBe(
      "Payment reminder sent by email to jane@example.com",
    );
    expect(emailHistoryText({ type: "payment_receipt", status: "sent", toEmail: to })).toBe(
      "Payment receipt sent by email to jane@example.com",
    );
    expect(emailHistoryText({ type: "refund", status: "sent", toEmail: to })).toBe(
      "Refund notice sent by email to jane@example.com",
    );
    expect(emailHistoryText({ type: "something_new", status: "sent", toEmail: to })).toBe(
      "Email sent to jane@example.com",
    );
    expect(emailHistoryText({ type: "refund", status: "failed", toEmail: to })).toBe(
      "Refund notice email to jane@example.com not delivered (failed)",
    );
  });

  it("lists entries in the order they happened, whatever their time format", () => {
    expect(historySortKey("2027-01-05")).toBe("2027-01-05T00:00:00");
    expect(historySortKey("2027-01-05 10:00:00")).toBe("2027-01-05T10:00:00");
    expect(historySortKey("2027-01-05T10:00:00.250Z")).toBe("2027-01-05T10:00:00");
    expect(historySortKey("2027-01-05T12:00:00+02:00")).toBe("2027-01-05T10:00:00");

    const sorted = sortHistory([
      ev("2027-01-05", "Invoice created"),
      ev("2027-01-05T09:00:00.000Z", "Invoice sent by email"),
      ev("2027-01-05T11:00:00.000Z", "Payment receipt sent by email"),
      ev("2027-01-05T13:00:00.000Z", "Refund notice sent by email"),
      ev("2027-01-05 10:59:00", "Payment recorded"),
      ev("2027-01-05 12:59:00", "Refund"),
    ]);
    expect(sorted.map((e) => e.text)).toEqual([
      "Invoice created",
      "Invoice sent by email",
      "Payment recorded",
      "Payment receipt sent by email",
      "Refund",
      "Refund notice sent by email",
    ]);
  });

  it("dates and orders entries in the business's time zone", () => {
    const tz = "America/Toronto";
    // Late on Dec 18 in Toronto (03:3x on Dec 19 in UTC): every entry is on Dec 18.
    expect(historyDate("2026-12-19T03:31:00.000Z", tz)).toBe(historyDate("2026-12-18"));
    expect(historyDate("2026-12-19 03:31:00", tz)).toBe(historyDate("2026-12-18"));
    expect(historyDate("2026-12-19T03:31:00.000Z")).toBe(historyDate("2026-12-19"));
    expect(historySortKey("2026-12-19T03:31:00.000Z", tz)).toBe("2026-12-18T22:31:00");

    const sorted = sortHistory(
      [
        ev("2026-12-19T03:36:00.000Z", "Payment receipt sent by email"),
        ev("2026-12-18", "Invoice created"),
        ev("2026-12-19T03:31:00.000Z", "Marked as sent"),
        ev("2026-12-19T03:34:00.000Z", "Payment recorded"),
        // Recorded later, but its date is the next day: last.
        ev("2026-12-19", "Payment dated the next day"),
      ],
      tz,
    );
    expect(sorted.map((e) => e.text)).toEqual([
      "Invoice created",
      "Marked as sent",
      "Payment recorded",
      "Payment receipt sent by email",
      "Payment dated the next day",
    ]);
  });
});
