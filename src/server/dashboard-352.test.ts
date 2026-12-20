// #352: the dashboard agrees with its reports. Spending counts archived expenses (not deleted ones),
// and Unbilled Time never adds currencies together (each client's time bills in its currency), nor
// does Time Entry Details. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(method + " " + path + " " + r.status + " " + r.json.error);
  return r.json.data ?? r.json;
}

function client(sourceId: string, currencyCode: string) {
  app.db
    .insert(schema.clients)
    .values({ sourceId, organization: `Example ${currencyCode}`, currencyCode, rawJson: {} })
    .run();
}
function project(sourceId: string, clientSourceId: string) {
  app.db
    .insert(schema.projects)
    .values({
      sourceId,
      title: `Project ${sourceId}`,
      clientSourceId,
      active: true,
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();
}
function time(sourceId: string, projectSourceId: string, duration: number) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      duration,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      billable: true,
      rawJson: {},
    })
    .run();
}

describe("#352 dashboard numbers", () => {
  it("Spending counts archived expenses, not deleted ones, as the Expense Report does", async () => {
    const add = (amount: string) =>
      api("POST", "resources/expenses", { vendor: "Paper Co.", date: "2026-05-01", amount });
    await add("100.00");
    const archived = await add("30.00");
    const deleted = await add("50.00");
    await api("PUT", `expenses/${archived.sourceId}`, { visibilityState: 2 });
    await api("DELETE", `expenses/${deleted.sourceId}`);

    const w = await api("GET", "dashboard/widgets?spendingPeriod=2026");
    expect(w.spending.total).toBe(130);
    const summary = await api("GET", "dashboard?year=2026");
    expect(
      summary.spendingByCategory.reduce((s: number, c: { amount: number }) => s + c.amount, 0),
    ).toBe(130);
    const report = runReport(app.db, "expense-report", {
      start: "2026-01-01",
      end: "2026-12-31",
      currency: "CAD",
    });
    expect(report.summaryCards?.find((c) => /Total/.test(c.label))?.value).toBe(130);
  });

  it("Unbilled Time keeps each client's currency apart, as their invoices do", async () => {
    client("c-cad", "CAD");
    client("c-usd", "USD");
    project("p-cad", "c-cad");
    project("p-usd", "c-usd");
    time("t-cad", "p-cad", 7200);
    time("t-usd", "p-usd", 3600);

    const card = (await api("GET", "dashboard/unbilled-time?year=2026")).unbilledTime;
    expect(card.currency).toBe("CAD");
    expect(card.billableAmount).toBe(200);
    expect(card.totalSeconds).toBe(10_800);
    expect(card.byCurrency).toEqual([
      { currency: "CAD", seconds: 7200, amount: 200, unratedSeconds: 0, entries: 1 },
      { currency: "USD", seconds: 3600, amount: 100, unratedSeconds: 0, entries: 1 },
    ]);
    const usd = (await api("GET", "dashboard/unbilled-time?year=2026&currency=usd")).unbilledTime;
    expect(usd).toMatchObject({ currency: "USD", billableAmount: 100 });
    expect((await api("GET", "dashboard?year=2026")).unbilledTime).toEqual(card);

    // Time Entry Details: only the report currency's time, with a note about the rest.
    const period = { start: "2026-01-01", end: "2026-12-31" };
    const total = (currency: string) => {
      const r = runReport(app.db, "time-entry-details", { ...period, currency });
      const row = r.rows.find((x) => x.kind === "total")!;
      return { hours: row.cells[6], value: row.cells[7], footnotes: r.footnotes ?? [] };
    };
    expect(total("CAD")).toMatchObject({ hours: "2.00h", value: 200 });
    expect(total("CAD").footnotes.join(" ")).toContain("USD");
    expect(total("USD")).toMatchObject({ hours: "1.00h", value: 100 });
  });
});
