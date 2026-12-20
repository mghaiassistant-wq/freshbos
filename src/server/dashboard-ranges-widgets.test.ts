// #565: dashboard date ranges and Unbilled Time by client; #568: Revenue and Expenses, and the
// invoices behind Outstanding Invoices. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_OWNER } from "./test-utils";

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

function client(sourceId: string, organization: string, currencyCode = "CAD") {
  app.db.insert(schema.clients).values({ sourceId, organization, currencyCode, rawJson: {} }).run();
}
function project(sourceId: string, clientSourceId: string, title: string) {
  app.db
    .insert(schema.projects)
    .values({
      sourceId,
      title,
      clientSourceId,
      active: true,
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();
}
function time(sourceId: string, projectSourceId: string, duration: number, day: string) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      duration,
      startedAt: `${day}T10:00:00`,
      localStartedAt: `${day}T10:00:00`,
      billable: true,
      rawJson: {},
    })
    .run();
}

describe("dashboard date ranges (#565)", () => {
  it("Spending takes any date range", async () => {
    for (const [date, amount] of [
      ["2026-02-10", "10.00"],
      ["2026-03-05", "20.00"],
      ["2026-05-01", "40.00"],
    ])
      await api("POST", "resources/expenses", { vendor: "Paper Co.", date, amount });
    const w = await api("GET", "dashboard/widgets?spendingStart=2026-02-01&spendingEnd=2026-03-31");
    expect(w.spending).toMatchObject({ period: "2026-02-01..2026-03-31", total: 30 });
    // A backwards range is ignored: the default fiscal year.
    const bad = await api(
      "GET",
      "dashboard/widgets?spendingStart=2026-04-01&spendingEnd=2026-03-01",
    );
    expect(bad.spending.period).toMatch(/^\d{4}$/);
  });

  it("Unbilled Time takes a range and breaks the time down by client and project", async () => {
    client("c-a", "Acme Inc.");
    client("c-b", "Example Ltd.", "USD");
    project("p-a1", "c-a", "Website");
    project("p-a2", "c-a", "Logo");
    project("p-b", "c-b", "App");
    time("t1", "p-a1", 3600, "2026-03-02");
    time("t2", "p-a2", 1800, "2026-03-03");
    time("t3", "p-b", 7200, "2026-03-04");
    time("t4", "p-a1", 3600, "2025-06-01");

    const card = (await api("GET", "dashboard/unbilled-time?start=2026-01-01&end=2026-12-31"))
      .unbilledTime;
    expect(card.totalSeconds).toBe(12_600);
    expect(card.byClient).toEqual([
      {
        clientSourceId: "c-b",
        clientName: "Example Ltd.",
        currency: "USD",
        seconds: 7200,
        amount: 200,
        unratedSeconds: 0,
        entries: 1,
        projects: [{ projectSourceId: "p-b", title: "App", seconds: 7200 }],
      },
      {
        clientSourceId: "c-a",
        clientName: "Acme Inc.",
        currency: "CAD",
        seconds: 5400,
        amount: 150,
        unratedSeconds: 0,
        entries: 2,
        projects: [
          { projectSourceId: "p-a1", title: "Website", seconds: 3600 },
          { projectSourceId: "p-a2", title: "Logo", seconds: 1800 },
        ],
      },
    ]);
    // Per currency, as before: never added across currencies.
    expect(
      card.byCurrency.map((c: { currency: string; amount: number }) => [c.currency, c.amount]),
    ).toEqual([
      ["CAD", 150],
      ["USD", 200],
    ]);
    const march = (await api("GET", "dashboard/unbilled-time?start=2026-03-03&end=2026-03-03"))
      .unbilledTime;
    expect(march.totalSeconds).toBe(1800);
    const all = (await api("GET", "dashboard/unbilled-time")).unbilledTime;
    expect(all.totalSeconds).toBe(16_200);
  });
});

describe("Revenue and Expenses, and Outstanding Invoices' invoices (#568)", () => {
  it("adds up six months of invoices and bills, and lists the invoices behind each bar", async () => {
    const w = await api("GET", "dashboard/widgets");
    const today: string = w.today;
    const c = (
      await api("POST", "resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
      })
    ).sourceId as string;
    const invoice = async (createDate: string, dueDate: string, amount: number) =>
      api("POST", "resources/invoices", {
        clientSourceId: c,
        status: "sent",
        createDate,
        dueDate,
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      });
    const paid = await invoice(today, "2999-01-01", 300);
    await api("POST", "resources/payments", {
      invoiceSourceId: paid.sourceId,
      amount: "300.00",
      date: today,
    });
    await invoice(today, "2999-01-01", 100);
    await invoice("2020-01-01", "2020-01-31", 50);

    const re = await api("GET", "dashboard/revenue-expenses");
    expect(re.currency).toBe("CAD");
    expect(re.months).toHaveLength(6);
    const now = re.months[5];
    expect(now.month).toBe(today.slice(0, 7));
    expect(now).toMatchObject({ received: 300, outstanding: 100, billsPaid: 0 });
    expect(re.months.slice(0, 5).every((m: { received: number }) => m.received === 0)).toBe(true);

    const owed = (await api("GET", "dashboard/widgets")).outstanding;
    expect(owed.total).toBe(150);
    expect(owed.invoices.overdue).toMatchObject({
      count: 1,
      top: [expect.objectContaining({ amount: 50, clientName: "Acme Inc." })],
    });
    expect(owed.invoices["91+"].count).toBe(1);
    expect(owed.invoices.notYetOverdue.top.map((i: { amount: number }) => i.amount)).toEqual([100]);
  });
});
