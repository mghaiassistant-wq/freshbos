/**
 * GET /api/bills/list: the Bills list filtered, sorted, paged and totalled on the server
 * (src/shared/bill-list.ts), with the stored payments that need review and the bills to link them to.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { billPayments } from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Bills list on the server", () => {
  it("pages, searches, filters and totals bills", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const vendor = (
      await app.request("POST", "/api/resources/billVendors", { name: "Paper & Co." })
    ).json.data;
    const other = (
      await app.request("POST", "/api/resources/billVendors", { name: "Example Fiber" })
    ).json.data;
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await app.request("POST", "/api/resources/bills", {
        vendorSourceId: i < 3 ? vendor.sourceId : other.sourceId,
        billNumber: `B-${i}`,
        issueDate: `2025-01-0${i + 1}`,
        dueDate: i === 0 ? "2025-01-31" : "2999-01-01",
        lines: [{ description: "Supplies", amount: 100 * (i + 1) }],
      });
      expect(res.status).toBeLessThan(300);
      made.push(res.json.data.sourceId);
    }
    // Pay the second bill in full.
    await app.request("POST", "/api/resources/billPayments", {
      billSourceId: made[1],
      amount: 200,
      date: "2025-01-10",
      type: "Check",
    });

    const list = async (qs: string) =>
      (await app.request("GET", `/api/bills/list?${qs}`)).json.data;
    const page = await list("limit=2");
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(2);
    expect(page.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([made[4], made[3]]);
    expect(page.rows[0]).toMatchObject({ lines: expect.any(Array), payments: [] });
    // Owed: 100 + 300 + 400 + 500; overdue: the first bill only. In thousandths, per currency (#460).
    expect(page.totals.outstanding).toEqual({ USD: 1300000 });
    expect(page.totals.overdue).toEqual({ USD: 100000 });
    expect(page.review.payments).toEqual([]);

    expect((await list("q=fiber")).total).toBe(2);
    expect((await list("q=B-2")).total).toBe(1);
    expect((await list("status=paid")).total).toBe(1);
    const paid = (await list("status=paid")).rows[0];
    expect(paid.payments).toHaveLength(1);
    const byAmount = await list("sort=amount&dir=asc&limit=1");
    expect(byAmount.rows[0].sourceId).toBe(made[0]);
    expect((await list("all=1")).rows).toHaveLength(5);

    // A stored payment that pays no bill is listed for review, with the open bills to link it to.
    app.db
      .insert(billPayments)
      .values({
        sourceId: "review-1",
        billSourceId: "missing-bill",
        vendorSourceId: vendor.sourceId,
        amount: "25.00",
        currencyCode: "USD",
        date: "2025-02-01",
        type: "Check",
        rawJson: {},
      })
      .run();
    const withReview = await list("limit=1");
    expect(withReview.review.payments.map((p: { sourceId: string }) => p.sourceId)).toEqual([
      "review-1",
    ]);
    expect(withReview.review.payments[0]).toMatchObject({ needsReview: true });
    expect(withReview.review.bills.map((b: { sourceId: string }) => b.sourceId).sort()).toEqual(
      [made[0], made[2], made[3], made[4]].sort(),
    );
  });
});
