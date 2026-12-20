/**
 * Large books (#492): the pickers and the smaller screens read a page, or one record's rows, from
 * the server instead of whole tables. Client pickers (GET /api/clients/pick), the Credit Notes and
 * Other Income tabs, the Vendors page, Banking, the project totals, and the client and project
 * pages' own records.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const add = async (resource: string, body: Record<string, unknown>) => {
    const r = await app.request("POST", `/api/resources/${resource}`, body);
    if (r.status >= 300) throw new Error(`${resource} ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.data as { sourceId: string } & Record<string, unknown>;
  };
  const get = async (path: string) => {
    const r = await app.request("GET", path);
    if (r.status >= 300) throw new Error(`${path} ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.data;
  };
  return { app, add, get };
}

const ids = (rows: Array<{ sourceId: string }>) => rows.map((r) => r.sourceId);

describe("client pickers", () => {
  it("search clients by name or email, a page at a time, and read chosen ones by id", async () => {
    const { add, get } = await setup();
    const acme = await add("clients", { organization: "Acme Inc.", email: "jane@example.com" });
    const fiber = await add("clients", { organization: "Example Fiber" });
    const person = await add("clients", { firstName: "John", lastName: "Smith" });
    for (let i = 0; i < 5; i += 1) await add("clients", { organization: `Zeta Co ${i}` });

    const page = await get("/api/clients/pick?limit=3");
    expect(page).toHaveLength(3);
    // By name: Acme Inc., Example Fiber, John Smith.
    expect(page.map((c: { name: string }) => c.name)).toEqual([
      "Acme Inc.",
      "Example Fiber",
      "John Smith",
    ]);
    expect(ids(await get("/api/clients/pick?q=EXAMPLE.COM"))).toEqual([acme.sourceId]);
    expect(ids(await get("/api/clients/pick?q=smith"))).toEqual([person.sourceId]);
    // LIKE wildcards are literal.
    expect(await get("/api/clients/pick?q=%25")).toEqual([]);
    expect(
      ids(await get(`/api/clients/pick?ids=${fiber.sourceId},${acme.sourceId}`)).sort(),
    ).toEqual([acme.sourceId, fiber.sourceId].sort());
    const named = await get(
      `/api/clients/pick?names=${encodeURIComponent(JSON.stringify(["acme inc.", "John Smith", "nobody"]))}`,
    );
    expect(ids(named).sort()).toEqual([acme.sourceId, person.sourceId].sort());
  });

  it("leave archived clients out unless asked", async () => {
    const { app, add, get } = await setup();
    const old = await add("clients", { organization: "Archived Ltd." });
    await app.request("PUT", `/api/resources/clients/${old.sourceId}`, { visibilityState: 2 });
    expect(await get("/api/clients/pick?q=archived")).toEqual([]);
    expect(ids(await get("/api/clients/pick?q=archived&includeArchived=1"))).toEqual([
      old.sourceId,
    ]);
  });
});

describe("Payments page tabs on the server", () => {
  it("page, search and sort credit notes, and read a payment's credit by id", async () => {
    const { add, get } = await setup();
    const client = await add("clients", { organization: "Acme Inc." });
    const made = [];
    for (let i = 0; i < 4; i += 1)
      made.push(
        await add("creditNotes", {
          clientSourceId: client.sourceId,
          date: `2026-01-0${i + 1}`,
          currencyCode: "USD",
          description: i === 2 ? "Damaged goods" : "Credit",
          lines: [{ name: "Return", qty: 1, unitCost: 10 * (i + 1) }],
        }),
      );
    const page = await get("/api/credit-notes/list?limit=2&sort=date_type&dir=desc");
    expect(page.total).toBe(4);
    expect(page.activeCount).toBe(4);
    expect(ids(page.rows)).toEqual([made[3].sourceId, made[2].sourceId]);
    expect(page.rows[0].clientName).toBe("Acme Inc.");
    expect(page.rows[0].lines.length).toBeGreaterThan(0);
    const found = await get("/api/credit-notes/list?q=damaged");
    expect(ids(found.rows)).toEqual([made[2].sourceId]);
    const byAmount = await get("/api/credit-notes/list?sort=amount&dir=asc&limit=1");
    expect(ids(byAmount.rows)).toEqual([made[0].sourceId]);
    expect(ids((await get(`/api/credit-notes/list?ids=${made[1].sourceId}`)).rows)).toEqual([
      made[1].sourceId,
    ]);
    expect((await get("/api/credit-notes/list?all=1")).rows).toHaveLength(4);
  });

  it("page, search and split other income by view, with past sources", async () => {
    const { app, add, get } = await setup();
    const base = { paymentType: "Bank Transfer", currencyCode: "USD", categoryName: "Royalties" };
    const a = await add("otherIncomes", {
      ...base,
      sourceName: "Example Shop",
      amount: "100.00",
      date: "2026-03-15",
    });
    const b = await add("otherIncomes", {
      ...base,
      sourceName: "Acme Inc.",
      categoryName: "Interest",
      amount: "5.00",
      date: "2026-04-01",
    });
    await app.request("PUT", `/api/resources/otherIncomes/${a.sourceId}`, { visibilityState: 2 });
    const active = await get("/api/other-income/list?limit=10");
    expect(ids(active.rows)).toEqual([b.sourceId]);
    expect(active.total).toBe(1);
    expect(ids((await get("/api/other-income/list?view=archived")).rows)).toEqual([a.sourceId]);
    expect(active.past.map((p: { sourceName: string }) => p.sourceName).sort()).toEqual([
      "Acme Inc.",
      "Example Shop",
    ]);
    expect(active.categories).toEqual(["Interest", "Royalties"]);
    expect((await get("/api/other-income/list?q=nothing")).total).toBe(0);
  });
});

describe("Vendors page and bill payment from expenses", () => {
  it("total open bills per vendor, list one vendor's bills, and its open bills by name", async () => {
    const { add, get } = await setup();
    const paper = await add("billVendors", { name: "Paper & Co." });
    const fiber = await add("billVendors", { name: "Example Fiber" });
    const bill = (vendor: string, amount: number, due: string) =>
      add("bills", {
        vendorSourceId: vendor,
        issueDate: "2026-01-01",
        dueDate: due,
        currencyCode: "USD",
        lines: [{ description: "Supplies", amount }],
      });
    const p1 = await bill(paper.sourceId, 100, "2026-01-02");
    const p2 = await bill(paper.sourceId, 50, "2999-01-01");
    await bill(fiber.sourceId, 20, "2999-01-01");

    const summary = await get("/api/bills/vendors");
    expect(summary.totals.outstanding.USD).toBe(170000);
    expect(summary.totals.overdue.USD).toBe(100000);
    expect(summary.byVendor[paper.sourceId].USD).toBe(150000);
    expect(summary.byVendor[fiber.sourceId].USD).toBe(20000);

    const one = await get(`/api/bills/vendors?vendor=${paper.sourceId}`);
    expect(ids(one.rows).sort()).toEqual([p1.sourceId, p2.sourceId].sort());
    const open = await get(
      `/api/bills/vendors?vendorName=${encodeURIComponent("paper & co.")}&currency=USD`,
    );
    expect(ids(open.rows).sort()).toEqual([p1.sourceId, p2.sourceId].sort());
    expect(
      (await get("/api/bills/vendors?vendorName=Paper%20%26%20Co.&currency=EUR")).rows,
    ).toEqual([]);
    // Document inbox → Bill payment: every vendor's open bills in the currency, never paid ones.
    const f1 = await bill(fiber.sourceId, 20, "2999-01-01");
    await add("billPayments", {
      billSourceId: f1.sourceId,
      amount: "20.00",
      currencyCode: "USD",
      date: "2026-01-03",
      type: "Cash",
    });
    const every = await get("/api/bills/vendors?open=1&currency=USD");
    expect(ids(every.rows)).toHaveLength(3);
    expect(ids(every.rows)).not.toContain(f1.sourceId);
    expect((await get("/api/bills/vendors?open=1&currency=EUR")).rows).toEqual([]);
  });
});

describe("Banking", () => {
  it("counts each account's transactions and pages one account's", async () => {
    const { app, get } = await setup();
    const insert = app.sqlite.prepare(
      `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, description, merchant, amount, currency_code, status, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, 'USD', 'unmatched', '{}')`,
    );
    for (let i = 1; i <= 30; i += 1)
      insert.run(
        `tx-a-${i}`,
        "conn-a",
        `2026-01-${String(i).padStart(2, "0")}`,
        "Card",
        i === 7 ? "Example Coffee" : "Shop",
        String(i),
      );
    insert.run("tx-b-1", "conn-b", "2026-02-01", "Card", "Shop", "5");

    const counts = (await get("/api/banking/transactions/list")).counts;
    expect(counts).toMatchObject({ "conn-a": 30, "conn-b": 1 });
    const page = await get("/api/banking/transactions/list?connection=conn-a&limit=25");
    expect(page.total).toBe(30);
    expect(page.rows).toHaveLength(25);
    expect(page.rows[0].sourceId).toBe("tx-a-30");
    const second = await get("/api/banking/transactions/list?connection=conn-a&limit=25&offset=25");
    expect(ids(second.rows)).toEqual(["tx-a-5", "tx-a-4", "tx-a-3", "tx-a-2", "tx-a-1"]);
    const found = await get("/api/banking/transactions/list?connection=conn-a&q=coffee");
    expect(ids(found.rows)).toEqual(["tx-a-7"]);
  });
});

describe("project and client pages", () => {
  it("send each project's time totals and read only a project's or client's records", async () => {
    const { app, add, get } = await setup();
    const client = await add("clients", { organization: "Acme Inc." });
    const other = await add("clients", { organization: "Example Fiber" });
    const project = await add("projects", { title: "Website", clientSourceId: client.sourceId });
    const insert = app.sqlite.prepare(
      `INSERT INTO time_entries (source_id, client_source_id, project_source_id, invoice_source_id, started_at, duration, billable, billed, is_logged, raw_json)
       VALUES (?, ?, ?, ?, '2026-01-02T10:00:00Z', ?, ?, ?, 1, '{}')`,
    );
    const invoice = await add("invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      lines: [{ name: "Design", qty: 1, unitCost: 100 }],
    });
    await add("invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      lines: [{ name: "Other work", qty: 1, unitCost: 50 }],
    });
    insert.run("te-1", client.sourceId, project.sourceId, invoice.sourceId, 3600, 1, 1);
    insert.run("te-2", client.sourceId, project.sourceId, null, 1800, 1, 0);
    insert.run("te-3", client.sourceId, project.sourceId, null, 900, 0, 0);
    insert.run("te-4", other.sourceId, null, null, 600, 1, 0);

    const listed = (await get("/api/resources/projects")).find(
      (p: { sourceId: string }) => p.sourceId === project.sourceId,
    );
    expect(listed).toMatchObject({
      loggedSeconds: 6300,
      billedSeconds: 3600,
      unbilledLoggedSeconds: 1800,
      entryCount: 3,
    });
    expect(await get(`/api/resources/projects/${project.sourceId}`)).toMatchObject({
      loggedSeconds: 6300,
      entryCount: 3,
    });

    // The project page: its time, and the invoices billed from it.
    expect(
      ids(await get(`/api/resources/timeEntries?projectSourceId=${project.sourceId}`)).sort(),
    ).toEqual(["te-1", "te-2", "te-3"]);
    expect(ids(await get(`/api/resources/invoices?projectSourceId=${project.sourceId}`))).toEqual([
      invoice.sourceId,
    ]);

    // The client page: its projects, contacts and expenses only.
    expect(ids(await get(`/api/resources/projects?clientSourceId=${other.sourceId}`))).toEqual([]);
    expect(ids(await get(`/api/resources/projects?clientSourceId=${client.sourceId}`))).toEqual([
      project.sourceId,
    ]);
    const exp = await app.request("POST", "/api/expenses", {
      vendor: "Example Shop",
      amount: "12.00",
      date: "2026-01-03",
      currencyCode: "USD",
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
    });
    expect(exp.status).toBeLessThan(300);
    await app.request("POST", "/api/expenses", {
      vendor: "Example Shop",
      amount: "8.00",
      date: "2026-01-04",
      currencyCode: "USD",
    });
    const forClient = (await app.request("GET", `/api/expenses?clientSourceId=${client.sourceId}`))
      .json.data;
    expect(forClient).toHaveLength(1);
    const forProject = (
      await app.request("GET", `/api/expenses?projectSourceId=${project.sourceId}`)
    ).json.data;
    expect(forProject).toHaveLength(1);
    expect(
      (await app.request("GET", `/api/expenses?clientSourceId=${other.sourceId}`)).json.data,
    ).toHaveLength(0);
  });
});
