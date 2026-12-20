/**
 * GET /api/dashboard/widgets: the dashboard page's currencies, years, Outstanding Invoices and
 * Spending, worked out on the server (the page used to load every invoice and expense).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

describe("dashboard widgets", () => {
  it("says an empty business is empty, then sums what clients owe and what was spent", async () => {
    const app = await owner();
    const empty = await app.request("GET", "/api/dashboard/widgets");
    expect(empty.status).toBe(200);
    expect(empty.json.data.empty).toBe(true);
    const base = empty.json.data.currencies[0];
    const year = empty.json.data.years[0];
    expect(empty.json.data.outstanding).toMatchObject({ currency: base, total: 0 });

    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
      })
    ).json.data;
    const invoice = async (body: Record<string, unknown>) =>
      (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          lines: [{ name: "Work", qty: 1, unitCost: 100 }],
          ...body,
        })
      ).json.data;
    // Overdue for years, not yet due, archived (still owed), a draft (not owed) and another currency.
    await invoice({ createDate: "2021-01-05", dueDate: "2021-02-04" });
    await invoice({ createDate: empty.json.data.today, dueDate: "2999-01-01" });
    const archived = await invoice({ createDate: "2022-03-01", dueDate: "2022-03-31" });
    await app.request("POST", `/api/resources/invoices/${archived.sourceId}/actions/archive`, {});
    await invoice({ status: "draft", createDate: "2023-01-01" });
    await invoice({ currencyCode: "EUR", createDate: "2023-05-01", dueDate: "2023-06-01" });

    const categories = (await app.request("GET", "/api/resources/expenseCategories")).json.data;
    const spend = (categorySourceId: string | undefined, amount: number, date: string) =>
      app.request("POST", "/api/expenses", {
        categorySourceId,
        vendor: "Paper & Co.",
        amount,
        date,
      });
    await spend(categories[0].sourceId, 40, empty.json.data.today);
    await spend(categories[0].sourceId, 10, empty.json.data.today);
    await spend(categories[1].sourceId, 25, empty.json.data.today);
    await spend(categories[1].sourceId, 99, "2020-06-01");

    const w = (await app.request("GET", "/api/dashboard/widgets")).json.data;
    expect(w.empty).toBe(false);
    expect(w.currencies).toEqual([base, "EUR"]);
    expect(w.years).toEqual(expect.arrayContaining([year, "2023", "2021", "2020"]));
    expect(w.outstanding.total).toBe(300);
    expect(w.outstanding.overdue).toBe(200);
    expect(w.outstanding.notYetOverdue).toBe(100);
    expect(w.outstanding.aging["91+"]).toBe(200);
    expect(w.spending).toMatchObject({ currency: base, period: year, total: 75 });
    expect(w.spending.categories).toEqual(
      expect.arrayContaining([
        {
          id: categories[0].sourceId,
          name: categories[0].category ?? expect.any(String),
          amount: 50,
        },
        {
          id: categories[1].sourceId,
          name: categories[1].category ?? expect.any(String),
          amount: 25,
        },
      ]),
    );

    const eur = (await app.request("GET", "/api/dashboard/widgets?outstandingCurrency=eur")).json
      .data;
    expect(eur.outstanding).toMatchObject({ currency: "EUR", total: 100, overdue: 100 });
    const old = (await app.request("GET", "/api/dashboard/widgets?spendingPeriod=2020")).json.data;
    expect(old.spending.total).toBe(99);
    const all = (await app.request("GET", "/api/dashboard/widgets?spendingPeriod=all")).json.data;
    expect(all.spending.total).toBe(174);
  });

  it("gives the Unbilled Time card its own call, the same figure as GET /api/dashboard (#530)", async () => {
    const app = await owner();
    const year = new Date().getUTCFullYear();
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data.sourceId as string;
    for (const [day, duration] of [
      [`${year}-03-02`, 3600],
      [`${year - 3}-03-02`, 7200],
    ] as const)
      expect(
        (
          await app.request("POST", "/api/resources/timeEntries", {
            clientSourceId: client,
            startedAt: `${day}T09:00:00Z`,
            duration,
            billable: true,
          })
        ).status,
      ).toBe(201);
    for (const query of ["", `?year=${year}`, `?year=${year - 3}`, "?year=1066"]) {
      const card = await app.request("GET", `/api/dashboard/unbilled-time${query}`);
      expect(card.status).toBe(200);
      const summary = await app.request("GET", `/api/dashboard${query}`);
      expect(card.json.unbilledTime, query).toEqual(summary.json.unbilledTime);
    }
    expect(
      (await app.request("GET", "/api/dashboard/unbilled-time")).json.unbilledTime.totalSeconds,
    ).toBe(10_800);
  });
});
