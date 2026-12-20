import { describe, expect, it } from "vite-plus/test";
import type { EstimateRow } from "../lib/api";
import { estimateCopyEditorData } from "./forms";

// Create from Recent… (#515): a new estimate starts with what Duplicate copies, with a new number.
describe("estimateCopyEditorData", () => {
  const est = {
    sourceId: "e1",
    clientSourceId: "c1",
    estimateNumber: "EST-0007",
    createDate: "2025-01-02",
    currencyCode: "EUR",
    amount: "90.00",
    discountValue: "10",
    rawJson: {
      lines: [{ name: "Design", description: "Logo", qty: 2, unitCost: "50", taxName1: "VAT" }],
      notes: "Thanks!",
      terms: "Valid for 30 days",
      po_number: "PO-1",
      depositPercent: 25,
      dueDate: "2025-02-01",
    },
  } as unknown as EstimateRow;

  it("copies lines, discount, deposit, notes, terms and PO but not the number or dates", () => {
    const data = estimateCopyEditorData(est, undefined);
    expect(data).toMatchObject({
      type: "estimate",
      documentNumber: "",
      currencyCode: "EUR",
      poNumber: "PO-1",
      discountPercent: 10,
      depositPercent: 25,
      notes: "Thanks!",
      terms: "Valid for 30 days",
    });
    expect(data.issueDate).toBeUndefined();
    expect(data.dueDate).toBeUndefined();
    expect(data.lines).toHaveLength(1);
    expect(data.lines?.[0]).toMatchObject({ name: "Design", qty: 2 });
  });

  it("keeps a proposal a proposal", () => {
    const proposal = {
      ...est,
      rawJson: { ...(est.rawJson as object), documentType: "proposal" },
    } as EstimateRow;
    expect(estimateCopyEditorData(proposal, undefined).type).toBe("proposal");
  });
});
