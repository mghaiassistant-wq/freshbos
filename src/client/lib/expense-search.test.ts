import { describe, expect, it } from "vite-plus/test";
import { validateExpenseListSearch } from "./expense-search";

describe("validateExpenseListSearch", () => {
  it("keeps the list's search, paging and Advanced Search", () => {
    expect(
      validateExpenseListSearch({
        q: "Vendor",
        page: "2",
        per: "50",
        category: "Travel",
        client: "12",
        billable: "billable",
        receipt: "no-receipt",
        from: "2026-02-01",
        to: "2026-02-28",
        merchant: "Acme",
        currency: "eur",
      }),
    ).toEqual({
      q: "Vendor",
      page: 2,
      per: 50,
      category: "Travel",
      client: "12",
      billable: "billable",
      receipt: "no-receipt",
      from: "2026-02-01",
      to: "2026-02-28",
      merchant: "Acme",
      currency: "EUR",
    });
  });

  it("drops malformed values", () => {
    expect(
      validateExpenseListSearch({
        billable: "yes",
        receipt: "x",
        from: "2026-13",
        to: 3,
        currency: "EURO",
      }),
    ).toEqual({});
  });
});
