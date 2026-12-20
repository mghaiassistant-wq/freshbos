import { describe, expect, it } from "vite-plus/test";
import { formatPageTitle, titleForPath } from "./page-title";

describe("titleForPath", () => {
  it("uses singular names for /new and /edit routes", () => {
    expect(titleForPath("/recurring-templates/new")).toBe("New Recurring Template");
    expect(titleForPath("/recurring-templates/rt-1/edit")).toBe("Edit Recurring Template");
    expect(titleForPath("/recurring-expenses/re-1/edit")).toBe("Edit Recurring Expense");
    expect(titleForPath("/invoices/new")).toBe("New Invoice");
    expect(titleForPath("/estimates/e-1/edit")).toBe("Edit Estimate");
    expect(titleForPath("/projects/new")).toBe("New Project");
    expect(titleForPath("/projects/p-1/edit")).toBe("Edit Project");
    expect(titleForPath("/agreements/new")).toBe("New Agreement");
    expect(titleForPath("/agreements/a-1/edit")).toBe("Edit Agreement");
    expect(titleForPath("/bills/new")).toBe("New Bill");
    expect(titleForPath("/vendors/new")).toBe("New Vendor");
  });

  it("keeps section, settings, and special routes", () => {
    expect(titleForPath("/")).toBe("Dashboard");
    expect(titleForPath("/recurring-templates")).toBe("Recurring Templates");
    expect(titleForPath("/recurring-expenses")).toBe("Recurring Expenses");
    expect(titleForPath("/settings/reminders")).toBe("Settings: Reminders");
    expect(titleForPath("/payments")).toBe("Payments");
    expect(titleForPath("/payments/online")).toBe("Online Payments");
    expect(titleForPath("/payments/checkout-links")).toBe("Checkout Links");
    expect(titleForPath("/view/estimate/123")).toBe("Estimate");
    expect(formatPageTitle("New Recurring Template")).toBe("New Recurring Template · Freshbos");
  });
});
