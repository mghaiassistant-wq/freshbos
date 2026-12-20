// Mark as Bill Payment (#303): which bills the picker offers.
import { describe, expect, it } from "vite-plus/test";
import type { GenericRow } from "../lib/api";
import { billsToPay } from "./expense-bill-payment";

const bill = (over: Record<string, unknown>) =>
  ({
    sourceId: "b1",
    vendorSourceId: "v1",
    billNumber: "B-1",
    issueDate: "2026-11-02",
    status: "unpaid",
    currencyCode: "CAD",
    amount: "100.00",
    outstandingAmount: "100.00",
    ...over,
  }) as unknown as GenericRow;

describe("billsToPay", () => {
  it("offers only the expenses' vendor's open bills in their currency", () => {
    const names = new Map([
      ["v1", "Paper Co"],
      ["v2", "Example Supplier"],
    ]);
    const out = billsToPay(
      [
        bill({ sourceId: "a" }),
        bill({ sourceId: "b", vendorSourceId: "v2" }),
        bill({ sourceId: "draft", status: "draft" }),
        bill({ sourceId: "paid", status: "paid", outstandingAmount: "0.00" }),
        bill({ sourceId: "usd", currencyCode: "USD" }),
        bill({ sourceId: "gone", visibilityState: 1 }),
      ],
      names,
      "CAD",
      "Example Supplier",
    );
    // Paper Co's bill "a" isn't offered for Example Supplier's expenses (round-4 QA).
    expect(out.map((b) => b.id)).toEqual(["b"]);
  });

  it("matches the vendor by exact name, ignoring case and spaces, and never a blank vendor", () => {
    const names = new Map([["v1", "Paper  Co"]]);
    expect(billsToPay([bill({})], names, "CAD", " paper co").map((b) => b.id)).toEqual(["b1"]);
    expect(billsToPay([bill({})], names, "CAD", "Paper Company")).toEqual([]);
    expect(billsToPay([bill({})], names, "CAD", "")).toEqual([]);
  });

  it("with anyVendor, offers every vendor's open bills, the receipt's vendor's first", () => {
    const names = new Map([
      ["v1", "Paper Co"],
      ["v2", "Example Supplier"],
    ]);
    const bills = [bill({ sourceId: "a" }), bill({ sourceId: "b", vendorSourceId: "v2" })];
    const out = billsToPay(bills, names, "CAD", "Example Supplier", { anyVendor: true });
    expect(out.map((b) => [b.id, b.sameVendor])).toEqual([
      ["b", true],
      ["a", false],
    ]);
    // A receipt that names no vendor still finds the open bills.
    expect(billsToPay(bills, names, "CAD", "", { anyVendor: true })).toHaveLength(2);
  });
});
