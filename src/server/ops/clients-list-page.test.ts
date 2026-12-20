/**
 * GET /api/clients/list: the Clients list filtered, sorted, paged and totalled on the server
 * (src/shared/client-list.ts), each client with its balances, and the Sent Emails tab paged too.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Row = {
  sourceId: string;
  organization: string;
  balances: Record<string, Record<string, number>>;
};

describe("Clients list on the server", () => {
  it("pages, searches, filters by balance and sorts by what is owed", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const ids: string[] = [];
    for (const name of ["Acme Inc.", "Globex Corp.", "Initech", "Umbrella Co.", "Hooli"]) {
      const c = await app.request("POST", "/api/resources/clients", {
        organization: name,
        email: `${name.split(" ")[0].toLowerCase()}@example.com`,
      });
      ids.push(c.json.data.sourceId);
    }
    const invoice = async (client: string, amount: number, status: string, due: string) =>
      app.request("POST", "/api/resources/invoices", {
        clientSourceId: client,
        status,
        createDate: "2020-01-01",
        dueDate: due,
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      });
    // Acme: 300 overdue. Globex: 100 not yet due. Initech: a 50 draft. Umbrella: a 25 credit.
    await invoice(ids[0], 300, "sent", "2020-02-01");
    await invoice(ids[1], 100, "sent", "2999-01-01");
    await invoice(ids[2], 50, "draft", "2999-01-01");
    await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: ids[3],
      amount: "25.00",
      date: "2020-01-01",
      credit_type: "prepayment",
    });
    // Hooli is archived.
    await app.request("PUT", `/api/resources/clients/${ids[4]}`, { visibilityState: 2 });

    const list = async (qs: string) =>
      (await app.request("GET", `/api/clients/list?${qs}`)).json.data;
    const page = await list("limit=2&sort=name&dir=asc");
    expect(page.total).toBe(4);
    expect(page.rows.map((r: Row) => r.organization)).toEqual(["Acme Inc.", "Globex Corp."]);
    expect(page.rows[0].contacts).toEqual(expect.any(Array));
    expect(page.rows[0].balances.outstanding).toEqual({ USD: 300000 });
    expect(page.rows[0].balances.overdue).toEqual({ USD: 300000 });
    expect(page.invoiceCounts[ids[0]]).toBe(1);
    expect(page.kpis).toMatchObject({ overdue: 300, outstanding: 400, draft: 50 });
    expect(page.recent).toHaveLength(4);

    expect((await list("q=globex")).rows.map((r: Row) => r.sourceId)).toEqual([ids[1]]);
    expect((await list("email=initech@")).total).toBe(1);
    expect((await list("balanceStatus=overdue")).rows.map((r: Row) => r.sourceId)).toEqual([
      ids[0],
    ]);
    expect((await list("balanceStatus=credit")).rows.map((r: Row) => r.sourceId)).toEqual([ids[3]]);
    expect((await list("balanceStatus=draft")).total).toBe(1);
    expect((await list("balanceStatus=zero")).total).toBe(2);
    expect((await list("view=archived")).rows.map((r: Row) => r.sourceId)).toEqual([ids[4]]);

    const owed = await list("sort=outstanding&dir=desc&limit=2");
    expect(owed.rows.map((r: Row) => r.sourceId)).toEqual([ids[0], ids[1]]);

    const every = await list("all=1");
    expect(every.total).toBe(4);
    expect(every.rows[0]).toMatchObject({ sourceId: expect.any(String), currency: "USD" });
    const whole = await list("all=1&full=1");
    expect(whole.rows[0]).toMatchObject({ rawJson: expect.anything() });
  });

  it("pages the Sent Emails tab", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const insert = t.sqlite.prepare(
      `INSERT INTO sent_emails (source_id, client_source_id, entity_type, entity_source_id, to_email,
         subject, body, status, sent_at, raw_json)
       VALUES (?, ?, ?, 'x', 'jane@example.com', ?, 'Hello', 'sent', ?, '{}')`,
    );
    for (let i = 0; i < 5; i += 1)
      insert.run(
        `email-${i}`,
        client.sourceId,
        i === 4 ? "estimate" : "invoice",
        `Document ${i}`,
        `2025-01-0${i + 1}T12:00:00.000Z`,
      );
    const list = async (qs: string) =>
      (await t!.request("GET", `/api/clients/list?tab=emails&${qs}`)).json.data;
    const page = await list("limit=2");
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(2);
    // Newest first, with the client's name and the body of the page's emails.
    expect(page.rows[0]).toMatchObject({
      id: "email-4",
      clientName: "Acme Inc.",
      type: "Estimate",
      body: "Hello",
    });
    expect((await list("q=document 2")).total).toBe(1);
    const bySubject = await list("sort=subject&dir=asc&limit=1");
    expect(bySubject.rows[0].subject).toBe("Document 0");
  });
});
