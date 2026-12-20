/**
 * Archive and delete (#342): a deleted client's templates and retainers stop issuing invoices,
 * archived retainers keep billing (FreshBooks: "Archived recurring templates and retainers will
 * continue to generate Invoices"), and a deleted retainer can't be invoiced by hand.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { addDays, addMonths, dueProfiles, generateNow } from "./recurring";
import { dueRetainers, generateRetainerInvoice, runRetainersStep } from "./retainers";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Rec = Record<string, any>;

async function setup() {
  t = createTestApp();
  const app = t;
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const client = (
    await app.request("POST", "/api/resources/clients", {
      organization: "Example Customer",
      email: "jane@example.com",
    })
  ).json.data as Rec;
  const today = businessToday(loadReportBusinessInfo(app.db));
  // A monthly template due today: made Paused (an Active one can't be saved due today from the
  // API in every timezone), then switched on in the database.
  const template = async (nextDate = today) => {
    const res = await app.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      lines: [{ name: "Hosting", qty: 1, unitCost: 10 }],
      sendEmail: false,
      nextDate,
      status: "Paused",
    });
    expect(res.status).toBe(201);
    const tpl = res.json.data as Rec;
    app.sqlite
      .prepare("UPDATE recurring_profiles SET status = 'Active' WHERE source_id = ?")
      .run(tpl.sourceId);
    return tpl;
  };
  const retainer = async () => {
    const res = await app.request("POST", "/api/resources/retainers", {
      clientSourceId: client.sourceId,
      title: "Monthly support",
      startDate: addDays(today, 1),
      frequency: "Monthly",
      monthlyHours: 10,
      amount: 500,
    });
    expect(res.status).toBe(201);
    const r = res.json.data as Rec;
    // Due today.
    app.sqlite
      .prepare("UPDATE retainers SET next_issue_date = ? WHERE source_id = ?")
      .run(today, r.sourceId);
    return r;
  };
  const deps = { db: app.db, sqlite: app.sqlite };
  return { t: app, client, today, template, retainer, deps };
}

describe("a deleted client is no longer invoiced (#342)", () => {
  it("stops their templates and retainers, and refuses invoicing them by hand", async () => {
    const { t, client, today, template, retainer, deps } = await setup();
    const tpl = await template();
    const r = await retainer();
    expect(dueProfiles(t.db, today).map((p) => p.sourceId)).toContain(tpl.sourceId);
    expect(dueRetainers(t.db, today).map((x) => x.sourceId)).toContain(r.sourceId);

    expect((await t.request("DELETE", `/api/resources/clients/${client.sourceId}`)).status).toBe(
      200,
    );
    expect(dueProfiles(t.db, today).map((p) => p.sourceId)).not.toContain(tpl.sourceId);
    expect(dueRetainers(t.db, today).map((x) => x.sourceId)).not.toContain(r.sourceId);
    await expect(generateNow(deps, tpl.sourceId)).rejects.toThrow(/client was deleted/);
    const res = await generateRetainerInvoice(deps, r.sourceId, { early: true }, today);
    expect(res).toMatchObject({ ok: false });
    expect(res.error).toMatch(/client was deleted/);
  });

  it("keeps billing an archived client's templates and retainers", async () => {
    const { t, client, today, template, retainer } = await setup();
    const tpl = await template();
    const r = await retainer();
    await t.request("PUT", `/api/resources/clients/${client.sourceId}`, { visibilityState: 2 });
    expect(dueProfiles(t.db, today).map((p) => p.sourceId)).toContain(tpl.sourceId);
    expect(dueRetainers(t.db, today).map((x) => x.sourceId)).toContain(r.sourceId);
  });

  it("restoring the client resumes their templates without billing the dates missed", async () => {
    const { t, client, today, template } = await setup();
    const missed = addDays(addMonths(today, -2), 1);
    const tpl = await template(missed);
    await t.request("DELETE", `/api/resources/clients/${client.sourceId}`);
    const res = await t.request(
      "POST",
      `/api/resources/clients/${client.sourceId}/actions/restore`,
      {},
    );
    expect(res.status).toBe(200);
    const after = (await t.request("GET", `/api/resources/recurringProfiles/${tpl.sourceId}`)).json
      .data as Rec;
    expect(after.nextDate >= today).toBe(true);
    const invoices = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number };
    expect(invoices.n).toBe(0);
  });
});

describe("restoring a deleted client's retainer (#342)", () => {
  it("issues only the period running today, not the ones missed while deleted", async () => {
    const { t, client, today, retainer } = await setup();
    const r = await retainer();
    // Deleted three months ago, with the retainer due then.
    const missed = addMonths(today, -3);
    expect((await t.request("DELETE", `/api/resources/clients/${client.sourceId}`)).status).toBe(
      200,
    );
    t.sqlite
      .prepare("UPDATE retainers SET next_issue_date = ?, start_date = ? WHERE source_id = ?")
      .run(missed, missed, r.sourceId);
    const res = await t.request(
      "POST",
      `/api/resources/clients/${client.sourceId}/actions/restore`,
      {},
    );
    expect(res.status).toBe(200);
    const after = (await t.request("GET", `/api/resources/retainers/${r.sourceId}`)).json
      .data as Rec;
    expect(after.nextIssueDate.slice(0, 10) <= today).toBe(true);
    expect(after.nextIssueDate.slice(0, 10) > addMonths(today, -1)).toBe(true);
    await runRetainersStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
    const periods = t.sqlite
      .prepare("SELECT period_start AS start FROM retainer_periods WHERE retainer_source_id = ?")
      .all(r.sourceId) as Array<{ start: string }>;
    expect(periods).toHaveLength(1);
    const invoices = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number };
    expect(invoices.n).toBe(1);
  });

  it("skips the missed periods when the client is restored by saving it", async () => {
    const { t, client, today, retainer } = await setup();
    const r = await retainer();
    await t.request("DELETE", `/api/resources/clients/${client.sourceId}`);
    const missed = addMonths(today, -2);
    t.sqlite
      .prepare("UPDATE retainers SET next_issue_date = ?, start_date = ? WHERE source_id = ?")
      .run(missed, missed, r.sourceId);
    const res = await t.request("PUT", `/api/resources/clients/${client.sourceId}`, {
      visibilityState: 0,
    });
    expect(res.status).toBe(200);
    await runRetainersStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
    const invoices = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number };
    expect(invoices.n).toBe(1);
  });
});

describe("archived and deleted retainers (#342)", () => {
  it("keeps billing an archived retainer, as FreshBooks does", async () => {
    const { t, today, retainer } = await setup();
    const r = await retainer();
    const res = await t.request("PUT", `/api/resources/retainers/${r.sourceId}`, {
      visibilityState: 2,
    });
    expect(res.status).toBe(200);
    // The save itself catches up started periods (as a draft), so today's period was just issued.
    const invoices = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM invoices WHERE coalesce(visibility_state, 0) = 0")
      .get() as { n: number };
    expect(invoices.n).toBe(1);
    expect(dueRetainers(t.db, today).map((x) => x.sourceId)).not.toContain(r.sourceId);
  });

  it("refuses Generate Retainer Invoice on a deleted retainer", async () => {
    const { t, today, retainer, deps } = await setup();
    const r = await retainer();
    await t.request("DELETE", `/api/resources/retainers/${r.sourceId}`);
    const res = await generateRetainerInvoice(deps, r.sourceId, { early: true }, today);
    expect(res).toMatchObject({ ok: false, error: "Retainer not found" });
  });
});
