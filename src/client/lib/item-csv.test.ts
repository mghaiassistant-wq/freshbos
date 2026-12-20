import { describe, expect, it } from "vite-plus/test";
import { parseCsv, parseCsvRecords } from "./csv";
import { planItemImport, unknownItemCsvHeaders } from "./item-csv";

const plan = (csv: string, existingNames: string[] = []) =>
  planItemImport(parseCsv(csv), { existingNames, defaultCurrency: "USD", locale: "en-US" });

describe("planItemImport (#685)", () => {
  it("reads columns by header name, in any order", () => {
    const p = plan(
      'Rate,Name,Description,SKU,Stock,Currency\n10,Acme Widget,desc,SKU1,,usd\n"1,234.50",Acme Big,"has ""quotes""",SKU2,4,USD\n',
    );
    expect(p.problems).toEqual([]);
    expect(p.items).toEqual([
      {
        name: "Acme Widget",
        description: "desc",
        sku: "SKU1",
        stock: null,
        rate: "10.00",
        currency: "USD",
      },
      {
        name: "Acme Big",
        description: 'has "quotes"',
        sku: "SKU2",
        stock: "4",
        rate: "1234.50",
        currency: "USD",
      },
    ]);
  });

  it("keeps a quoted multi-line description in one item", () => {
    const p = plan('Name,Description\nAcme Multi,"line one\nline two"\n');
    expect(p.items).toHaveLength(1);
    expect(p.items[0].description).toBe("line one\nline two");
  });

  it("reads Export Items' own headers back", () => {
    const p = plan(
      "name,description,sku,current_stock,rate,currency,taxes\nAcme Bolt,,B1,3,2.50,CAD,\n",
    );
    expect(p.items[0]).toMatchObject({
      name: "Acme Bolt",
      stock: "3",
      rate: "2.50",
      currency: "CAD",
    });
    expect(unknownItemCsvHeaders(["name", "taxes"])).toEqual(["taxes"]);
  });

  it("refuses bad rows instead of importing them as $0 or 'Imported Item'", () => {
    const p = plan(
      "Name,Rate,Stock,Currency\nAcme Bad,abc,,USD\nAcme Neg,-15,,USD\n,5,,USD\nAcme Yen,1.5,,JPY\nAcme Stock,1,2.5,USD\nAcme Cur,1,,XYZ\n",
    );
    expect(p.items).toEqual([]);
    expect(p.problems).toHaveLength(6);
    expect(p.problems[0]).toMatch(/^Line 2: rate "abc" is not a number/);
    expect(p.problems[1]).toMatch(/^Line 3: .*negative/);
    expect(p.problems[2]).toMatch(/^Line 4: needs a name/);
    expect(p.problems[3]).toMatch(/^Line 5: .*whole numbers/);
    expect(p.problems[4]).toMatch(/^Line 6: stock/);
    expect(p.problems[5]).toMatch(/^Line 7: .*currency code/);
  });

  it("needs a Name column", () => {
    expect(plan("Title2,Rate\nx,1\n").problems[0]).toMatch(/needs a "Name" column/);
  });

  it("skips items that already exist or repeat in the file", () => {
    const p = plan("Name,Rate\nAcme Widget,1\nacme widget,2\nAcme New,3\nAcme New,4\n", [
      "ACME WIDGET",
    ]);
    expect(p.items.map((i) => i.name)).toEqual(["Acme New"]);
    expect(p.duplicates).toBe(3);
  });

  it("names the file's line, after a multi-line quoted field or a blank line (#763)", () => {
    const { rows, lines } = parseCsvRecords(
      'Name,Description,Rate\nAcme One,"line one\nline two",1\n\nAcme Bad,,abc\n',
    );
    const p = planItemImport(rows, { lines, defaultCurrency: "USD", locale: "en-US" });
    expect(lines).toEqual([2, 5]);
    expect(p.problems).toEqual(['Line 5: rate "abc" is not a number']);
  });

  it("keeps a rate to 4 decimals, as an item saved from a line does (#763)", () => {
    const p = plan("Name,Rate,Currency\nAcme Bolt,0.0055,USD\nAcme Nut,12.12345,USD\n");
    expect(p.problems).toEqual([
      'Line 3: rate "12.12345": Enter the rate with no more than 4 decimal places',
    ]);
    expect(plan("Name,Rate\nAcme Bolt,0.0055\n").items[0].rate).toBe("0.0055");
    // Stored like every amount: a whole-unit currency's rate is kept in cents.
    expect(plan("Name,Rate,Currency\nAcme Yen,1500,JPY\n").items[0].rate).toBe("1500.00");
    expect(plan("Name,Rate,Currency\nAcme Dinar,1.5,KWD\n").items[0].rate).toBe("1.500");
  });
});
