// Time Tracking → Generate Invoice as FreshBooks has it
// (https://support.freshbooks.com/hc/en-us/articles/227602308): the client step shows each client's
// unbilled time and expenses (unbilled_summary), and the review step narrows the invoice by date
// range and projects and picks which expenses to bill (generate_invoice).
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

let ipCounter = 0;
const nextIp = () => `10.92.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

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
  const call = async (path: string, body: unknown) => {
    const r = await t.app.request(`https://books.example.com${path}`, {
      method: "POST",
      headers: {
        "CF-Connecting-IP": nextIp(),
        "Content-Type": "application/json",
        Cookie: cookie,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as any };
  };
  const summary = () => call("/api/resources/timeEntries/all/actions/unbilled_summary", {});
  const generate = (body: Record<string, unknown>) =>
    call("/api/resources/timeEntries/all/actions/generate_invoice", body);

  const member = createTeamMemberRecord(
    t.db,
    { email: "sam@example.com", firstName: "Sam", billableRate: 90 },
    { status: "Active" },
  );
  for (const [sourceId, organization, currencyCode] of [
    ["c-acme", "Acme Inc.", "USD"],
    ["c-globex", "Globex", "CAD"],
    ["c-idle", "Idle Co.", "USD"],
  ])
    t.db.insert(schema.clients).values({ sourceId, organization, currencyCode, rawJson: {} }).run();
  const project = (sourceId: string, title: string, v: Record<string, unknown>) =>
    t.db
      .insert(schema.projects)
      .values({ sourceId, title, projectType: "hourly_rate", rawJson: {}, ...v })
      .run();
  project("p-web", "Website", {
    clientSourceId: "c-acme",
    billingMethod: "project_rate",
    rateAmount: "100",
  });
  project("p-support", "Support", {
    clientSourceId: "c-acme",
    billingMethod: "team_member_rate",
    rateAmount: "10",
  });
  project("p-ca", "Store", {
    clientSourceId: "c-globex",
    billingMethod: "project_rate",
    rateAmount: "80",
  });
  const time = (sourceId: string, v: Partial<typeof schema.timeEntries.$inferInsert>) =>
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId,
        duration: 3600,
        startedAt: "2026-12-01T10:00:00",
        localStartedAt: "2026-12-01T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
        ...v,
      })
      .run();
  // Acme: 2 h on Website at the project rate (200.00), in December.
  time("te-web-dec", { projectSourceId: "p-web", duration: 7200 });
  // 1 h on Website in November (100.00).
  time("te-web-nov", {
    projectSourceId: "p-web",
    startedAt: "2026-11-15T10:00:00",
    localStartedAt: "2026-11-15T10:00:00",
  });
  // 1.5 h on Support at Sam's team-member rate, 90 (135.00), not the project's 10.
  time("te-support", {
    projectSourceId: "p-support",
    duration: 5400,
    identitySourceId: member.userSourceId,
  });
  // Already billed, and not billable: never counted.
  time("te-billed", { projectSourceId: "p-web", billed: true });
  time("te-nonbillable", { projectSourceId: "p-web", billable: false });
  // Globex: 1 h at 80 CAD.
  time("te-ca", { projectSourceId: "p-ca" });

  const expense = (sourceId: string, v: Partial<typeof schema.expenses.$inferInsert>) =>
    t.db
      .insert(schema.expenses)
      .values({
        sourceId,
        vendor: `Vendor ${sourceId}`,
        currencyCode: "USD",
        date: "2026-10-02",
        amount: "10.00",
        billable: true,
        status: 1,
        visibilityState: 0,
        rawJson: {},
        ...v,
      })
      .run();
  // Acme, no project, 10% markup: 61.60.
  expense("701", { clientSourceId: "c-acme", amount: "56.00", markupPercent: "10" });
  // On Website (the client comes from the project): 20.00.
  expense("702", { projectSourceId: "p-web", amount: "20.00" });
  // In EUR: can't go on a USD invoice.
  expense("703", { clientSourceId: "c-acme", currencyCode: "EUR" });
  // Not billable, deleted, already billed: never counted.
  expense("704", { clientSourceId: "c-acme", billable: false, status: 0 });
  expense("705", { clientSourceId: "c-acme", visibilityState: 1 });
  expense("706", { clientSourceId: "c-acme", status: 2, invoiceSourceId: "inv-x" });
  // Globex, in its currency (CAD): 9.00.
  expense("707", { clientSourceId: "c-globex", currencyCode: "CAD", amount: "9.00" });
  return { t, summary, generate, project, time };
}

const timeRow = (t: ReturnType<typeof createTestApp>, id: string) =>
  t.db
    .select()
    .from(schema.timeEntries)
    .all()
    .find((r) => r.sourceId === id);
const invoiceRow = (t: ReturnType<typeof createTestApp>, id: string) =>
  t.db
    .select()
    .from(schema.invoices)
    .all()
    .find((r) => r.sourceId === id);

describe("Generate Invoice: the client step", () => {
  it("lists each client's unbilled time and expenses, valued as the invoice bills them", async () => {
    const { summary } = await setup();
    const res = await summary();
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const byId = new Map(res.json.clients.map((c: any) => [c.clientSourceId, c]));
    // A client with nothing to bill isn't listed.
    expect([...byId.keys()].sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "c-acme",
      "c-globex",
    ]);

    const acme = byId.get("c-acme") as any;
    expect(acme).toMatchObject({
      currencyCode: "USD",
      seconds: 7200 + 3600 + 5400,
      entries: 3,
      amount: 435, // 200 + 100 + 135 (Sam's 90/h)
      unratedSeconds: 0,
      expenseCount: 2,
      expenseAmount: 81.6, // 61.60 (with markup) + 20.00
      expensesOtherCurrency: 1,
    });
    expect(
      acme.projects.map((p: any) => [p.projectSourceId, p.title, p.amount, p.expenseAmount]),
    ).toEqual([
      ["p-support", "Support", 135, 0],
      ["p-web", "Website", 300, 20],
      [null, "", 0, 61.6],
    ]);

    expect(byId.get("c-globex")).toMatchObject({
      currencyCode: "CAD",
      amount: 80,
      expenseCount: 1,
      expenseAmount: 9,
      expensesOtherCurrency: 0,
    });
  });

  it("narrows the figures to a date range (#242)", async () => {
    const { summary, t } = await setup();
    const call = (body: Record<string, unknown>) =>
      t.app.request(
        "https://books.example.com/api/resources/timeEntries/all/actions/unbilled_summary",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: t.getCookie() },
          body: JSON.stringify(body),
        },
      );
    const res = await call({ dateFrom: "2026-12-01", dateTo: "2026-12-31" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    const acme = json.clients.find((c: any) => c.clientSourceId === "c-acme");
    // December only: Website's 2 h (not November's hour) and Support; the expenses are October's.
    expect(acme).toMatchObject({ seconds: 7200 + 5400, amount: 335, expenseCount: 0 });
    expect(acme.projects.find((p: any) => p.projectSourceId === "p-web")).toMatchObject({
      seconds: 7200,
      amount: 200,
    });
    const bad = await call({ dateFrom: "2026-12-31", dateTo: "2026-12-01" });
    expect(bad.status).toBe(400);
    // All time is unchanged.
    expect(
      (await summary()).json.clients.find((c: any) => c.clientSourceId === "c-acme").amount,
    ).toBe(435);
  });

  it("rounds as the chosen format does: per entry, or per line when grouped (#242)", async () => {
    const { t, generate, project, time } = await setup();
    t.db
      .insert(schema.clients)
      .values({ sourceId: "c-round", organization: "Round Co.", currencyCode: "USD", rawJson: {} })
      .run();
    project("p-round", "Audit", {
      clientSourceId: "c-round",
      billingMethod: "project_rate",
      rateAmount: "133.33",
    });
    for (let i = 0; i < 7; i++)
      time(`te-round-${i}`, { projectSourceId: "p-round", duration: 720 });
    const figures = async (format: string) => {
      const r = await t.app.request(
        "https://books.example.com/api/resources/timeEntries/all/actions/unbilled_summary",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: t.getCookie() },
          body: JSON.stringify({ format }),
        },
      );
      return ((await r.json()) as any).clients.find((c: any) => c.clientSourceId === "c-round")
        .amount;
    };
    const invoiceTotal = async (format: string) =>
      (await generate({ clientSourceId: "c-round", format, preview: true })).json.preview.total;
    expect(await figures("detailed")).toBe(186.69); // 7 × 26.67
    expect(await invoiceTotal("detailed")).toBe(186.69);
    expect(await figures("grouped")).toBe(186.66); // 1.4 h × 133.33, rounded once
    expect(await invoiceTotal("grouped")).toBe(186.66);
    expect(await figures("simple")).toBe(186.66);
  });

  it("lists archived clients with unbilled time, with their name (#242)", async () => {
    const { t, summary } = await setup();
    t.db
      .update(schema.clients)
      .set({ visibilityState: 2 })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    const globex = (await summary()).json.clients.find((c: any) => c.clientSourceId === "c-globex");
    expect(globex).toMatchObject({ clientName: "Globex", archived: true, amount: 80 });
  });

  it("drops time once it is invoiced", async () => {
    const { summary, generate } = await setup();
    const created = await generate({ clientSourceId: "c-globex", includeExpenses: "all" });
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const res = await summary();
    expect(res.json.clients.map((c: any) => c.clientSourceId)).toEqual(["c-acme"]);
  });
});

describe("Generate Invoice: the review step", () => {
  const ids = (preview: any) => preview.lines.flatMap((l: any) => l.modernTimeEntries).sort();
  const expenseIds = (preview: any) =>
    (preview.extraLines ?? []).map((l: any) => l.expenseSourceId).sort();

  it("bills only the time in the date range", async () => {
    const { generate } = await setup();
    const december = await generate({
      clientSourceId: "c-acme",
      dateFrom: "2026-12-01",
      dateTo: "2026-12-31",
      preview: true,
    });
    expect(december.status, JSON.stringify(december.json)).toBe(200);
    expect(ids(december.json.preview)).toEqual(["te-support", "te-web-dec"]);
    expect(december.json.preview.total).toBe(335);

    const november = await generate({
      clientSourceId: "c-acme",
      dateTo: "2026-11-30",
      preview: true,
    });
    expect(ids(november.json.preview)).toEqual(["te-web-nov"]);

    const bad = await generate({ clientSourceId: "c-acme", dateFrom: "12/01/2026", preview: true });
    expect(bad.status).toBe(400);
    const backwards = await generate({
      clientSourceId: "c-acme",
      dateFrom: "2026-12-31",
      dateTo: "2026-12-01",
      preview: true,
    });
    expect(backwards.status).toBe(400);
  });

  it("bills only the picked projects, and the expenses chosen", async () => {
    const { generate } = await setup();
    const support = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: ["p-support"],
      includeExpenses: "projects",
      preview: true,
    });
    expect(ids(support.json.preview)).toEqual(["te-support"]);
    // No expense is assigned to Support.
    expect(expenseIds(support.json.preview)).toEqual([]);

    const web = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: ["p-web"],
      includeExpenses: "projects",
      preview: true,
    });
    expect(ids(web.json.preview)).toEqual(["te-web-dec", "te-web-nov"]);
    expect(expenseIds(web.json.preview)).toEqual(["702"]);

    // All the client's unbilled expenses, whatever projects are picked (EUR left off).
    const all = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: ["p-support"],
      includeExpenses: "all",
      preview: true,
    });
    expect(expenseIds(all.json.preview)).toEqual(["701", "702"]);
    expect(all.json.expensesOtherCurrency).toBe(1);

    // Every project picked (none named): expenses on any project, not the client-only one.
    const everyProject = await generate({
      clientSourceId: "c-acme",
      includeExpenses: "projects",
      preview: true,
    });
    expect(ids(everyProject.json.preview)).toEqual(["te-support", "te-web-dec", "te-web-nov"]);
    expect(expenseIds(everyProject.json.preview)).toEqual(["702"]);

    const none = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: ["p-web"],
      includeExpenses: "none",
      preview: true,
    });
    expect(expenseIds(none.json.preview)).toEqual([]);

    // "" picks the client's time with no project (none here): nothing to bill.
    const noProject = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: [""],
      includeExpenses: "none",
      preview: true,
    });
    expect(noProject.status).toBe(400);
  });

  it("creates the invoice with the range, projects and expenses picked", async () => {
    const { t, generate } = await setup();
    const res = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: ["p-web"],
      dateFrom: "2026-12-01",
      dateTo: "2026-12-31",
      includeExpenses: "projects",
      format: "simple",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // The Website expense is dated October: outside the range, so it stays unbilled (#242).
    expect(res.json.expensesAdded ?? 0).toBe(0);
    const billed = (id: string) =>
      t.db
        .select()
        .from(schema.timeEntries)
        .all()
        .find((r) => r.sourceId === id)?.billed;
    expect(billed("te-web-dec")).toBe(true);
    expect(billed("te-web-nov")).toBeFalsy();
    expect(billed("te-support")).toBeFalsy();
    const inv = t.db
      .select()
      .from(schema.invoices)
      .all()
      .find((i) => i.sourceId === res.json.invoiceSourceId);
    expect(Number(inv?.amount)).toBe(200); // 2 h × 100
  });

  it("picks the expenses dated in the range too (#242)", async () => {
    const { generate } = await setup();
    const october = await generate({
      clientSourceId: "c-acme",
      dateFrom: "2026-10-01",
      dateTo: "2026-10-31",
      includeExpenses: "all",
      preview: true,
    });
    // No time in October, but both of Acme's USD expenses are dated then.
    expect(expenseIds(october.json.preview)).toEqual(["701", "702"]);
    const december = await generate({
      clientSourceId: "c-acme",
      dateFrom: "2026-12-01",
      includeExpenses: "all",
      preview: true,
    });
    expect(expenseIds(december.json.preview)).toEqual([]);
  });

  it("refuses Create when the time or expenses changed since the preview (#242)", async () => {
    const { t, generate, time } = await setup();
    const body = { clientSourceId: "c-globex", includeExpenses: "all" };
    const preview = (await generate({ ...body, preview: true })).json.preview;
    const expect_ = {
      expectTimeEntryIds: ids(preview),
      expectExpenseIds: expenseIds(preview),
    };
    // More time logged since the preview: it would go on the invoice unreviewed.
    time("te-ca-new", { projectSourceId: "p-ca" });
    const changed = await generate({ ...body, ...expect_ });
    expect(changed.status).toBe(409);
    expect(JSON.stringify(changed.json)).toMatch(/changed since the preview/);
    expect(timeRow(t, "te-ca")?.billed).toBeFalsy();

    // With the ids the new preview shows, it goes through.
    const again = (await generate({ ...body, preview: true })).json.preview;
    const ok = await generate({
      ...body,
      expectTimeEntryIds: ids(again),
      expectExpenseIds: expenseIds(again),
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(timeRow(t, "te-ca-new")?.billed).toBe(true);
  });
});

describe("Generate Invoice: flat-rate projects (#242)", () => {
  it("bills a flat-rate project with no time from the review, and lists it on the client step", async () => {
    const { t, summary, generate, project } = await setup();
    project("p-flat", "Logo", {
      clientSourceId: "c-acme",
      projectType: "fixed_price",
      fixedPriceAmount: "500",
    });
    const before = await summary();
    const acme = before.json.clients.find((c: any) => c.clientSourceId === "c-acme");
    expect(acme.amount).toBe(935); // 435 of time + the 500 flat rate
    expect(acme.projects.find((p: any) => p.projectSourceId === "p-flat")).toMatchObject({
      title: "Logo",
      amount: 500,
      entries: 0,
    });

    // The project page opens the review with only this project picked.
    const body = {
      clientSourceId: "c-acme",
      projectSourceIds: ["p-flat"],
      includeExpenses: "projects",
    };
    const preview = await generate({ ...body, preview: true });
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    expect(preview.json.preview.total).toBe(500);
    const created = await generate(body);
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    expect(Number(invoiceRow(t, created.json.invoiceSourceId)?.amount)).toBe(500);

    // Billed: it isn't offered again.
    const after = await summary();
    const acmeAfter = after.json.clients.find((c: any) => c.clientSourceId === "c-acme");
    expect(acmeAfter.amount).toBe(435);
    expect(acmeAfter.projects.some((p: any) => p.projectSourceId === "p-flat")).toBe(false);
  });

  it("bills a client's flat-rate project with no time when every project is picked", async () => {
    const { generate, project } = await setup();
    project("p-flat", "Logo", {
      clientSourceId: "c-globex",
      projectType: "fixed_price",
      fixedPriceAmount: "500",
    });
    const res = await generate({
      clientSourceId: "c-globex",
      includeExpenses: "none",
      preview: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.preview.total).toBe(580); // 1 h at 80 + the 500 flat rate
  });

  it("links all of a flat-rate project's unbilled time to its line, whatever the date range", async () => {
    const { t, summary, generate, project, time } = await setup();
    project("p-fixed", "Rebrand", {
      clientSourceId: "c-acme",
      projectType: "fixed_price",
      fixedPriceAmount: "500",
    });
    time("te-fixed-dec", { projectSourceId: "p-fixed" });
    time("te-fixed-nov", {
      projectSourceId: "p-fixed",
      startedAt: "2026-11-10T10:00:00",
      localStartedAt: "2026-11-10T10:00:00",
    });
    const res = await generate({
      clientSourceId: "c-acme",
      projectSourceIds: ["p-fixed"],
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      includeExpenses: "none",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(Number(invoiceRow(t, res.json.invoiceSourceId)?.amount)).toBe(500);
    expect(timeRow(t, "te-fixed-nov")?.billed).toBe(true);
    expect(timeRow(t, "te-fixed-dec")?.billed).toBe(true);
    // Nothing left on the project to bill (no "1h 00m · $0.00" row).
    const acme = (await summary()).json.clients.find((c: any) => c.clientSourceId === "c-acme");
    expect(acme.projects.some((p: any) => p.projectSourceId === "p-fixed")).toBe(false);
  });
});

describe("Restoring a deleted time invoice (#242)", () => {
  async function invoiceGlobex(generate: (b: Record<string, unknown>) => Promise<any>) {
    const res = await generate({ clientSourceId: "c-globex", includeExpenses: "all" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.invoiceSourceId as string;
  }

  it("bills its time and expenses again", async () => {
    const { t, generate } = await setup();
    const first = await invoiceGlobex(generate);
    expect((await t.request("DELETE", `/api/resources/invoices/${first}`)).status).toBe(200);
    expect(timeRow(t, "te-ca")?.billed).toBeFalsy();

    const restored = await t.request(
      "POST",
      `/api/resources/invoices/${first}/actions/restore`,
      {},
    );
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(timeRow(t, "te-ca")).toMatchObject({ billed: true, invoiceSourceId: first });
    const expense = t.db
      .select()
      .from(schema.expenses)
      .all()
      .find((e) => e.sourceId === "707");
    expect(expense).toMatchObject({ status: 2, invoiceSourceId: first });
  });

  it("is refused while its time is billed on another invoice", async () => {
    const { t, generate } = await setup();
    const first = await invoiceGlobex(generate);
    expect((await t.request("DELETE", `/api/resources/invoices/${first}`)).status).toBe(200);
    const second = await invoiceGlobex(generate);

    const refused = await t.request("POST", `/api/resources/invoices/${first}/actions/restore`, {});
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.json)).toMatch(/can't be restored.*billed on invoice/);
    // Restoring by un-deleting it is refused the same way.
    const put = await t.request("PUT", `/api/resources/invoices/${first}`, { visibilityState: 0 });
    expect(put.status).toBe(409);
    expect(invoiceRow(t, first)?.visibilityState).toBe(1);
    expect(timeRow(t, "te-ca")?.invoiceSourceId).toBe(second);

    // Once the other invoice is deleted, it can be restored.
    expect((await t.request("DELETE", `/api/resources/invoices/${second}`)).status).toBe(200);
    const ok = await t.request("POST", `/api/resources/invoices/${first}/actions/restore`, {});
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(timeRow(t, "te-ca")?.invoiceSourceId).toBe(first);
  });

  it("is refused when a flat-rate project it bills was billed again since", async () => {
    const { t, generate, project } = await setup();
    project("p-flat", "Logo", {
      clientSourceId: "c-globex",
      projectType: "fixed_price",
      fixedPriceAmount: "500",
    });
    const body = {
      clientSourceId: "c-globex",
      projectSourceIds: ["p-flat"],
      includeExpenses: "none",
    };
    const first = (await generate(body)).json.invoiceSourceId as string;
    expect((await t.request("DELETE", `/api/resources/invoices/${first}`)).status).toBe(200);
    expect((await generate(body)).status).toBe(200);
    const refused = await t.request("POST", `/api/resources/invoices/${first}/actions/restore`, {});
    expect(refused.status).toBe(409);
  });
});
