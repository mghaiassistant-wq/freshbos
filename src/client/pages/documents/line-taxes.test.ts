import { describe, expect, it } from "vite-plus/test";
import {
  copiedDocumentFields,
  copiedInvoiceSettings,
  copyLine,
  copyLines,
  documentDeposit,
  invoiceDeposit,
} from "./line-taxes";

describe("copiedDocumentFields", () => {
  it("keeps the deposit for a duplicate: a percent from the editor or a FreshBooks import, else a fixed amount", () => {
    expect(copiedDocumentFields({}, { depositPercent: 25, depositAmount: 50 })).toMatchObject({
      depositPercent: 25,
    });
    expect(copiedDocumentFields({}, { deposit_percentage: "40" })).toMatchObject({
      depositPercent: 40,
    });
    expect(
      copiedDocumentFields({}, { deposit_amount: { amount: "75.00", code: "USD" } }),
    ).toMatchObject({ depositAmount: 75 });
    expect(copiedDocumentFields({}, {})).not.toHaveProperty("depositPercent");
  });

  it("keeps a fixed discount, which is stored only as the discount total", () => {
    expect(copiedDocumentFields({ discountValue: "0", discountTotal: "-50.00" }, {})).toEqual(
      expect.objectContaining({ discountTotal: 50 }),
    );
    expect(
      copiedDocumentFields({}, { discount_total: { amount: "-50.00", code: "USD" } }),
    ).toMatchObject({ discountTotal: 50 });
    // A percentage wins: its total is worked out again on the copy.
    const pct = copiedDocumentFields({ discountValue: "10", discountTotal: "-80.00" }, {});
    expect(pct).toMatchObject({ discountValue: 10 });
    expect(pct).not.toHaveProperty("discountTotal");
    expect(
      copiedDocumentFields({ discountValue: "0", discountTotal: "0.00" }, {}),
    ).not.toHaveProperty("discountTotal");
  });
});

describe("copyLine", () => {
  it("keeps the line's saved item, so stock moves on the copy too", () => {
    expect(
      copyLine({ name: "Widget", qty: "2", unit_cost: { amount: "100.00" }, itemid: "7" }),
    ).toEqual({ name: "Widget", description: undefined, qty: 2, unitCost: 100, itemSourceId: "7" });
    expect(copyLine({ name: "Custom", qty: 1, unitCost: 5 })).not.toHaveProperty("itemSourceId");
  });
});

describe("invoiceDeposit", () => {
  it("adds the deposit's status from what has been paid", () => {
    expect(invoiceDeposit({}, 200, 0)).toEqual({});
    expect(invoiceDeposit({ depositPercent: 25 }, 200, 0)).toEqual({
      depositPercent: 25,
      depositAmount: 50,
      depositStatus: "due",
    });
    expect(invoiceDeposit({ depositAmount: 50 }, 200, 20).depositStatus).toBe("partial");
    expect(invoiceDeposit({ depositAmount: 50 }, 200, 50).depositStatus).toBe("paid");
  });
});

describe("copiedInvoiceSettings", () => {
  it("keeps the invoice's online and partial payment choices", () => {
    expect(
      copiedInvoiceSettings({}, { onlinePaymentsEnabled: false, allowPartialPayments: true }),
    ).toEqual({ onlinePaymentsEnabled: false, allowPartialPayments: true });
    expect(
      copiedInvoiceSettings({}, { onlinePaymentsEnabled: true, allowPartialPayments: false }),
    ).toEqual({ onlinePaymentsEnabled: true, allowPartialPayments: false });
  });

  it("leaves out a choice the original never made, so the copy takes the default too", () => {
    expect(copiedInvoiceSettings({}, {})).toEqual({});
  });

  it("keeps the reminders and late fee, and keeps none as none", () => {
    const fee = { enabled: true, type: "percent", value: "2", days: 30 };
    const out = copiedInvoiceSettings(
      {},
      { late_reminders: [{ enabled: true, delay: 3, when: "after" }], late_fee: fee },
    );
    expect(out.lateReminders).toEqual([expect.objectContaining({ enabled: true, delay: 3 })]);
    expect(out.lateFee).toMatchObject({ enabled: true, type: "percent", days: 30 });

    const none = copiedInvoiceSettings({ lateRemindersJson: null, lateFeeJson: null }, {});
    expect(none.lateReminders).toEqual([]);
    expect(none.lateFee).toMatchObject({ enabled: false });
  });
});

describe("#314", () => {
  it("leaves the original's late fee out of a duplicate's lines", () => {
    const lines = copyLines([
      { name: "Consulting", qty: 1, unitCost: 1000 },
      { name: "Frais de retard", qty: 1, unitCost: 25, late_fee: true },
      { name: "Late Fee", qty: 1, unitCost: 25 },
    ]);
    expect(lines.map((l) => l.name)).toEqual(["Consulting"]);
  });

  it("leaves an invoice's Bad Debt write-off lines out of a duplicate", () => {
    const lines = copyLines([
      { name: "Consulting", qty: 1, unit_cost: { amount: "100.00" } },
      { name: "Late Fee", qty: 1, unitCost: 25, taxName1: "GST", taxPercent1: 5 },
      { name: "Bad Debt", qty: 1, unitCost: -100 },
      { name: "Bad Debt", qty: 1, unit_cost: { amount: "-25.00" }, taxName1: "GST" },
      // A positive line that happens to be called Bad Debt is the owner's own line: kept.
      { name: "Bad debt recovery fee", qty: 1, unitCost: 10 },
    ]);
    expect(lines.map((l) => l.name)).toEqual(["Consulting", "Bad debt recovery fee"]);
  });

  it("never shows a flat deposit larger than the invoice", () => {
    expect(documentDeposit({ depositAmount: 1500 }, 1000)).toEqual({ depositAmount: 1000 });
    expect(documentDeposit({ depositAmount: 800 }, 500)).toEqual({ depositAmount: 500 });
    expect(invoiceDeposit({ depositAmount: 1500 }, 1000, 1000).depositStatus).toBe("paid");
  });
});
