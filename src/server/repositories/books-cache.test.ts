/**
 * Summed report views (Balance Sheet, Trial Balance, Account Balances, Cash Flow, Credit Balance)
 * are kept between requests while the books are unchanged (src/server/repositories/request-cache.ts)
 * and dropped by any change made through the API.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { booksChanged, enableBooksCache } from "./request-cache";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const cash = (r: { rows: Array<{ label: string; cells: unknown[] }> }) =>
  r.rows.find((x) => /^Total Assets/.test(x.label))?.cells[0];

describe("report summaries kept between requests", () => {
  it("reuses a Balance Sheet until something changes through the API", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    enableBooksCache(t.db);
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2025-03-01",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const asOf = "/api/reports/balance-sheet?asOf=2025-12-31";
    const first = (await t.request("GET", asOf)).json;
    expect(cash(first)).toBe(100);

    // Written behind the API's back: the kept summary is still used (the cache is in play)...
    t.db
      .insert(schema.otherIncomes)
      .values({
        sourceId: "oi-1",
        amount: "50.00",
        currencyCode: "USD",
        date: "2025-04-01",
        rawJson: {},
      })
      .run();
    expect(cash((await t.request("GET", asOf)).json)).toBe(100);

    // ...and any change through the API drops it.
    booksChanged(t.db);
    expect(cash((await t.request("GET", asOf)).json)).toBe(150);
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2025-05-01",
      lines: [{ name: "Work", qty: 1, unitCost: 10 }],
    });
    expect(cash((await t.request("GET", asOf)).json)).toBe(160);
  });
});
