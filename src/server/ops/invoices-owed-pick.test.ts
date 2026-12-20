/**
 * #505: the owed-invoice picker searches in SQL (GET /api/invoices/list?owed=1&q=), and a payments
 * CSV import looks up only the invoice numbers in its file (?numbers=[...]).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Row = { sourceId: string; invoiceNumber: string; clientName: string };

async function books() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = async (organization: string) =>
    (await app.request("POST", "/api/resources/clients", { organization })).json.data;
  const acme = await client("Acme Inc.");
  const globex = await client("Globex 50%_Off");
  const invoice = async (body: Record<string, unknown>) =>
    (
      await app.request("POST", "/api/resources/invoices", {
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: 100 }],
        ...body,
      })
    ).json.data;
  const sent = await invoice({ clientSourceId: acme.sourceId, createDate: "2025-01-10" });
  const eur = await invoice({
    clientSourceId: globex.sourceId,
    createDate: "2025-03-10",
    currencyCode: "EUR",
  });
  const newest = await invoice({ clientSourceId: globex.sourceId, createDate: "2025-05-10" });
  const draft = await invoice({
    clientSourceId: acme.sourceId,
    createDate: "2025-06-10",
    status: "draft",
  });
  const paid = await invoice({ clientSourceId: acme.sourceId, createDate: "2025-02-10" });
  await app.request("POST", "/api/resources/payments", {
    invoiceSourceId: paid.sourceId,
    amount: 100,
    date: "2025-02-11",
    type: "Check",
  });
  const partly = await invoice({ clientSourceId: acme.sourceId, createDate: "2025-04-10" });
  await app.request("POST", "/api/resources/payments", {
    invoiceSourceId: partly.sourceId,
    amount: 40,
    date: "2025-04-11",
    type: "Check",
  });
  const archived = await invoice({ clientSourceId: acme.sourceId, createDate: "2025-07-10" });
  await app.request("POST", `/api/resources/invoices/${archived.sourceId}/actions/archive`, {});
  return { app, acme, globex, sent, eur, newest, draft, paid, partly, archived };
}

const list = async (app: NonNullable<typeof t>, qs: string) =>
  (await app.request("GET", `/api/invoices/list?${qs}`)).json.data as {
    rows: Row[];
    total: number;
  };
const ids = (rows: Row[]) => rows.map((r) => r.sourceId);

describe("Owed-invoice picker search (#505)", () => {
  it("lists active invoices still owed on, newest first, with their client's name", async () => {
    const b = await books();
    const res = await list(b.app, "owed=1&limit=20");
    // Not the draft, the paid one or the archived one; the part-paid one is still owed.
    expect(ids(res.rows)).toEqual([
      b.newest.sourceId,
      b.partly.sourceId,
      b.eur.sourceId,
      b.sent.sourceId,
    ]);
    expect(res.rows[0].clientName).toBe("Globex 50%_Off");
    expect(Number((res.rows[1] as unknown as { outstanding: string }).outstanding)).toBe(60);
    // Pages with limit and offset.
    expect(ids((await list(b.app, "owed=1&limit=2&offset=2")).rows)).toEqual([
      b.eur.sourceId,
      b.sent.sourceId,
    ]);
  });

  it("searches the number and the client's name, with % and _ matched literally", async () => {
    const b = await books();
    expect(ids((await list(b.app, "owed=1&q=acme")).rows)).toEqual([
      b.partly.sourceId,
      b.sent.sourceId,
    ]);
    expect(ids((await list(b.app, "owed=1&q=50%25_o")).rows)).toEqual([
      b.newest.sourceId,
      b.eur.sourceId,
    ]);
    expect((await list(b.app, "owed=1&q=5%25%25")).rows).toEqual([]);
    expect(ids((await list(b.app, `owed=1&q=${b.eur.invoiceNumber}`)).rows)).toContain(
      b.eur.sourceId,
    );
  });

  it("keeps to one client and currency (applying a credit)", async () => {
    const b = await books();
    const qs = `owed=1&all=1&client=${b.globex.sourceId}&currency=EUR`;
    expect(ids((await list(b.app, qs)).rows)).toEqual([b.eur.sourceId]);
    const usd = await list(b.app, `owed=1&client=${b.globex.sourceId}&currency=usd`);
    expect(ids(usd.rows)).toEqual([b.newest.sourceId]);
  });
});

describe("Invoices by number for a payments CSV import (#505)", () => {
  it("sends only the active invoices with those numbers, in any case", async () => {
    const b = await books();
    const numbers = [
      ` ${b.sent.invoiceNumber.toLowerCase()} `,
      b.draft.invoiceNumber,
      b.archived.invoiceNumber,
      "NO-SUCH-NUMBER",
    ];
    const res = await list(b.app, `numbers=${encodeURIComponent(JSON.stringify(numbers))}`);
    // Newest first.
    expect(ids(res.rows)).toEqual([b.draft.sourceId, b.sent.sourceId]);
    expect(res.rows[0]).toHaveProperty("currencyCode");
    expect(res.rows[0]).toHaveProperty("clientSourceId");
  });

  it("refuses numbers that aren't a JSON array", async () => {
    const b = await books();
    const res = await b.app.request("GET", "/api/invoices/list?numbers=INV-1");
    expect(res.status).toBe(400);
  });
});
