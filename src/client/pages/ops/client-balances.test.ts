import { describe, expect, it } from "vite-plus/test";
import type { InvoiceRow } from "../../lib/api";
import { computeClientBalances, sumThousandths } from "./clients";

const inv = (over: Partial<InvoiceRow>): InvoiceRow =>
  ({
    sourceId: "1",
    clientSourceId: "c1",
    currencyCode: "USD",
    status: "sent",
    amount: "100.00",
    outstanding: "100.00",
    dueDate: "2026-01-01",
    visibilityState: 0,
    ...over,
  }) as InvoiceRow;

describe("computeClientBalances", () => {
  it("counts archived unpaid invoices as owed and billed, like the dashboard", () => {
    const balances = computeClientBalances(
      [
        inv({ sourceId: "1" }),
        inv({ sourceId: "2", amount: "488.25", outstanding: "390.60", visibilityState: 2 }),
        // Deleted invoices and archived drafts don't count.
        inv({ sourceId: "3", visibilityState: 1 }),
        inv({ sourceId: "4", status: "draft", visibilityState: 2 }),
        inv({ sourceId: "5", status: "draft", amount: "20.00", outstanding: "20.00" }),
      ],
      [],
      "2026-12-18",
      () => "USD",
    );
    const b = balances.get("c1");
    expect(sumThousandths(b?.outstanding, "USD")).toBe(490600);
    expect(sumThousandths(b?.overdue, "USD")).toBe(490600);
    expect(sumThousandths(b?.billed, "USD")).toBe(588250);
    expect(sumThousandths(b?.draft, "USD")).toBe(20000);
  });

  it("keeps a three-decimal currency's fils (KWD 38.982 owed, not 38.980)", () => {
    const balances = computeClientBalances(
      [inv({ sourceId: "1", amount: "38.982", outstanding: "38.982", currencyCode: "KWD" })],
      [{ clientSourceId: "c1", remainingAmount: "10.123", currencyCode: "KWD" }],
      "2026-12-18",
      () => "KWD",
    );
    const b = balances.get("c1");
    expect(sumThousandths(b?.outstanding, "KWD")).toBe(38982);
    expect(sumThousandths(b?.credit, "KWD")).toBe(10123);
  });
});
