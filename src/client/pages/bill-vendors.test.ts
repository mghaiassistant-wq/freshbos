import { describe, expect, it } from "vite-plus/test";
import { billVendorMatches, expenseVendorMatches, vendorContactName } from "./bill-vendors";

const vendor = {
  sourceId: "7",
  title: "Example Paper Supply",
  rawJson: { primary_contact_name: "Jane Doe" },
};

describe("a vendor's bills and expenses", () => {
  it("matches bills by vendor ID, not by bill number", () => {
    // A bill's title is its number (QA: "Bills (0)" for a vendor with two bills).
    expect(billVendorMatches({ vendorSourceId: "7", title: "B-001", rawJson: {} }, vendor)).toBe(
      true,
    );
    expect(billVendorMatches({ vendorSourceId: 7, title: "B-002", rawJson: {} }, vendor)).toBe(
      true,
    );
    expect(
      billVendorMatches(
        { vendorSourceId: "8", rawJson: { vendor: "Example Paper Supply" } },
        vendor,
      ),
    ).toBe(false);
  });

  it("matches an imported bill with no vendor ID by the vendor's name", () => {
    expect(billVendorMatches({ rawJson: { vendor: " example paper supply " } }, vendor)).toBe(true);
    expect(billVendorMatches({ rawJson: { vendor: "Other" } }, vendor)).toBe(false);
  });

  it("matches expenses by merchant name, exactly", () => {
    expect(expenseVendorMatches({ vendor: "Example Paper Supply" }, vendor)).toBe(true);
    expect(expenseVendorMatches({ vendor: "Example Paper Supply Annex" }, vendor)).toBe(false);
    expect(expenseVendorMatches({ vendor: null }, vendor)).toBe(false);
  });

  it("shows the primary contact name, or first and last names", () => {
    expect(vendorContactName(vendor)).toBe("Jane Doe");
    expect(
      vendorContactName({
        rawJson: { primary_contact_first_name: "Jane", primary_contact_last_name: "Doe" },
      }),
    ).toBe("Jane Doe");
    expect(vendorContactName({ rawJson: {} })).toBe("");
  });
});
