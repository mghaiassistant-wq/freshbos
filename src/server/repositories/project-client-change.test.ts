/**
 * #343: a project moved to another client takes its time with it, Flat Rate -> Hourly keeps earlier
 * time non-billable, archived and deleted projects take no new time, and flat-rate projects bill the
 * rest of their price.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getResource,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup() {
  t?.close();
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  return t.db;
}
type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;
const create = (
  db: Db,
  resource: Parameters<typeof createTypedResource>[1],
  body: Record<string, unknown>,
) => any(createTypedResource(db, resource, body));
const entry = (db: Db, body: Record<string, unknown>) =>
  create(db, "timeEntries", { startedAt: "2024-04-01T09:00:00Z", ...body });
const action = async (
  db: Db,
  resource: Parameters<typeof executeResourceAction>[1],
  id: string,
  name: string,
  body: Record<string, unknown> = {},
) => any(await executeResourceAction(db, resource, id, name, body));
const te = (db: Db, id: string) => any(getResource(db, "timeEntries", id));
const proj = (db: Db, id: string) => any(getResource(db, "projects", id));

function twoClients(db: Db) {
  const acme = create(db, "clients", { organization: "Acme Inc." });
  const globex = create(db, "clients", { organization: "Globex" });
  return { acme, globex };
}

describe("changing a project's client (#343)", () => {
  it("moves the unbilled time and expenses to the new client; invoiced time stays", async () => {
    const db = setup();
    const { acme, globex } = twoClients(db);
    const p = create(db, "projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const billed = entry(db, { projectSourceId: p.sourceId, duration: 7200 });
    const inv = await action(db, "projects", p.sourceId, "generate_invoice", {});
    expect(inv.ok).toBe(true);
    const open = entry(db, { projectSourceId: p.sourceId, duration: 3600 });
    const exp = create(db, "expenses", {
      amount: 50,
      date: "2024-04-02",
      vendor: "Example Supplies",
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      billable: true,
    });

    updateTypedResource(db, "projects", p.sourceId, { clientSourceId: globex.sourceId });

    expect(te(db, open.sourceId).clientSourceId).toBe(globex.sourceId);
    expect(te(db, billed.sourceId).clientSourceId).toBe(acme.sourceId);
    const e = db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, exp.sourceId));
    expect(e.get()?.clientSourceId).toBe(globex.sourceId);

    // Globex gets the hour; Acme has nothing left to bill.
    const forAcme = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: acme.sourceId,
      preview: true,
    });
    expect(forAcme.ok).toBe(false);
    const forGlobex = await action(db, "projects", p.sourceId, "generate_invoice", {
      preview: true,
    });
    expect(forGlobex.preview.clientSourceId).toBe(globex.sourceId);
    expect(forGlobex.preview.total).toBe(100);
    expect(any(getResource(db, "invoices", inv.data.sourceId)).clientSourceId).toBe(acme.sourceId);
  });

  it("lets a flat-rate project moved to another client be invoiced, without blocking the old client", async () => {
    const db = setup();
    const { acme, globex } = twoClients(db);
    const flat = create(db, "projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const hourly = create(db, "projects", {
      title: "Support",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    entry(db, { projectSourceId: flat.sourceId, duration: 3600 });
    entry(db, { projectSourceId: hourly.sourceId, duration: 7200 });
    updateTypedResource(db, "projects", flat.sourceId, { clientSourceId: globex.sourceId });

    const acmeInv = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: acme.sourceId,
    });
    expect(acmeInv.ok).toBe(true);
    expect(acmeInv.data.amount).toBe("200.00");
    const flatInv = await action(db, "projects", flat.sourceId, "generate_invoice", {});
    expect(flatInv.ok).toBe(true);
    expect(flatInv.data.clientSourceId).toBe(globex.sourceId);
    expect(flatInv.data.amount).toBe("1000.00");
  });

  it("drops the old client's retainer and moves retainer time off it", () => {
    const db = setup();
    const { acme, globex } = twoClients(db);
    const r = create(db, "retainers", {
      clientSourceId: acme.sourceId,
      startDate: "2024-01-01",
      frequency: "Monthly",
      monthlyHours: 10,
      excessRate: 150,
      amount: 1500,
    });
    const p = create(db, "projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
      retainerId: r.sourceId,
    });
    const onRetainer = entry(db, { projectSourceId: p.sourceId, duration: 3600 });
    expect(te(db, onRetainer.sourceId)).toMatchObject({ retainerId: r.sourceId, billed: true });

    updateTypedResource(db, "projects", p.sourceId, { clientSourceId: globex.sourceId });
    expect(proj(db, p.sourceId).retainerId).toBeNull();
    // Off Acme's retainer: unbilled hourly time for Globex.
    expect(te(db, onRetainer.sourceId)).toMatchObject({
      clientSourceId: globex.sourceId,
      retainerId: null,
      billed: false,
    });
    const later = entry(db, { projectSourceId: p.sourceId, duration: 3600 });
    expect(te(db, later.sourceId).retainerId).toBeNull();
  });

  it("turns Client Access off unless the same save turns it on", () => {
    const db = setup();
    const { acme, globex } = twoClients(db);
    const p = create(db, "projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      clientAccess: true,
    });
    expect(proj(db, p.sourceId).clientAccess).toBe(true);
    updateTypedResource(db, "projects", p.sourceId, { clientSourceId: globex.sourceId });
    expect(proj(db, p.sourceId).clientAccess).toBe(false);
    updateTypedResource(db, "projects", p.sourceId, { clientAccess: true });
    expect(proj(db, p.sourceId).clientAccess).toBe(true);
    // An unchanged save keeps it.
    updateTypedResource(db, "projects", p.sourceId, { title: "Website v2" });
    expect(proj(db, p.sourceId).clientAccess).toBe(true);
  });
});

describe("time logged after the project moved (#682)", () => {
  it("goes to the project's client, not the old one a timer remembered", () => {
    const db = setup();
    const { acme, globex } = twoClients(db);
    const p = create(db, "projects", { title: "Website", clientSourceId: acme.sourceId, rate: 80 });
    updateTypedResource(db, "projects", p.sourceId, { clientSourceId: globex.sourceId });
    const logged = entry(db, {
      projectSourceId: p.sourceId,
      clientSourceId: acme.sourceId,
      duration: 60,
    });
    expect(te(db, logged.sourceId).clientSourceId).toBe(globex.sourceId);
    // Time with no project keeps the client it names.
    const loose = entry(db, { clientSourceId: acme.sourceId, duration: 60 });
    expect(te(db, loose.sourceId).clientSourceId).toBe(acme.sourceId);
  });
});

describe("project invoices (#343)", () => {
  it("bills the project's client when it has only expenses", async () => {
    const db = setup();
    const { acme } = twoClients(db);
    const p = create(db, "projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const exp = create(db, "expenses", {
      amount: 50,
      date: "2024-04-02",
      vendor: "Example Supplies",
      projectSourceId: p.sourceId,
      billable: true,
    });
    const res = await action(db, "projects", p.sourceId, "generate_invoice", {
      extraLines: [
        { name: "Example Supplies", qty: 1, unitCost: 50, expenseSourceId: exp.sourceId },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.data.clientSourceId).toBe(acme.sourceId);
  });

  it("Flat Rate -> Hourly keeps the time logged before the switch non-billable", async () => {
    const db = setup();
    const { acme } = twoClients(db);
    const p = create(db, "projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    expect((await action(db, "projects", p.sourceId, "generate_invoice", {})).ok).toBe(true);
    const before = entry(db, { projectSourceId: p.sourceId, duration: 3600 });
    updateTypedResource(db, "projects", p.sourceId, { projectType: "hourly_rate", rate: 100 });
    expect(te(db, before.sourceId).billable).toBe(false);
    const res = await action(db, "projects", p.sourceId, "generate_invoice", { preview: true });
    expect(res.ok).toBe(false);
    const after = entry(db, { projectSourceId: p.sourceId, duration: 3600 });
    expect(te(db, after.sourceId).billable).toBe(true);
    const next = await action(db, "projects", p.sourceId, "generate_invoice", { preview: true });
    expect(next.preview.total).toBe(100);
  });

  it("a flat price raised after invoicing bills the difference", async () => {
    const db = setup();
    const { acme } = twoClients(db);
    const p = create(db, "projects", {
      title: "Logo",
      clientSourceId: acme.sourceId,
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    expect((await action(db, "projects", p.sourceId, "generate_invoice", {})).data.amount).toBe(
      "1000.00",
    );
    // Same price: already billed, Bill it again bills it in full.
    const same = await action(db, "projects", p.sourceId, "generate_invoice", {});
    expect(same.code).toBe("already_billed");
    updateTypedResource(db, "projects", p.sourceId, { fixedPrice: 1500 });
    // The client's review offers the project again, for the difference.
    const review = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: acme.sourceId,
      preview: true,
    });
    expect(review.preview.total).toBe(500);
    const rest = await action(db, "projects", p.sourceId, "generate_invoice", {});
    expect(rest.data.amount).toBe("500.00");
    expect(proj(db, p.sourceId).billedAmount).toBe("1500.00");
    expect((await action(db, "projects", p.sourceId, "generate_invoice", {})).code).toBe(
      "already_billed",
    );
  });

  it("Hourly -> Flat Rate after hourly billing bills the rest of the price", async () => {
    const db = setup();
    const { acme } = twoClients(db);
    const p = create(db, "projects", { title: "Site", clientSourceId: acme.sourceId, rate: 100 });
    entry(db, { projectSourceId: p.sourceId, duration: 7200 });
    expect((await action(db, "projects", p.sourceId, "generate_invoice", {})).data.amount).toBe(
      "200.00",
    );
    updateTypedResource(db, "projects", p.sourceId, {
      projectType: "fixed_price",
      fixedPrice: 1000,
    });
    const res = await action(db, "projects", p.sourceId, "generate_invoice", {});
    expect(res.ok).toBe(true);
    expect(res.data.amount).toBe("800.00");
  });
});

describe("time on archived and deleted projects (#343, #342)", () => {
  it("refuses new time, timers and resumed timers", async () => {
    const db = setup();
    const { acme } = twoClients(db);
    const p = create(db, "projects", {
      title: "Website",
      clientSourceId: acme.sourceId,
      rate: 100,
    });
    const old = entry(db, { projectSourceId: p.sourceId, duration: 600 });
    const other = create(db, "projects", { title: "Other", clientSourceId: acme.sourceId });
    const elsewhere = entry(db, { projectSourceId: other.sourceId, duration: 600 });

    updateTypedResource(db, "projects", p.sourceId, { visibilityState: 2 });
    expect(() => entry(db, { projectSourceId: p.sourceId, duration: 600 })).toThrow(/archived/);
    await expect(
      action(db, "timeEntries", "new", "start_timer", { projectSourceId: p.sourceId }),
    ).rejects.toThrow(/archived/);
    await expect(action(db, "timeEntries", old.sourceId, "start_timer")).rejects.toThrow(
      /archived/,
    );
    expect(() =>
      updateTypedResource(db, "timeEntries", elsewhere.sourceId, { projectSourceId: p.sourceId }),
    ).toThrow(/archived/);
    // Its existing time can still be edited.
    updateTypedResource(db, "timeEntries", old.sourceId, { note: "Kickoff" });

    deleteTypedResource(db, "projects", p.sourceId);
    expect(() => entry(db, { projectSourceId: p.sourceId, duration: 600 })).toThrow(/deleted/);

    updateTypedResource(db, "projects", p.sourceId, { visibilityState: 0 });
    expect(entry(db, { projectSourceId: p.sourceId, duration: 600 }).sourceId).toBeTruthy();
  });
});

describe("time released from a deleted invoice after the project moved (#580)", () => {
  it("bills the project's new client, and goes back to the old one if the invoice is restored", async () => {
    t?.close();
    t = createTestApp();
    const app = t;
    const setupRes = await app.request("POST", "/api/setup", {
      business: TEST_BUSINESS,
      owner: TEST_OWNER,
    });
    expect(setupRes.status).toBe(200);
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(method, `/api/${path}`, body);
      expect(res.status, `${method} ${path}: ${res.json.error}`).toBeLessThan(300);
      return any(res.json.data ?? res.json);
    };
    const a = await api("POST", "resources/clients", { organization: "Acme Inc." });
    const c = await api("POST", "resources/clients", { organization: "Globex" });
    const p = await api("POST", "resources/projects", {
      title: "Website",
      clientSourceId: a.sourceId,
      rate: 100,
    });
    const time = await api("POST", "resources/timeEntries", {
      projectSourceId: p.sourceId,
      startedAt: "2024-04-01T09:00:00Z",
      duration: 7200,
    });
    const draft = await api(
      "POST",
      `resources/projects/${p.sourceId}/actions/generate_invoice`,
      {},
    );
    const invoiceId = draft.sourceId ?? draft.invoiceSourceId;
    expect(any(getResource(app.db, "invoices", invoiceId)).clientSourceId).toBe(a.sourceId);

    await api("PUT", `resources/projects/${p.sourceId}`, { clientSourceId: c.sourceId });
    expect(te(app.db, time.sourceId).clientSourceId).toBe(a.sourceId);
    await api("DELETE", `resources/invoices/${invoiceId}`);
    expect(te(app.db, time.sourceId)).toMatchObject({
      clientSourceId: c.sourceId,
      billed: false,
      invoiceSourceId: null,
    });

    const preview = await app.request(
      "POST",
      `/api/resources/projects/${p.sourceId}/actions/generate_invoice`,
      { preview: true },
    );
    expect(preview.json.preview.clientSourceId).toBe(c.sourceId);
    expect(preview.json.preview.total).toBe(200);

    // Restoring the old client's invoice takes the time back with it.
    await api("POST", `resources/invoices/${invoiceId}/actions/restore`, {});
    expect(te(app.db, time.sourceId)).toMatchObject({
      clientSourceId: a.sourceId,
      invoiceSourceId: invoiceId,
    });
  });
});
