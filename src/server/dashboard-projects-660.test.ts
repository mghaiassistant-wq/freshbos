// #660: leftovers from #580, #581 and #593. The dashboard's expense figures follow one rule
// (Spending's), Spending agrees with the Profit and Loss widget, Unbilled Time includes a flat-rate
// project's remaining price as Generate Invoice offers it, and a project moved to a client in another
// currency neither subtracts billing in the old currency nor strands the old currency's expenses.
// Fictional data only.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { recomputeProjectTotals } from "./repositories/resources";
import { runRecurringExpense } from "./recurring/recurring-expenses";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  const r = await app.request("POST", "/api/setup", {
    business: { ...TEST_BUSINESS, timezone: "UTC" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBe(200);
});
afterEach(() => app.close());

async function call(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(method + " " + path + " " + r.status + " " + r.json.error);
  return r.json;
}
async function api(method: string, path: string, body?: unknown) {
  const json = await call(method, path, body);
  return json.data ?? json;
}

describe("dashboard expense figures (#660)", () => {
  async function seedExpenses() {
    const add = (date: string, amount: number, extra: Record<string, unknown> = {}) =>
      api("POST", "resources/expenses", { vendor: "Paper Co.", date, amount, ...extra });
    // 2026: 410 paid, one of them 200.00 with 13% tax included (23.01 recoverable).
    await add("2026-03-10", 200, {
      taxName1: "HST",
      taxPercent1: "13",
      taxAmount1: "23.01",
      taxInclusive: true,
    });
    await add("2026-04-10", 100);
    const a1 = await add("2026-05-10", 60);
    const a2 = await add("2026-06-10", 50);
    await api("PUT", `expenses/${a1.sourceId}`, { visibilityState: 2 });
    await api("PUT", `expenses/${a2.sourceId}`, { visibilityState: 2 });
    // 2025: 999. A deleted one counts nowhere.
    await add("2025-07-10", 999);
    const gone = await add("2026-07-10", 30);
    await api("DELETE", `expenses/${gone.sourceId}`);
  }

  it("expensesTotal follows Spending: archived counted, deleted not, the selected year", async () => {
    await seedExpenses();
    const y2026 = await api("GET", "dashboard?year=2026");
    const y2025 = await api("GET", "dashboard?year=2025");
    const all = await api("GET", "dashboard");
    const spending = (s: { spendingByCategory: Array<{ amount: number }> }) =>
      Math.round(s.spendingByCategory.reduce((t, c) => t + c.amount * 100, 0)) / 100;

    // Net of the 23.01 recoverable tax, as Profit and Loss counts it.
    expect(y2026.expenses.total).toBe(386.99);
    expect(y2026.byCurrency.USD.expensesTotal).toBe(386.99);
    expect(spending(y2026)).toBe(386.99);
    expect(y2026.expenses.count).toBe(4);
    expect(y2025.expenses.total).toBe(999);
    expect(y2025.byCurrency.USD.expensesTotal).toBe(999);
    expect(all.expenses.total).toBe(1385.99);
    expect(all.byCurrency.USD.expensesTotal).toBe(1385.99);
    expect(spending(all)).toBe(1385.99);
  });

  it("Spending matches the Profit and Loss widget's Total Expenses (recoverable tax left out)", async () => {
    await seedExpenses();
    const w = await api("GET", "dashboard/widgets?spendingPeriod=2026");
    expect(w.spending.total).toBe(386.99);
    const summary = await api("GET", "dashboard?year=2026");
    const pnl = summary.profitAndLoss.months.reduce(
      (t: number, m: { expenses: number }) => t + Math.round(m.expenses * 100),
      0,
    );
    expect(pnl / 100).toBe(386.99);
    expect(w.spending.total).toBe(pnl / 100);
  });
});

describe("flat-rate projects on the dashboard and across currencies (#660)", () => {
  async function client(organization: string, currencyCode: string) {
    return api("POST", "resources/clients", { organization, currencyCode });
  }
  async function billTwoHours(clientSourceId: string) {
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId,
      rate: 100,
    });
    await api("POST", "resources/timeEntries", {
      projectSourceId: p.sourceId,
      startedAt: "2026-04-01T09:00:00Z",
      duration: 7200,
    });
    const inv = await call("POST", `resources/projects/${p.sourceId}/actions/generate_invoice`, {});
    expect(inv.data.amount).toBe("200.00");
    return p;
  }

  it("Unbilled Time includes a flat-rate project's remaining price, as Generate Invoice does", async () => {
    const acme = await client("Acme Inc.", "USD");
    const p = await billTwoHours(acme.sourceId);
    await api("PUT", `resources/projects/${p.sourceId}`, {
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const preview = await call(
      "POST",
      `resources/projects/${p.sourceId}/actions/generate_invoice`,
      { preview: true },
    );
    expect(preview.preview.total).toBe(800);

    const card = await api("GET", "dashboard/unbilled-time?currency=USD");
    expect(card.unbilledTime.billableAmount).toBe(800);
    expect(card.unbilledTime.byClient).toEqual([
      expect.objectContaining({ clientSourceId: acme.sourceId, currency: "USD", amount: 800 }),
    ]);
    // Not dated: a year filter doesn't drop it.
    const y = await api("GET", "dashboard?year=2026&currency=USD");
    expect(y.unbilledTime.billableAmount).toBe(800);
  });

  it("billing in another currency isn't taken off the price; it's noted", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const p = await billTwoHours(acme.sourceId);
    await api("PUT", `resources/projects/${p.sourceId}`, {
      clientSourceId: globex.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const preview = await call(
      "POST",
      `resources/projects/${p.sourceId}/actions/generate_invoice`,
      { preview: true },
    );
    expect(preview.preview.clientSourceId).toBe(globex.sourceId);
    expect(preview.preview.currencyCode).toBe("EUR");
    expect(preview.preview.total).toBe(1000);
    expect(JSON.stringify(preview.preview.lines)).toContain(
      "200.00 USD billed before in another currency, not subtracted",
    );
    const card = await api("GET", "dashboard/unbilled-time?currency=EUR");
    expect(card.unbilledTime.billableAmount).toBe(1000);

    // Billed in EUR, it's billed in full; a further EUR invoice is "already billed".
    const inv = await call("POST", `resources/projects/${p.sourceId}/actions/generate_invoice`, {});
    expect(inv.data.amount).toBe("1000.00");
    const again = await app.request(
      "POST",
      `/api/resources/projects/${p.sourceId}/actions/generate_invoice`,
      {},
    );
    expect(again.json.code).toBe("already_billed");
  });

  it("unbilled expenses in the old currency stay with the old client, and the response says so", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const initech = await client("Initech", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const usd = await api("POST", "resources/expenses", {
      vendor: "Example Supplies",
      date: "2026-04-02",
      amount: 50,
      currencyCode: "USD",
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      billable: true,
    });
    const eur = await api("POST", "resources/expenses", {
      vendor: "Example Supplies",
      date: "2026-04-03",
      amount: 20,
      currencyCode: "EUR",
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      billable: true,
    });

    const moved = await call("PUT", `resources/projects/${p.sourceId}`, {
      clientSourceId: globex.sourceId,
    });
    expect(moved.data.clientSourceId).toBe(globex.sourceId);
    expect(moved.data.expensesKeptWithPreviousClient).toBeUndefined();
    expect(moved.expensesKeptWithPreviousClient).toEqual([
      { sourceId: usd.sourceId, amount: "50.00", currencyCode: "USD", reason: "currency" },
    ]);
    const clientOf = (id: string) =>
      app.db
        .select({ c: schema.expenses.clientSourceId })
        .from(schema.expenses)
        .where(eq(schema.expenses.sourceId, id))
        .get()?.c;
    expect(clientOf(usd.sourceId)).toBe(acme.sourceId);
    expect(clientOf(eur.sourceId)).toBe(globex.sourceId);

    // Still billable: on the old client's Generate Invoice, in its currency.
    const summary = await call("POST", "resources/timeEntries/all/actions/unbilled_summary", {});
    const rows = (summary.data ?? summary.clients ?? summary) as Array<{
      clientSourceId: string;
      expenseCount: number;
      expenseAmount: number;
    }>;
    expect(rows.find((r) => r.clientSourceId === acme.sourceId)).toMatchObject({
      expenseCount: 1,
      expenseAmount: 50,
    });
    expect(rows.find((r) => r.clientSourceId === globex.sourceId)).toMatchObject({
      expenseCount: 1,
      expenseAmount: 20,
    });

    // On to a USD client: the EUR one stays with Globex, and the USD one left with Acme comes along.
    const back = await call("PUT", `resources/projects/${p.sourceId}`, {
      clientSourceId: initech.sourceId,
    });
    expect(back.expensesKeptWithPreviousClient).toEqual([
      { sourceId: eur.sourceId, amount: "20.00", currencyCode: "EUR", reason: "currency" },
    ]);
    expect(clientOf(eur.sourceId)).toBe(globex.sourceId);
    expect(clientOf(usd.sourceId)).toBe(initech.sourceId);
  });

  it("a project made internal leaves its unbilled expenses and billable time with the old client", async () => {
    const acme = await client("Acme Inc.", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const billable = await api("POST", "resources/timeEntries", {
      projectSourceId: p.sourceId,
      startedAt: "2026-04-01T09:00:00Z",
      duration: 3600,
      billable: true,
    });
    const nonBillable = await api("POST", "resources/timeEntries", {
      projectSourceId: p.sourceId,
      startedAt: "2026-04-02T09:00:00Z",
      duration: 1800,
      billable: false,
    });
    const exp = await api("POST", "resources/expenses", {
      vendor: "Example Supplies",
      date: "2026-04-02",
      amount: 50,
      currencyCode: "USD",
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      billable: true,
    });

    const moved = await call("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: null });
    expect(moved.data.clientSourceId).toBeNull();
    expect(moved.expensesKeptWithPreviousClient).toEqual([
      { sourceId: exp.sourceId, amount: "50.00", currencyCode: "USD", reason: "internal" },
    ]);
    expect(moved.timeKeptWithPreviousClient).toEqual([
      { sourceId: billable.sourceId, seconds: 3600 },
    ]);
    const timeClient = (id: string) =>
      app.db
        .select({ c: schema.timeEntries.clientSourceId })
        .from(schema.timeEntries)
        .where(eq(schema.timeEntries.sourceId, id))
        .get()?.c ?? null;
    expect(timeClient(billable.sourceId)).toBe(acme.sourceId);
    expect(timeClient(nonBillable.sourceId)).toBeNull();
    expect(
      app.db
        .select({ c: schema.expenses.clientSourceId })
        .from(schema.expenses)
        .where(eq(schema.expenses.sourceId, exp.sourceId))
        .get()?.c,
    ).toBe(acme.sourceId);

    // Still invoiceable: on Acme's Generate Invoice, the hour and the expense.
    const summary = await call("POST", "resources/timeEntries/all/actions/unbilled_summary", {});
    const rows = (summary.data ?? summary.clients ?? summary) as Array<Record<string, unknown>>;
    expect(rows.find((r) => r.clientSourceId === acme.sourceId)).toMatchObject({
      seconds: 3600,
      amount: 100,
      expenseCount: 1,
      expenseAmount: 50,
    });
    const inv = await call("POST", "resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: acme.sourceId,
    });
    expect(inv.data.clientSourceId).toBe(acme.sourceId);
    expect(inv.data.amount).toBe("100.00");
  });

  it("a flat-rate project billed in full stays billed in full after a currency change", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const logo = await api("POST", "resources/projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const site = await api("POST", "resources/projects", {
      title: "Site",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 2500,
    });
    for (const p of [logo, site]) {
      const inv = await call(
        "POST",
        `resources/projects/${p.sourceId}/actions/generate_invoice`,
        {},
      );
      expect(inv.ok).toBe(true);
    }
    // The client's currency changes: nothing is offered again.
    await api("PUT", `resources/clients/${acme.sourceId}`, { currencyCode: "CAD" });
    const review = await app.request(
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { clientSourceId: acme.sourceId, preview: true },
    );
    expect(review.json.preview?.total ?? 0).toBe(0);
    const card = await api("GET", "dashboard/unbilled-time?currency=CAD");
    expect(card.unbilledTime.billableAmount).toBe(0);
    const summary = await call("POST", "resources/timeEntries/all/actions/unbilled_summary", {});
    const rows = (summary.data ?? summary.clients ?? summary) as Array<{ clientSourceId: string }>;
    expect(rows.find((r) => r.clientSourceId === acme.sourceId)).toBeUndefined();

    // Moved to a EUR client: "already billed", in the currency it was billed in; Bill it again works.
    await api("PUT", `resources/projects/${logo.sourceId}`, { clientSourceId: globex.sourceId });
    const again = await app.request(
      "POST",
      `/api/resources/projects/${logo.sourceId}/actions/generate_invoice`,
      {},
    );
    expect(again.json.code).toBe("already_billed");
    expect(again.json.alreadyBilled[0]).toMatchObject({
      billedAmount: "1000.00",
      currencyCode: "USD",
    });
    expect(again.json.error).toContain("already billed 1000.00 USD");
    const rebill = await call(
      "POST",
      `resources/projects/${logo.sourceId}/actions/generate_invoice`,
      { rebill: true },
    );
    expect(rebill.data.amount).toBe("1000.00");
    expect(rebill.data.currencyCode).toBe("EUR");
  });

  it("an expense left with an earlier client comes back when the project returns to its currency", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const initech = await client("Initech", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const usd = await api("POST", "resources/expenses", {
      vendor: "Example Supplies",
      date: "2026-04-02",
      amount: 50,
      currencyCode: "USD",
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      billable: true,
    });
    const cad = await api("POST", "resources/expenses", {
      vendor: "Example Supplies",
      date: "2026-04-03",
      amount: 30,
      currencyCode: "CAD",
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      billable: true,
    });
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: globex.sourceId });
    const clientOf = (id: string) =>
      app.db
        .select({ c: schema.expenses.clientSourceId })
        .from(schema.expenses)
        .where(eq(schema.expenses.sourceId, id))
        .get()?.c;
    expect(clientOf(usd.sourceId)).toBe(acme.sourceId);

    // While it's with Acme, the project's own invoice doesn't list it (Globex can't be billed for
    // Acme's expense), so there's nothing to bill rather than "belongs to another client".
    const stranded = await app.request(
      "POST",
      `/api/resources/projects/${p.sourceId}/actions/generate_invoice`,
      { includeExpenses: true, preview: true, currencyCode: "USD" },
    );
    expect(String(stranded.json.error ?? "")).not.toMatch(/another client/);
    expect(JSON.stringify(stranded.json.preview?.lines ?? [])).not.toContain("Example Supplies");

    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: initech.sourceId });
    expect(clientOf(usd.sourceId)).toBe(initech.sourceId);
    // The CAD one stays with Acme: no USD client bills it either.
    expect(clientOf(cad.sourceId)).toBe(acme.sourceId);

    const inv = await call("POST", `resources/projects/${p.sourceId}/actions/generate_invoice`, {
      includeExpenses: true,
    });
    expect(inv.data.clientSourceId).toBe(initech.sourceId);
    expect(inv.data.amount).toBe("50.00");
  });
});

describe("#660 second re-test", () => {
  async function client(organization: string, currencyCode: string) {
    return api("POST", "resources/clients", { organization, currencyCode });
  }

  it("hourly billing in another currency never makes a flat-rate project billed in full", async () => {
    const yen = await client("Acme Inc.", "JPY");
    const usd = await client("Globex", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: yen.sourceId,
      rate: 5000,
    });
    await api("POST", "resources/timeEntries", {
      projectSourceId: p.sourceId,
      startedAt: "2026-04-01T09:00:00Z",
      duration: 7200,
    });
    const inv = await call("POST", `resources/projects/${p.sourceId}/actions/generate_invoice`, {});
    expect(Number(inv.data.amount)).toBe(10000);
    await api("PUT", `resources/projects/${p.sourceId}`, {
      clientSourceId: usd.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const preview = await call(
      "POST",
      `resources/projects/${p.sourceId}/actions/generate_invoice`,
      { preview: true },
    );
    expect(preview.preview.currencyCode).toBe("USD");
    expect(preview.preview.total).toBe(1000);
    expect(JSON.stringify(preview.preview.lines)).toContain(
      "JPY billed before in another currency, not subtracted",
    );
    const card = await api("GET", "dashboard/unbilled-time?currency=USD");
    expect(card.unbilledTime.billableAmount).toBe(1000);
  });

  it("a flat-rate line for the full price in another currency still counts as billed in full", async () => {
    const yen = await client("Acme Inc.", "JPY");
    const usd = await client("Globex", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Logo",
      clientSourceId: yen.sourceId,
      projectType: "fixed_price",
      fixedPrice: 150000,
    });
    expect(
      (await call("POST", `resources/projects/${p.sourceId}/actions/generate_invoice`, {})).ok,
    ).toBe(true);
    // Moved, price unchanged: still billed in full (a new price would clear it).
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: usd.sourceId });
    const again = await app.request(
      "POST",
      `/api/resources/projects/${p.sourceId}/actions/generate_invoice`,
      {},
    );
    expect(again.json.code).toBe("already_billed");
    expect(again.json.alreadyBilled[0].currencyCode).toBe("JPY");
  });

  it("refuses an expense for another client than its project's (API and MCP's create_expense)", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const body = {
      vendor: "Example Supplies",
      date: "2026-04-02",
      amount: 50,
      projectSourceId: p.sourceId,
      clientSourceId: globex.sourceId,
      billable: true,
    };
    for (const path of ["/api/expenses", "/api/resources/expenses"]) {
      const r = await app.request("POST", path, body);
      expect(r.status, path).toBe(400);
      expect(r.json.error).toMatch(/belongs to another client/);
    }
    // The project's own client, or no client, is fine; so is an internal project.
    const ok = await api("POST", "expenses", { ...body, clientSourceId: acme.sourceId });
    const bad = await app.request("PUT", `/api/expenses/${ok.sourceId}`, {
      clientSourceId: globex.sourceId,
    });
    expect(bad.status).toBe(400);
    const internal = await api("POST", "resources/projects", { title: "Admin" });
    await api("POST", "expenses", { ...body, projectSourceId: internal.sourceId });
  });

  it("an expense recorded for another client stays with it when the project moves", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "USD");
    const initech = await client("Initech", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    // Recorded before the check (or imported): Initech's expense on Acme's project.
    const e = await api("POST", "expenses", {
      vendor: "Example Supplies",
      date: "2026-04-02",
      amount: 50,
      clientSourceId: initech.sourceId,
      billable: true,
    });
    app.db
      .update(schema.expenses)
      .set({ projectSourceId: p.sourceId })
      .where(eq(schema.expenses.sourceId, e.sourceId))
      .run();
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: globex.sourceId });
    const row = app.db
      .select({ c: schema.expenses.clientSourceId })
      .from(schema.expenses)
      .where(eq(schema.expenses.sourceId, e.sourceId))
      .get();
    expect(row?.c).toBe(initech.sourceId);
    // Editing it (not its client or project) still works.
    await api("PUT", `expenses/${e.sourceId}`, { notes: "Printer paper" });
  });

  it("a bill on file completes the getting-started card's expense step", async () => {
    expect((await api("GET", "dashboard/widgets")).empty).toBe(true);
    const v = await api("POST", "resources/billVendors", {
      name: "Example Landlord",
      currencyCode: "USD",
    });
    await api("POST", "resources/bills", {
      vendorSourceId: v.sourceId,
      bill_number: "RENT-1",
      issue_date: "2026-11-01",
      due_date: "2026-11-30",
      currencyCode: "USD",
      lines: [{ category: "Rent", amount: "1000.00" }],
    });
    expect((await api("GET", "dashboard/widgets")).empty).toBe(false);
  });

  it("the JPY Expense Report footnote is in whole yen", async () => {
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-10",
      amount: 1000,
      currencyCode: "JPY",
      taxName1: "Consumption Tax",
      taxPercent1: "10",
      taxInclusive: true,
    });
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-11",
      amount: 500,
      currencyCode: "JPY",
    });
    const r = runReport(app.db, "expense-report", {
      start: "2026-01-01",
      end: "2026-12-31",
      currency: "JPY",
    });
    const notes = (r.footnotes ?? []).join(" ");
    expect(notes).toContain("91 JPY of that is recoverable sales tax");
    expect(notes).toContain("(1409 JPY)");
  });
});

describe("#660 third re-test: billed in full is recorded on the project", () => {
  async function client(organization: string, currencyCode: string) {
    return api("POST", "resources/clients", { organization, currencyCode });
  }
  const generate = (pid: string, body: Record<string, unknown> = {}) =>
    app.request("POST", `/api/resources/projects/${pid}/actions/generate_invoice`, body);
  const offered = async (pid: string) => (await generate(pid, { preview: true })).json;
  const projectRaw = (pid: string) =>
    app.db
      .select({ raw: schema.projects.rawJson })
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, pid))
      .get()?.raw as Record<string, any>;
  async function hours(pid: string, seconds: number) {
    await api("POST", "resources/timeEntries", {
      projectSourceId: pid,
      startedAt: "2026-04-01T09:00:00Z",
      duration: seconds,
    });
  }

  it("hourly then the rest of the price: billed in full after a move and a currency change", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    await hours(p.sourceId, 3 * 3600);
    expect((await generate(p.sourceId)).json.data.amount).toBe("300.00");
    await api("PUT", `resources/projects/${p.sourceId}`, {
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    expect((await generate(p.sourceId)).json.data.amount).toBe("700.00");
    expect(projectRaw(p.sourceId).billed_in_full).toMatchObject({
      currency: "USD",
      price: "1000.00",
    });

    // The client's currency changes: nothing offered.
    await api("PUT", `resources/clients/${acme.sourceId}`, { currencyCode: "CAD" });
    const afterCad = await offered(p.sourceId);
    expect(afterCad.preview.total).toBe(0);
    expect(afterCad.preview.alreadyBilled).toHaveLength(1);
    // Moved to a EUR client: still billed in full; Unbilled Time agrees.
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: globex.sourceId });
    const again = await generate(p.sourceId);
    expect(again.json.code).toBe("already_billed");
    expect(again.json.alreadyBilled[0]).toMatchObject({
      billedAmount: "1000.00",
      currencyCode: "USD",
    });
    expect(
      (await api("GET", "dashboard/unbilled-time?currency=EUR")).unbilledTime.billableAmount,
    ).toBe(0);

    // A new price after the move: billed in full in USD, so still billed in full (#660, safer).
    await api("PUT", `resources/projects/${p.sourceId}`, { fixedPrice: 2000 });
    const raised = await generate(p.sourceId);
    expect(raised.json.code).toBe("already_billed");
    expect(raised.json.error).toContain("already billed 1000.00 USD");

    // Bill it again bills the new price and sets the mark again, in the new currency.
    const rebill = await generate(p.sourceId, { rebill: true });
    expect(rebill.json.data).toMatchObject({ currencyCode: "EUR", amount: "2000.00" });
    expect(projectRaw(p.sourceId).billed_in_full).toMatchObject({
      currency: "EUR",
      price: "2000.00",
    });
    // A new price in the project's own currency, above what it billed: the rest is offered.
    await api("PUT", `resources/projects/${p.sourceId}`, { fixedPrice: 2500 });
    expect(projectRaw(p.sourceId).billed_in_full).toBeNull();
    expect((await offered(p.sourceId)).preview.total).toBe(500);
    // Back to 2,000: billed in full again.
    await api("PUT", `resources/projects/${p.sourceId}`, { fixedPrice: 2000 });
    expect((await generate(p.sourceId)).json.code).toBe("already_billed");

    // Deleting that invoice: the EUR mark no longer counts; the price is offered again, the USD
    // billing noted.
    await api("DELETE", `resources/invoices/${rebill.json.data.sourceId}`);
    const afterDelete = await offered(p.sourceId);
    expect(afterDelete.preview.total).toBe(2000);
    expect(JSON.stringify(afterDelete.preview.lines)).toContain(
      "USD billed before in another currency",
    );
  });

  it("a deleted invoice restored after a move puts billed in full back", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const p = await api("POST", "resources/projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const inv = (await generate(p.sourceId)).json.data;
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: globex.sourceId });
    await api("DELETE", `resources/invoices/${inv.sourceId}`);
    expect((await offered(p.sourceId)).preview.total).toBe(1000);
    await api("POST", `resources/invoices/${inv.sourceId}/actions/restore`, {});
    const again = await generate(p.sourceId);
    expect(again.json.code).toBe("already_billed");
    expect(again.json.alreadyBilled[0].currencyCode).toBe("USD");
  });

  it("an edited flat-rate line description doesn't matter", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const p = await api("POST", "resources/projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const inv = (await generate(p.sourceId)).json.data;
    await api("PUT", `resources/invoices/${inv.sourceId}`, {
      lines: [
        {
          name: "Logo",
          description: "Logo design",
          qty: 1,
          unitCost: 1000,
          projectSourceId: p.sourceId,
        },
      ],
    });
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: globex.sourceId });
    expect((await generate(p.sourceId)).json.code).toBe("already_billed");
  });

  it("billed by the hour in two currencies, then the rest: billed in full after moving back", async () => {
    const acme = await client("Acme Inc.", "USD");
    const globex = await client("Globex", "EUR");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    await hours(p.sourceId, 6 * 3600);
    expect((await generate(p.sourceId)).json.data.amount).toBe("600.00");
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: globex.sourceId });
    await hours(p.sourceId, 6 * 3600);
    expect((await generate(p.sourceId)).json.data.amount).toBe("600.00");
    await api("PUT", `resources/projects/${p.sourceId}`, {
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    expect((await generate(p.sourceId)).json.data.amount).toBe("400.00");
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: acme.sourceId });
    expect((await generate(p.sourceId)).json.code).toBe("already_billed");
  });

  it("works it out once for a project recorded before the mark", async () => {
    const acme = await client("Acme Inc.", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    await generate(p.sourceId);
    const { billed_in_full: _gone, ...legacy } = projectRaw(p.sourceId);
    app.db
      .update(schema.projects)
      .set({ rawJson: legacy })
      .where(eq(schema.projects.sourceId, p.sourceId))
      .run();
    expect("billed_in_full" in projectRaw(p.sourceId)).toBe(false);
    recomputeProjectTotals(app.db, p.sourceId);
    expect(projectRaw(p.sourceId).billed_in_full).toMatchObject({
      currency: "USD",
      price: "1000.00",
    });
  });
});

describe("#660 third re-test: recurring expenses and mileage follow a moved project", () => {
  async function client(organization: string, currencyCode: string) {
    return api("POST", "resources/clients", { organization, currencyCode });
  }
  function template(sourceId: string, t: Record<string, unknown>) {
    const now = new Date().toISOString();
    app.db
      .insert(schema.recurringExpenses)
      .values({
        sourceId,
        status: "active",
        frequency: "m",
        nextDate: "2027-01-31",
        vendor: String(t.vendor),
        amount: String(t.amount),
        currencyCode: String(t.currencyCode),
        templateJson: t,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  const tmpl = (id: string) =>
    app.db
      .select()
      .from(schema.recurringExpenses)
      .where(eq(schema.recurringExpenses.sourceId, id))
      .get()!;

  it("a recurring expense moves with the project in the same currency; otherwise it's detached", async () => {
    const acme = await client("Acme Inc.", "USD");
    const initech = await client("Initech", "USD");
    const globex = await client("Globex", "EUR");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const base = {
      amount: "20.00",
      billable: true,
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
    };
    template("rexp-usd", { ...base, vendor: "Hosting Co", currencyCode: "USD" });
    template("rexp-eur", { ...base, vendor: "Fonts Co", currencyCode: "EUR" });

    const moved = await call("PUT", `resources/projects/${p.sourceId}`, {
      clientSourceId: initech.sourceId,
    });
    expect(moved.recurringExpensesOnMove).toEqual([
      { sourceId: "rexp-usd", vendor: "Hosting Co", action: "moved" },
      { sourceId: "rexp-eur", vendor: "Fonts Co", action: "detached" },
    ]);
    expect(tmpl("rexp-usd").templateJson).toMatchObject({
      clientSourceId: initech.sourceId,
      projectSourceId: p.sourceId,
    });
    expect(tmpl("rexp-eur").templateJson).toMatchObject({
      clientSourceId: acme.sourceId,
      projectSourceId: null,
    });

    // Both keep running.
    const deps = { db: app.db, sqlite: app.sqlite };
    for (const id of ["rexp-usd", "rexp-eur"]) {
      const runs = runRecurringExpense(deps, tmpl(id), { today: "2027-01-31" });
      expect(runs[0]?.error, id).toBeUndefined();
      expect(runs[0]?.expenseSourceId, id).toBeTruthy();
      expect(tmpl(id).status).toBe("active");
    }
    // And to Globex (EUR): the USD template, now Initech's, is detached and stays Initech's.
    const toEur = await call("PUT", `resources/projects/${p.sourceId}`, {
      clientSourceId: globex.sourceId,
    });
    expect(toEur.recurringExpensesOnMove).toEqual([
      { sourceId: "rexp-usd", vendor: "Hosting Co", action: "detached" },
    ]);
  });

  it("a mileage trip follows its expense to the new client, and can still be saved", async () => {
    const acme = await client("Acme Inc.", "USD");
    const initech = await client("Initech", "USD");
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const trip = (
      await call("POST", "expenses/mileage", {
        date: "2026-04-01",
        distance: 20,
        rateId: "US",
        clientSourceId: acme.sourceId,
        projectSourceId: p.sourceId,
        billable: true,
      })
    ).data;
    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: initech.sourceId });
    const row = app.db
      .select()
      .from(schema.mileageTrips)
      .where(eq(schema.mileageTrips.sourceId, trip.source_id))
      .get()!;
    expect(row.clientSourceId).toBe(initech.sourceId);
    const saved = await app.request("PUT", `/api/expenses/mileage/${trip.source_id}`, {
      date: "2026-04-01",
      distance: 25,
      rateId: "US",
      clientSourceId: row.clientSourceId,
      projectSourceId: p.sourceId,
      billable: true,
    });
    expect(saved.status, saved.json.error).toBe(200);
    const exp = app.db
      .select({ c: schema.expenses.clientSourceId })
      .from(schema.expenses)
      .where(eq(schema.expenses.sourceId, trip.expense_source_id))
      .get();
    expect(exp?.c).toBe(initech.sourceId);
  });
});

describe("whole yen (#660)", () => {
  it("a JPY expense's tax is whole yen, and Spending and Profit and Loss agree", async () => {
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-10",
      amount: 1000,
      currencyCode: "JPY",
      taxName1: "Consumption Tax",
      taxPercent1: "10",
      taxInclusive: true,
    });
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-11",
      amount: 500,
      currencyCode: "JPY",
    });
    const tax = app.db.select().from(schema.expenseTaxes).all();
    expect(tax.map((t) => Number(t.taxAmount))).toEqual([91]);
    const w = await api("GET", "dashboard/widgets?spendingPeriod=2026&spendingCurrency=JPY");
    expect(w.spending.total).toBe(1409);
    const summary = await api("GET", "dashboard?year=2026&currency=JPY");
    expect(summary.expenses.total).toBe(1409);
    const pnl = summary.profitAndLoss.months.reduce(
      (t: number, m: { expenses: number }) => t + m.expenses,
      0,
    );
    expect(pnl).toBe(1409);
  });

  it("a JPY tax row stored with cents (before #660) counts as whole yen", async () => {
    const e = await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-10",
      amount: 1000,
      currencyCode: "JPY",
      taxName1: "Consumption Tax",
      taxPercent1: "10",
      taxInclusive: true,
    });
    app.db
      .update(schema.expenseTaxes)
      .set({ taxAmount: "90.91" })
      .where(eq(schema.expenseTaxes.expenseSourceId, e.sourceId))
      .run();
    const w = await api("GET", "dashboard/widgets?spendingPeriod=2026&spendingCurrency=JPY");
    expect(w.spending.total).toBe(909);
  });
});
