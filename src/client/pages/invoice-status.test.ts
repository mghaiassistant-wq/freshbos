// The invoice list's status badge follows the receivables rule the Overdue filter, the dashboard and
// Accounts Aging use (#242): an invoice with no due date is due on its issue date.
import { describe, expect, it } from "vite-plus/test";
import { daysOverdue } from "../../shared/receivables";
import { displayStatus, invoiceBadgeLabel } from "./invoices";

const today = "2026-12-18";

describe("invoice status badge", () => {
  it("says Overdue for a sent invoice with no due date, as the Overdue filter counts it", () => {
    const inv = {
      sourceId: "1",
      status: "sent",
      createDate: "2026-12-01",
      dueDate: null,
      amount: "70.00",
      outstanding: "70.00",
    };
    expect(daysOverdue(inv, today)).toBeGreaterThan(0);
    expect(displayStatus(inv as never, today)).toBe("Overdue");
    expect(invoiceBadgeLabel(inv as never, today)).toBe("Overdue");
  });

  it("says Sent for one issued today with no due date", () => {
    const inv = {
      sourceId: "2",
      status: "sent",
      createDate: today,
      amount: "70",
      outstanding: "70",
    };
    expect(invoiceBadgeLabel(inv as never, today)).toBe("Sent");
  });

  it("shows a deleted invoice's real status in the deleted list", () => {
    const base = {
      sourceId: "3",
      status: "deleted",
      visibilityState: 1,
      createDate: today,
      dueDate: "2027-01-31",
      amount: "70",
      outstanding: "70",
    };
    expect(invoiceBadgeLabel({ ...base, v3Status: "draft" } as never, today)).toBe("Draft");
    expect(invoiceBadgeLabel({ ...base, v3Status: "sent" } as never, today)).toBe("Sent");
  });

  it("says Deposit Paid once the payments cover the deposit (#314)", () => {
    const inv = {
      sourceId: "4",
      status: "sent",
      paymentStatus: "partial",
      createDate: today,
      dueDate: "2027-01-31",
      amount: "1000",
      rawJson: { depositPercent: 30 },
    };
    expect(displayStatus({ ...inv, outstanding: "700" } as never, today)).toBe("Deposit Paid");
    expect(invoiceBadgeLabel({ ...inv, outstanding: "700" } as never, today)).toBe("Deposit Paid");
    expect(displayStatus({ ...inv, outstanding: "800" } as never, today)).toBe("Partially Paid");
    expect(displayStatus({ ...inv, rawJson: {}, outstanding: "700" } as never, today)).toBe(
      "Partially Paid",
    );
  });
});
