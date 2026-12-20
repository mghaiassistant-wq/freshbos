import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { BulkAddPaymentsModal, bulkPaymentsSummary } from "./invoice-list-modals";

describe("BulkAddPaymentsModal", () => {
  it("has FreshBooks' Apply to All Payments, per-invoice fields and the receipt box", () => {
    const html = renderToStaticMarkup(
      <BulkAddPaymentsModal
        today="2027-01-05"
        rows={[
          {
            sourceId: "1",
            label: "Invoice 0000001",
            clientName: "Globex",
            currencyCode: "USD",
            outstanding: "600.00",
          },
          {
            sourceId: "2",
            label: "Invoice 0000002",
            clientName: "Acme Inc.",
            currencyCode: "USD",
            outstanding: "1000",
          },
        ]}
        onConfirm={() => {}}
        onClose={() => {}}
      />,
    );
    expect(html).toContain("Apply to All Payments");
    for (const label of ["Payment Date", "Payment Type", "Internal Notes", "Amount"])
      expect(html).toContain(label);
    expect(html).toContain('aria-label="Amount for Invoice 0000001"');
    expect(html).toContain('value="600.00"');
    // Formatted when it isn't focused (#663): the symbol is beside the field.
    expect(html).toContain('value="1,000.00"');
    expect(html).toContain("Send client a payment notification email");
    expect(html).toContain("Record 2 payment(s)");
  });
});

describe("bulk Add Payments' summary (#427, reported by tommyent)", () => {
  it("names the invoices recorded, and each one that wasn't and why", () => {
    expect(
      bulkPaymentsSummary({
        paid: ["0000011", "0000013"],
        skipped: [],
        moved: ["0000014 (now $1,000.00)"],
        failed: ["0000012 (Invoice not found)"],
      }),
    ).toBe(
      "Recorded 2 payment(s) (0000011, 0000013); not recorded, balance changed since the list loaded: 0000014 (now $1,000.00); failed: 0000012 (Invoice not found)",
    );
  });
});
