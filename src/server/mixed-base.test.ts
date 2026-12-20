import { expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { loadTaxRules } from "./repositories/account-mapping";
import { billTaxLines, expenseTaxLines } from "./repositories/tax-lines";
import { runReport } from "./repositories/reports";

for (const kind of ["bill", "expense"]) {
  for (const mixed of [false, true]) {
    it(kind + (mixed ? " with an exempt purchase" : " entirely taxed"), async () => {
      const app = createTestApp();
      async function post(path: string, body: object) {
        const { status, json } = await app.request("POST", "/api/" + path, body);
        if (status < 200 || status >= 300) throw Error(path + " " + status + " " + json.error);
        return json.data;
      }
      try {
        const currencyCode = "CAD",
          date = "2026-05-15",
          amount = mixed ? 155 : 105;
        await post("setup", {
          business: {
            name: "Example",
            country: "CA",
            province: "British Columbia",
            currency: currencyCode,
            locale: "en-CA",
            timezone: "America/Vancouver",
          },
          owner: TEST_OWNER,
        });
        await post("resources/taxes", { name: "GST", amount: "5", recoverable: true });
        if (kind === "bill") {
          const vendor = await post("resources/billVendors", { name: "Example", currencyCode });
          await post("resources/bills", {
            vendorSourceId: vendor.sourceId,
            billNumber: "A-1",
            currencyCode,
            amount,
            issueDate: date,
            dueDate: date,
            status: "unpaid",
            lines: [
              { description: "Taxed", amount: 100, taxName: "GST", taxAmount: 5 },
              ...(mixed ? [{ description: "Exempt", amount: 50 }] : []),
            ],
          });
        } else {
          // Only the gross and explicit tax are stored. No item breakdown.
          await post("resources/expenses", {
            vendor: "Example",
            date,
            amount,
            currencyCode,
            accountName: "Cash",
            taxInclusive: true,
            taxName1: "GST",
            taxAmount1: "5",
            taxPercent1: "5",
          });
        }
        const read = kind === "bill" ? billTaxLines : expenseTaxLines;
        const lines = read(app.db, loadTaxRules(app.db, true), currencyCode);
        expect(lines).toMatchObject([{ taxName: "GST", owedMinor: -500 }]);
        const report = (name: string) =>
          runReport(app.db, name, {
            start: "2026-05-01",
            end: "2026-05-31",
            asOf: "2026-05-31",
            currency: currencyCode,
            method: "accrual",
          });
        const balance = (name: string) =>
          report("trial-balance")
            .rows.filter((r) => r.label.startsWith(name + " ("))
            .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
        expect(balance("Sales Taxes Payable")).toBe(5);
        expect(balance(kind === "bill" ? "Accounts Payable" : "Cash")).toBe(-amount);
        const paid = report("tax-summary").summaryCards?.find(
          (c) => c.label === "Taxes Paid (Expenses)",
        );
        expect(Number(paid?.value)).toBe(5);
        // For an aggregate expense, accept an explicit unknown if no exact base is available.
        const acceptable = kind === "expense" && mixed ? [10000, null] : [10000];
        expect(acceptable).toContain(lines[0].taxableMinor);
      } finally {
        app.close();
      }
    });
  }
}

// #357: $100 + 5% GST ($5.00) + 9.975% QST compounding on $105 ($10.47375, so $10.47).
for (const compound of [true, false]) {
  it(`expense with a ${compound ? "compound" : "non-compound"} second tax`, async () => {
    const app = createTestApp();
    async function post(path: string, body: object) {
      const { status, json } = await app.request("POST", "/api/" + path, body);
      if (status < 200 || status >= 300) throw Error(path + " " + status + " " + json.error);
      return json.data;
    }
    try {
      await post("setup", {
        business: {
          name: "Example",
          country: "CA",
          province: "Quebec",
          currency: "CAD",
          locale: "en-CA",
          timezone: "America/Toronto",
        },
        owner: TEST_OWNER,
      });
      await post("resources/taxes", { name: "GST", amount: "5", recoverable: true });
      await post("resources/taxes", { name: "QST", amount: "9.975", compound, recoverable: true });
      await post("resources/expenses", {
        vendor: "Example",
        date: "2026-05-15",
        amount: 115.47,
        currencyCode: "CAD",
        accountName: "Cash",
        taxInclusive: true,
        taxName1: "GST",
        taxAmount1: "5",
        taxPercent1: "5",
        taxName2: "QST",
        taxAmount2: "10.47",
        taxPercent2: "9.975",
      });
      const lines = expenseTaxLines(app.db, loadTaxRules(app.db, true), "CAD");
      expect(lines).toMatchObject([
        { taxName: "GST", owedMinor: -500, taxableMinor: 10000 },
        // Not marked compound: 9.975% of $100 is $9.98, not $10.47, so the base stays unknown.
        { taxName: "QST", owedMinor: -1047, taxableMinor: compound ? 10500 : null },
      ]);
    } finally {
      app.close();
    }
  });
}
