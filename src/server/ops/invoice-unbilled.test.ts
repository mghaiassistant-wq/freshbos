// A client's unbilled billable expenses (with or without a project) and time can go on any invoice,
// as FreshBooks' "Import Unbilled Time, Expenses and Projects" on an invoice
// (https://support.freshbooks.com/hc/en-us/articles/231963968): saving bills them, removing the line
// or deleting the invoice makes them unbilled again.
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

let ipCounter = 0;
const nextIp = () => `10.91.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "CF-Connecting-IP": nextIp() },
  );
  expect(res.status).toBe(200);
  const cookie = t.getCookie();
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        Cookie: cookie,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: (await r.json()) as any };
  };

  for (const [sourceId, organization] of [
    ["c-acme", "Acme Inc."],
    ["c-globex", "Globex"],
  ])
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode: "USD", rawJson: {} })
      .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "p-web",
      title: "Website",
      clientSourceId: "c-acme",
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();
  const expense = (
    sourceId: string,
    v: Partial<typeof schema.expenses.$inferInsert> & { amount: string },
  ) =>
    t.db
      .insert(schema.expenses)
      .values({
        sourceId,
        vendor: `Vendor ${sourceId}`,
        currencyCode: "USD",
        date: "2026-12-02",
        billable: true,
        status: 1,
        visibilityState: 0,
        rawJson: {},
        ...v,
      })
      .run();
  // Client, no project, 10% markup: the case that could never be invoiced.
  expense("501", { clientSourceId: "c-acme", amount: "56.00", markupPercent: "10" });
  // Another currency: left off a USD invoice.
  expense("502", { clientSourceId: "c-acme", amount: "20.00", currencyCode: "EUR" });
  // On the client's project, without the client set on the expense.
  expense("503", { projectSourceId: "p-web", amount: "20.00" });
  // Not billable, and another client's.
  expense("504", { clientSourceId: "c-acme", amount: "9.00", billable: false, status: 0 });
  expense("505", { clientSourceId: "c-globex", amount: "9.00" });
  t.db
    .insert(schema.timeEntries)
    .values({
      sourceId: "te-1",
      projectSourceId: "p-web",
      clientSourceId: "c-acme",
      duration: 7200,
      startedAt: "2026-12-01T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
    })
    .run();
  const exp = (id: string) =>
    t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, id)).get()!;
  return { t, call, exp };
}

const manual = { name: "Consulting", qty: 1, unitCost: 100, expenseSourceId: null };

describe("unbilled expenses and time on an invoice", () => {
  it("lists the client's unbilled billable expenses, with or without a project", async () => {
    const { call } = await setup();
    const res = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenses: true,
      preview: true,
      skipUnrated: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.expensesOtherCurrency).toBe(1);
    const preview = res.json.preview;
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0]).toMatchObject({ modernTimeEntries: ["te-1"], amount: 200 });
    expect(
      preview.extraLines.map((l: any) => [l.expenseSourceId, l.unitCost, l.description]),
    ).toEqual([
      ["501", 61.6, "2026-12-02 · incl. 10% markup"],
      ["503", 20, "2026-12-02"],
    ]);

    // Time picked for one project brings only that project's expenses.
    const project = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      projectSourceId: "p-web",
      includeExpenses: true,
      preview: true,
    });
    expect(project.json.preview.extraLines.map((l: any) => l.expenseSourceId)).toEqual(["503"]);
  });

  it("bills an expense added in the editor, and unbills it when its line is removed", async () => {
    const { call, exp } = await setup();
    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [
        manual,
        { name: "Vendor 501", qty: 1, unitCost: 61.6, expenseSourceId: "501" },
        { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
      ],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.data.sourceId;
    expect(exp("501")).toMatchObject({ status: 2, invoiceSourceId: id });

    // The editor drops the 501 line and adds 503.
    const updated = await call("PUT", `/api/resources/invoices/${id}`, {
      lines: [
        manual,
        { name: "Vendor 503", qty: 1, unitCost: 20, expenseSourceId: "503" },
        { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
      ],
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);
    expect(exp("501")).toMatchObject({ status: 1, invoiceSourceId: null });
    expect(exp("503")).toMatchObject({ status: 2, invoiceSourceId: id });
    const fetched = await call("GET", `/api/resources/invoices/${id}`);
    expect(fetched.json.data.lines.map((l: any) => l.expenseSourceId)).toEqual([null, "503", null]);

    // A client that doesn't send expense links keeps them (same line, same name).
    await call("PUT", `/api/resources/invoices/${id}`, {
      lines: [
        { name: "Consulting", qty: 1, unitCost: 150 },
        { name: "Vendor 503", qty: 1, unitCost: 20 },
        { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
      ],
    });
    expect(exp("503")).toMatchObject({ status: 2, invoiceSourceId: id });

    // Deleting the invoice releases it.
    expect((await call("DELETE", `/api/resources/invoices/${id}`)).status).toBe(200);
    expect(exp("503")).toMatchObject({ status: 1, invoiceSourceId: null });
  });

  it("offers a flat-rate project with no time, and its line on a saved invoice bills it", async () => {
    const { t, call } = await setup();
    t.db
      .insert(schema.projects)
      .values({
        sourceId: "p-flat",
        title: "Acme Site",
        clientSourceId: "c-acme",
        projectType: "fixed_price",
        fixedPriceAmount: "2500",
        rawJson: {},
      })
      .run();
    const preview = async () =>
      (
        await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
          clientSourceId: "c-acme",
          currencyCode: "USD",
          includeExpenses: true,
          preview: true,
          skipUnrated: true,
        })
      ).json.preview;
    const before = await preview();
    const flat = before.lines.find((l: any) => l.projectSourceId === "p-flat");
    expect(flat).toMatchObject({ rateSource: "flat", amount: 2500, modernTimeEntries: [] });

    // The editor adds it as a line linked to the project (unbilled-lines.ts), then saves.
    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: flat.name, qty: 1, unitCost: 2500, projectSourceId: "p-flat" }],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const project = t.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, "p-flat"))
      .get()!;
    expect(project).toMatchObject({ billedStatus: "billed" });
    expect(Number(project.billedAmount)).toBe(2500);
    // It isn't offered again.
    const after = await preview();
    expect(after.lines.some((l: any) => l.projectSourceId === "p-flat")).toBe(false);
  });

  it("refuses an expense that is already on another invoice", async () => {
    const { call } = await setup();
    const first = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      lines: [{ name: "Vendor 501", qty: 1, unitCost: 61.6, expenseSourceId: "501" }],
    });
    expect(first.status).toBe(201);
    const second = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      lines: [manual],
    });
    const res = await call("PUT", `/api/resources/invoices/${second.json.data.sourceId}`, {
      lines: [manual, { name: "Vendor 501", qty: 1, unitCost: 61.6, expenseSourceId: "501" }],
    });
    expect(res.status).toBe(409);
  });

  it("Generate Invoice by client adds the client's expenses too", async () => {
    const { call, exp } = await setup();
    const res = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      includeExpenses: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ ok: true, expensesAdded: 2, expensesOtherCurrency: 1 });
    const id = res.json.invoiceSourceId;
    expect(exp("501")).toMatchObject({ status: 2, invoiceSourceId: id });
    expect(exp("503")).toMatchObject({ status: 2, invoiceSourceId: id });
    expect(exp("505").invoiceSourceId).toBeNull();
    const inv = await call("GET", `/api/resources/invoices/${id}`);
    expect(Number(inv.json.data.amount)).toBe(281.6);
  });
});
