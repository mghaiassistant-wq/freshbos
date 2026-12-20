/**
 * Time tracking -> invoice: rates, hours, billed flags and project totals.
 * Expected amounts are worked out by hand in the comments.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { defaultInvoiceDueDate } from "../../shared/invoice-terms";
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

function setup(rawJson: Record<string, unknown> = {}) {
  t?.close();
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson })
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

describe("generate_invoice", () => {
  it("bills each entry at its project rate, as hours to 6 decimals", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const p = create(db, "projects", { title: "Website", clientSourceId: c.sourceId, rate: 120 });
    // 90 minutes = 1.5 h × 120 = 180.00; 20 minutes = 0.333333 h × 120 = 39.99996 -> 40.00.
    const a = entry(db, {
      projectSourceId: p.sourceId,
      clientSourceId: c.sourceId,
      duration: 5400,
      note: "Kickoff",
    });
    const b = entry(db, {
      projectSourceId: p.sourceId,
      clientSourceId: c.sourceId,
      duration: 1200,
    });

    const res = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
    });
    expect(res.ok).toBe(true);
    const inv = res.data;
    expect(inv.clientSourceId).toBe(c.sourceId);
    expect(inv.v3Status).toBe("draft");
    // The same default terms as "New invoice": due 30 days after it is issued (#217).
    expect(inv.dueDate).toBe(defaultInvoiceDueDate(inv.createDate));
    expect(inv.dueDate).not.toBe(inv.createDate);
    expect(inv.lines.map((l: any) => [l.name, l.quantity, l.unitCostAmount, l.amount])).toEqual([
      ["Website", "1.5", "120.00", "180.00"],
      ["Website", "0.333333", "120.00", "40.00"],
    ]);
    expect(inv.lines[0].description).toBe("Kickoff");
    expect(inv.amount).toBe("220.00");

    // Both entries are now billed to this invoice and the project is fully billed.
    for (const id of [a.sourceId, b.sourceId]) {
      const te = any(getResource(db, "timeEntries", id));
      expect(te.billed).toBe(true);
      expect(te.invoiceSourceId).toBe(inv.sourceId);
    }
    expect(any(getResource(db, "projects", p.sourceId)).billedStatus).toBe("billed");

    // Running it again finds nothing left to bill.
    const again = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
    });
    expect(again.ok).toBe(false);
  });

  it("picks the rate by the project's billing method, then falls back: explicit > method > others > business default", async () => {
    const db = setup({ defaultHourlyRate: 50 });
    const service = create(db, "services", { name: "Design", rate: 200 });
    const project = create(db, "projects", { title: "Plain project" });
    const ratedProject = create(db, "projects", {
      title: "Rated project",
      rate: 150,
      billingMethod: "service_rate",
    });
    const task = create(db, "tasks", { name: "Support", rate: 80 });
    const hour = 3600;
    const viaService = entry(db, {
      serviceSourceId: service.sourceId,
      projectSourceId: ratedProject.sourceId,
      duration: hour,
    });
    const viaProject = entry(db, {
      projectSourceId: ratedProject.sourceId,
      taskSourceId: task.sourceId,
      duration: hour,
    });
    const viaTask = entry(db, {
      projectSourceId: project.sourceId,
      taskSourceId: task.sourceId,
      duration: hour,
    });
    const viaDefault = entry(db, { projectSourceId: project.sourceId, duration: hour });

    const ids = [viaService, viaProject, viaTask, viaDefault].map((e) => e.sourceId);
    const res = await action(db, "timeEntries", "all", "generate_invoice", { timeEntryIds: ids });
    expect(res.ok).toBe(true);
    expect(res.data.lines.map((l: any) => l.unitCostAmount)).toEqual([
      "200.00",
      "150.00",
      "80.00",
      "50.00",
    ]);
    expect(res.data.amount).toBe("480.00");

    const db2 = setup({ defaultHourlyRate: 50 });
    const e = entry(db2, { duration: 1800 });
    const explicit = await action(db2, "timeEntries", e.sourceId, "generate_invoice", { rate: 99 });
    // 0.5 h × 99 = 49.50
    expect(explicit.data.amount).toBe("49.50");
  });

  it("simple format: one line per project even with several service rates", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const design = create(db, "services", { name: "Design", rate: 120 });
    const dev = create(db, "services", { name: "Development", rate: 140 });
    const p = create(db, "projects", {
      title: "Service Proj",
      clientSourceId: c.sourceId,
      billingMethod: "service_rate",
    });
    for (const svc of [design, dev])
      entry(db, {
        projectSourceId: p.sourceId,
        clientSourceId: c.sourceId,
        serviceSourceId: svc.sourceId,
        duration: 3600,
      });

    const res = await action(db, "projects", p.sourceId, "generate_invoice", { format: "simple" });
    expect(res.ok).toBe(true);
    // 1 h × 120 + 1 h × 140 = 260 over 2 h: a 130 blended rate.
    expect(
      res.data.lines.map((l: any) => [l.name, l.quantity, l.unitCostAmount, l.amount]),
    ).toEqual([["Service Proj", "2", "130.00", "260.00"]]);
    expect(res.data.lines[0].description).toContain("(1 h × 120, 1 h × 140)");
    expect(res.data.amount).toBe("260.00");
  });

  it("refuses to invent a rate when none is configured, and bills nothing", async () => {
    const db = setup();
    const e = entry(db, { duration: 3600 });
    const res = await action(db, "timeEntries", e.sourceId, "generate_invoice");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No hourly rate/);
    expect(any(getResource(db, "timeEntries", e.sourceId)).billed).toBe(false);
    expect(db.select().from(schema.invoices).all()).toHaveLength(0);
  });

  it("skips non-billable and already billed entries when picking by client or project", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const c = create(db, "clients", { organization: "Acme Inc." });
    const other = create(db, "clients", { organization: "Other Co" });
    entry(db, { clientSourceId: c.sourceId, duration: 3600 });
    entry(db, { clientSourceId: c.sourceId, duration: 3600, billable: false });
    entry(db, { clientSourceId: c.sourceId, duration: 3600, billed: true });
    entry(db, { clientSourceId: other.sourceId, duration: 3600 });
    const res = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
    });
    expect(res.data.lines).toHaveLength(1);
    expect(res.data.amount).toBe("100.00");
  });

  it("invoices created from a line's modernTimeEntries mark those entries billed", () => {
    const db = setup();
    const e = entry(db, { duration: 3600 });
    const inv = create(db, "invoices", {
      lines: [{ name: "Time", qty: 1, unitCost: 75, modernTimeEntries: [e.sourceId] }],
    });
    const te = any(getResource(db, "timeEntries", e.sourceId));
    expect(te.billed).toBe(true);
    expect(te.invoiceSourceId).toBe(inv.sourceId);
  });
});

describe("timers and project totals", () => {
  it("stop_timer logs the elapsed time and updates the project's logged duration", async () => {
    const db = setup();
    const p = create(db, "projects", { title: "Website" });
    const started = await action(db, "timeEntries", "new", "start_timer", {
      projectSourceId: p.sourceId,
    });
    expect(started.ok).toBe(true);
    expect(started.data.activeTimer).toBe(true);
    expect(started.data.isLogged).toBe(false);

    const stopped = await action(db, "timeEntries", started.data.sourceId, "stop_timer", {
      duration: 1500,
    });
    expect(stopped.data.duration).toBe(1500);
    expect(stopped.data.isLogged).toBe(true);
    expect(stopped.data.activeTimer).toBe(false);
    expect(any(getResource(db, "projects", p.sourceId)).loggedDuration).toBe(1500);
  });

  it("stop_timer without an explicit duration logs at least one minute", async () => {
    const db = setup();
    const started = await action(db, "timeEntries", "new", "start_timer", {});
    const stopped = await action(db, "timeEntries", started.data.sourceId, "stop_timer");
    expect(stopped.data.duration).toBeGreaterThanOrEqual(60);
  });

  it("project billed status follows its billable entries", async () => {
    const db = setup();
    const p = create(db, "projects", { title: "Website" });
    const a = entry(db, { projectSourceId: p.sourceId, duration: 600 });
    const b = entry(db, { projectSourceId: p.sourceId, duration: 900 });
    entry(db, { projectSourceId: p.sourceId, duration: 300, billable: false });
    const proj = () => any(getResource(db, "projects", p.sourceId));
    expect([proj().billedStatus, proj().loggedDuration]).toEqual(["unbilled", 1800]);

    await action(db, "timeEntries", a.sourceId, "mark_billed");
    expect(proj().billedStatus).toBe("partially_billed");
    await action(db, "timeEntries", b.sourceId, "mark_billed");
    expect(proj().billedStatus).toBe("billed");

    // Billed time can't be deleted until it is unbilled again.
    expect(() => deleteTypedResource(db, "timeEntries", a.sourceId)).toThrow(/billed/);
    await action(db, "timeEntries", a.sourceId, "mark_unbilled");
    expect(proj().billedStatus).toBe("partially_billed");
    deleteTypedResource(db, "timeEntries", a.sourceId);
    expect(proj().loggedDuration).toBe(1200);
  });

  it("moving an entry to another project updates both projects' logged time", () => {
    const db = setup();
    const from = create(db, "projects", { title: "Website" });
    const to = create(db, "projects", { title: "App" });
    const e = entry(db, { projectSourceId: from.sourceId, duration: 900 });
    entry(db, { projectSourceId: from.sourceId, duration: 300 });
    const logged = (id: string) => any(getResource(db, "projects", id)).loggedDuration;
    expect([logged(from.sourceId), logged(to.sourceId)]).toEqual([1200, 0]);

    updateTypedResource(db, "timeEntries", e.sourceId, {
      projectSourceId: to.sourceId,
      note: "Moved",
    });
    expect([logged(from.sourceId), logged(to.sourceId)]).toEqual([300, 900]);
    expect(any(getResource(db, "timeEntries", e.sourceId)).note).toBe("Moved");
  });

  it("converts hours to whole seconds", () => {
    const db = setup();
    expect(entry(db, { hours: 1.25 }).duration).toBe(4500);
    expect(entry(db, { hours: "0.5" }).duration).toBe(1800);
  });
});

describe("billed time stays as billed (#275)", () => {
  const billedHour = async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Example Customer" });
    const p = create(db, "projects", {
      title: "Site build",
      clientSourceId: c.sourceId,
      rate: 100,
    });
    const e = entry(db, {
      projectSourceId: p.sourceId,
      clientSourceId: c.sourceId,
      duration: 3600,
    });
    const res = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
    });
    expect(res.data.amount).toBe("100.00");
    return { db, c, p, e, inv: res.data };
  };

  it("start_timer and stop_timer refuse time billed on an invoice", async () => {
    const { db, e } = await billedHour();
    await expect(action(db, "timeEntries", e.sourceId, "start_timer", {})).rejects.toThrow(
      /billed on invoice/,
    );
    await expect(
      action(db, "timeEntries", e.sourceId, "stop_timer", { duration: 3600 }),
    ).rejects.toThrow(/billed on invoice/);
    expect(any(getResource(db, "timeEntries", e.sourceId)).duration).toBe(3600);
  });

  it("stop_timer with an unknown id doesn't stop someone else's running timer", async () => {
    const db = setup();
    const running = await action(db, "timeEntries", "new", "start_timer", {});
    const res = await action(db, "timeEntries", "999999", "stop_timer", {});
    expect(res.ok).toBe(false);
    // Nor does start_timer start a blank timer for it.
    const start = await action(db, "timeEntries", "999999", "start_timer", {});
    expect(start.ok).toBe(false);
    expect(any(getResource(db, "timeEntries", running.data.sourceId)).activeTimer).toBe(true);
  });

  it("restoring a deleted invoice is refused when its time changed since", async () => {
    const { db, e, inv } = await billedHour();
    deleteTypedResource(db, "invoices", inv.sourceId);
    expect(any(getResource(db, "timeEntries", e.sourceId)).billed).toBe(false);
    updateTypedResource(db, "timeEntries", e.sourceId, { duration: 10800 });
    await expect(action(db, "invoices", inv.sourceId, "restore", {})).rejects.toThrow(
      /changed since it was deleted/,
    );
    expect(any(getResource(db, "timeEntries", e.sourceId))).toMatchObject({
      billed: false,
      duration: 10800,
    });
    // Changed back, it restores and bills the hour again.
    updateTypedResource(db, "timeEntries", e.sourceId, { duration: 3600 });
    const restored = await action(db, "invoices", inv.sourceId, "restore", {});
    expect(restored.ok).toBe(true);
    expect(any(getResource(db, "timeEntries", e.sourceId))).toMatchObject({
      billed: true,
      invoiceSourceId: inv.sourceId,
    });
  });

  it("Mark as Unbilled applies to all of the selection or none of it", async () => {
    const { db, c, e } = await billedHour();
    const byHand = entry(db, { clientSourceId: c.sourceId, duration: 1800 });
    updateTypedResource(db, "timeEntries", byHand.sourceId, { billed: true });
    const res = await action(db, "timeEntries", byHand.sourceId, "mark_unbilled", {
      timeEntryIds: [byHand.sourceId, e.sourceId],
    });
    expect(res.ok).toBe(false);
    expect(any(getResource(db, "timeEntries", byHand.sourceId)).billed).toBe(true);
  });

  it("Non-Billable time can't be marked billed", async () => {
    const db = setup();
    const e = entry(db, { duration: 3600, billable: false });
    expect(() => updateTypedResource(db, "timeEntries", e.sourceId, { billed: true })).toThrow(
      /Non-billable/,
    );
    const res = await action(db, "timeEntries", e.sourceId, "mark_billed", {
      timeEntryIds: [e.sourceId],
    });
    expect(res.ok).toBe(false);
    expect(any(getResource(db, "timeEntries", e.sourceId)).billed).toBe(false);
  });
});
