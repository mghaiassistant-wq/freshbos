/**
 * GET /api/invoices/list: the Invoices page filtered, sorted and paged on the server, with the
 * list's own rules (src/shared/invoice-list.ts).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function books() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = async (organization: string) =>
    (await app.request("POST", "/api/resources/clients", { organization })).json.data;
  const acme = await client("Acme Inc.");
  const globex = await client("Globex");
  const invoice = async (body: Record<string, unknown>) =>
    (
      await app.request("POST", "/api/resources/invoices", {
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: 100 }],
        ...body,
      })
    ).json.data;
  const made = [];
  for (let i = 0; i < 12; i += 1)
    made.push(
      await invoice({
        clientSourceId: i % 3 ? acme.sourceId : globex.sourceId,
        createDate: `2025-0${(i % 9) + 1}-1${i % 9}`,
        dueDate: i % 2 ? "2025-12-31" : "2999-12-31",
        currencyCode: i === 5 ? "EUR" : undefined,
        lines: [{ name: i === 4 ? "Logo design" : "Work", qty: 1, unitCost: 100 + i }],
        status: i === 7 ? "draft" : "sent",
      }),
    );
  // One paid, one archived while still owed.
  await app.request("POST", "/api/resources/payments", {
    invoiceSourceId: made[2].sourceId,
    amount: 102,
    date: "2025-04-01",
    type: "Check",
  });
  await app.request("POST", `/api/resources/invoices/${made[3].sourceId}/actions/archive`, {});
  return { app, acme, globex, made };
}

const list = async (app: NonNullable<typeof t>, qs: string) =>
  (await app.request("GET", `/api/invoices/list?${qs}`)).json.data;

describe("Invoices list on the server", () => {
  it("pages, sorts, filters and totals like the page did", async () => {
    const { app, acme, made } = await books();
    const first = await list(app, "limit=5&offset=0");
    expect(first.total).toBe(11); // the archived one is in the archived view
    expect(first.rows).toHaveLength(5);
    expect(first.recent).toHaveLength(4);
    // Newest issue date first, then a second page with the rest.
    const dates = first.rows.map((r: { createDate: string }) => r.createDate);
    expect([...dates].sort((a: string, b: string) => b.localeCompare(a))).toEqual(dates);
    const second = await list(app, "limit=5&offset=5");
    expect(second.rows.map((r: { sourceId: string }) => r.sourceId)).not.toContain(
      first.rows[0].sourceId,
    );

    // Totals: what's owed (archived owed included), overdue, drafts; in the cards' currency.
    expect(first.totals.currency).toBe("USD");
    expect(first.totals.draft).toBe(107);
    expect(first.totals.outstanding).toBeGreaterThan(first.totals.overdue);
    expect(first.currencies).toEqual(["EUR", "USD"]);

    expect((await list(app, `client=${acme.sourceId}`)).total).toBe(8);
    expect((await list(app, "status=draft")).total).toBe(1);
    expect((await list(app, "status=paid")).total).toBe(1);
    expect((await list(app, "currency=EUR")).total).toBe(1);
    expect((await list(app, "from=2025-03-01&to=2025-05-31")).total).toBeGreaterThan(0);
    expect((await list(app, "q=logo")).rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([
      made[4].sourceId,
    ]);
    // The Overdue card counts the archived invoice still owed.
    const overdue = await list(app, "bucket=overdue&all=1");
    expect(overdue.rows.map((r: { sourceId: string }) => r.sourceId)).toContain(made[3].sourceId);
    expect(overdue.rows.length).toBeGreaterThan(0);

    const archived = await list(app, "view=archived");
    expect(archived.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([made[3].sourceId]);

    const byAmount = await list(app, "sort=amount&dir=asc&limit=3");
    expect(byAmount.rows.map((r: { amount: string }) => Number(r.amount))).toEqual([100, 101, 102]);

    // Select all: every match as a few fields.
    const everything = await list(app, "all=1");
    expect(everything.rows).toHaveLength(11);
    expect(everything.rows[0]).toMatchObject({
      sourceId: expect.any(String),
      clientName: expect.any(String),
    });
  });

  it("sorts by client without regard to case, and names an invoice by its saved organization when its client is gone", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const invoiceFor = async (organization: string) => {
      const client = (await app.request("POST", "/api/resources/clients", { organization })).json
        .data;
      return (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          lines: [{ name: "Work", qty: 1, unitCost: 100 }],
        })
      ).json.data;
    };
    await invoiceFor("Umbrella Labs");
    await invoiceFor("acme lowercase co");
    await invoiceFor("Globex");
    const orphan = await invoiceFor("Initech");
    // The client row is gone; the invoice still carries the organization it was made for.
    t.sqlite.prepare("delete from clients where source_id = ?").run(orphan.clientSourceId);

    const byClient = await list(app, "sort=client&dir=asc&all=1");
    expect(byClient.rows.map((r: { clientName: string }) => r.clientName)).toEqual([
      "acme lowercase co",
      "Globex",
      "Initech",
      "Umbrella Labs",
    ]);
  });
});
