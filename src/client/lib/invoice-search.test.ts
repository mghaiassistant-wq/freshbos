import { describe, expect, it } from "vite-plus/test";
import {
  agingRangeFor,
  invoicesFromTemplate,
  templateFilterLabel,
  validateInvoiceListSearch,
} from "./invoice-search";

describe("validateInvoiceListSearch", () => {
  it("keeps well-formed filters", () => {
    expect(
      validateInvoiceListSearch({
        bucket: "overdue",
        currency: "eur",
        status: "Partially Paid",
        client: "c1",
        from: "2026-01-01",
        to: "2026-03-31",
      }),
    ).toEqual({
      bucket: "overdue",
      currency: "EUR",
      status: "partially paid",
      client: "c1",
      from: "2026-01-01",
      to: "2026-03-31",
    });
    expect(validateInvoiceListSearch({ aging: "91+" })).toEqual({ aging: "91+" });
    // "View invoices from this template".
    expect(validateInvoiceListSearch({ template: 7 })).toEqual({ template: "7" });
  });

  it("keeps the table's search, sort, paging, currency filter and view (QA R6 bug 5)", () => {
    expect(
      validateInvoiceListSearch({
        client: "60",
        status: "overdue",
        q: "R6-UI",
        sort: "amount",
        dir: "asc",
        page: 3,
        per: 15,
        cur: "eur",
        view: "deleted",
      }),
    ).toEqual({
      client: "60",
      status: "overdue",
      q: "R6-UI",
      sort: "amount",
      dir: "asc",
      page: 3,
      per: 15,
      cur: "EUR",
      view: "deleted",
    });
    expect(validateInvoiceListSearch({ cur: "euros", view: "trash", per: 7 })).toEqual({});
  });

  it("drops unknown or malformed values", () => {
    expect(
      validateInvoiceListSearch({
        bucket: "all",
        aging: "7",
        currency: "dollars",
        from: "yesterday",
        to: 5,
        client: "",
        extra: "x",
      }),
    ).toEqual({});
  });
});

describe("agingRangeFor", () => {
  it("maps days overdue to the dashboard's ranges", () => {
    expect(agingRangeFor(0)).toBeNull();
    expect(agingRangeFor(1)).toBe("1-30");
    expect(agingRangeFor(30)).toBe("1-30");
    expect(agingRangeFor(31)).toBe("31-60");
    expect(agingRangeFor(90)).toBe("61-90");
    expect(agingRangeFor(400)).toBe("91+");
  });
});

describe("invoices from a recurring template", () => {
  it("filters any list (active, archived, deleted) to the template's invoices", () => {
    const rows = [
      { sourceId: "1", recurringProfileSourceId: "7" },
      { sourceId: "2", recurringProfileSourceId: null },
      { sourceId: "3", recurringProfileSourceId: "8" },
    ];
    expect(invoicesFromTemplate(rows, "7").map((r) => r.sourceId)).toEqual(["1"]);
    expect(invoicesFromTemplate(rows, undefined)).toHaveLength(3);
  });

  it("names the template by its number and client, not its id", () => {
    expect(templateFilterLabel("7", { profileNumber: "0000007" }, "Acme Inc.")).toBe(
      "0000007 · Acme Inc.",
    );
    expect(templateFilterLabel("7", { profileNumber: "0000007", description: "Hosting" })).toBe(
      "0000007 · Hosting",
    );
    expect(templateFilterLabel("7", null)).toBe("7");
  });
});
