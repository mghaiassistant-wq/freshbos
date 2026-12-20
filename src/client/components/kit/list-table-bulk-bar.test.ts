// The bulk bar keeps a few actions in view and puts the rest in a "More" menu (#346).
import { describe, expect, it } from "vite-plus/test";
import { BULK_BAR_INLINE, pinRestore, splitBulkActions } from "./ListTable";

describe("splitBulkActions", () => {
  it("shows every action when they fit", () => {
    const items = ["Mark as Paid", "Archive", "Delete"];
    expect(splitBulkActions(items)).toEqual({ inline: items, overflow: [] });
  });

  it("never makes a menu for a single leftover action", () => {
    const items = ["a", "b", "c", "d", "e"];
    expect(BULK_BAR_INLINE).toBe(4);
    expect(splitBulkActions(items)).toEqual({ inline: items, overflow: [] });
  });

  it("keeps the first four in view and moves the rest into More on the invoice list", () => {
    const invoiceActions = [
      "Send by Email",
      "Download PDFs",
      "Mark as Sent",
      "Send Reminder",
      "Mark as Paid",
      "Add Payments",
      "Print",
      "Assign to Project",
      "Archive",
      "Delete",
    ];
    const { inline, overflow } = splitBulkActions(invoiceActions);
    expect(inline).toEqual(["Send by Email", "Download PDFs", "Mark as Sent", "Send Reminder"]);
    expect(overflow).toEqual([
      "Mark as Paid",
      "Add Payments",
      "Print",
      "Assign to Project",
      "Archive",
      "Delete",
    ]);
    expect([...inline, ...overflow]).toEqual(invoiceActions);
  });
});

describe("pinRestore", () => {
  it("puts Restore first so it stays in view in archived and deleted views", () => {
    const actions = ["Send by Email", "Download PDFs", "Mark as Sent", "Send Reminder", "Print"]
      .concat(["Restore", "Delete"])
      .map((label) => ({ label }));
    const { inline } = splitBulkActions(pinRestore(actions));
    expect(inline.map((a) => a.label)).toEqual([
      "Restore",
      "Send by Email",
      "Download PDFs",
      "Mark as Sent",
    ]);
  });
});
