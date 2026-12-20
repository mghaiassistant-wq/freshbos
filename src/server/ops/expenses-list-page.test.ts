/** GET /api/expenses/page: the Expenses list filtered, sorted and paged on the server. */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Expenses list on the server", () => {
  it("pages, searches, filters and sorts, with recent expenses, merchants and category use", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const categories = (await app.request("GET", "/api/resources/expenseCategories")).json.data;
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const made: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const res = await app.request("POST", "/api/expenses", {
        categorySourceId: categories[i % 2].sourceId,
        vendor: i % 3 ? "Paper & Co." : "Cloud Hosting",
        amount: 10 + i,
        date: `2025-05-0${i + 1}`,
        notes: i === 5 ? "Team lunch" : "",
        ...(i === 4 ? { currencyCode: "EUR" } : {}),
        ...(i === 2 ? { clientSourceId: client.sourceId, billable: true } : {}),
      });
      made.push(res.json.data.sourceId);
    }
    await app.request("DELETE", `/api/expenses/${made[7]}`);

    const list = async (qs: string) =>
      (await app.request("GET", `/api/expenses/page?${qs}`)).json.data;
    const page = await list("limit=3");
    expect(page.total).toBe(7);
    expect(page.rows.map((r: { date: string }) => r.date)).toEqual([
      "2025-05-07",
      "2025-05-06",
      "2025-05-05",
    ]);
    expect(page.recent).toHaveLength(4);
    expect(page.merchants).toEqual(["Cloud Hosting", "Paper & Co."]);
    expect(page.categoryUsage[categories[0].sourceId]).toBe(4);
    expect((await list("merchant=cloud")).total).toBe(3);
    expect((await list("q=lunch")).total).toBe(1);
    expect((await list(`client=${client.sourceId}`)).total).toBe(1);
    expect((await list("billable=billable")).total).toBe(1);
    expect((await list(`category=${encodeURIComponent(categories[1].category)}`)).total).toBe(3);
    expect((await list("dateFrom=2025-05-02&dateTo=2025-05-03")).total).toBe(2);
    expect((await list("view=deleted")).total).toBe(1);
    // One currency's expenses (the dashboard's Spending links, #636).
    expect((await list("currency=EUR")).total).toBe(1);
    expect((await list("currency=eur")).total).toBe(1);
    expect(page.currencies).toContain("EUR");
    expect((await app.request("GET", "/api/expenses/page?currency=EURO")).status).toBe(400);
    const byAmount = await list("sort=amount&dir=asc&limit=2");
    expect(byAmount.rows.map((r: { amount: string }) => Number(r.amount))).toEqual([10, 11]);
    expect((await list("all=1")).rows).toHaveLength(7);
  });
});
