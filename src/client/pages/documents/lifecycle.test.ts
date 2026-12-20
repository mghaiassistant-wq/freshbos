import { describe, expect, it } from "vite-plus/test";
import { bulkResultMessage } from "./lifecycle";

describe("bulkResultMessage", () => {
  it("reports what really changed, not what was asked", () => {
    expect(bulkResultMessage("restore", { done: 0, skipped: 45, failed: [] })).toEqual({
      message: "Restored 0 invoices; 45 already active",
      ok: false,
    });
    expect(bulkResultMessage("restore", { done: 20, skipped: 0, failed: [] })).toEqual({
      message: "Restored 20 invoices",
      ok: true,
    });
  });

  it("names one invoice and lists failures", () => {
    expect(
      bulkResultMessage("archive", { done: 1, skipped: 0, failed: [] }, "invoice 0001"),
    ).toEqual({ message: "Archived invoice 0001", ok: true });
    const r = bulkResultMessage("delete", {
      done: 2,
      skipped: 0,
      failed: [{ sourceId: "x", invoiceNumber: "0003", error: "payments are recorded" }],
    });
    expect(r.ok).toBe(false);
    expect(r.message).toBe("Deleted 2 invoices; 1 failed (0003: payments are recorded)");
  });
});
