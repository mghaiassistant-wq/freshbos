/**
 * Recurring template options matching FreshBooks (#244): the unbilled time and expenses line, the
 * template's own recipients and email, "View invoices from this template", and archive / delete /
 * restore.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import {
  createTypedResource,
  listResources,
  updateTypedResource,
  deleteTypedResource,
} from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp } from "../test-utils";
import { dueProfiles, runProfile, templateEmail } from "./recurring";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

type Rec = Record<string, any>;
const any = (v: unknown) => v as Rec;

function setup() {
  const t = createTestApp();
  apps.push(t);
  t.db
    .insert(schema.businesses)
    .values({
      sourceId: "b1",
      name: "Acme Inc.",
      defaultCurrencyCode: "USD",
      timezone: "UTC",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Acme Inc.",
      baseCurrency: "USD",
      rawJson: { timezone: "UTC" },
    })
    .run();
  const sends: Array<{ to: string[]; cc?: string[]; subject: string; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, cc: m.cc, subject: m.subject, text: m.text });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c-acme",
      organization: "Globex",
      email: "ap@example.com",
      currencyCode: "USD",
      rawJson: {},
    })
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
  const deps = { db: t.db, sqlite: t.sqlite };
  const template = (body: Rec) =>
    any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: "c-acme",
        frequency: "m",
        nextDate: "2027-01-31",
        sendEmail: false,
        ...body,
      }),
    );
  const profile = (id: string) =>
    t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, id))
      .get()!;
  const invoice = (id: string) =>
    any(listResources(t.db, "invoices").find((i: Rec) => i.sourceId === id));
  const time = (sourceId: string, startedAt: string, hours: number) =>
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId,
        projectSourceId: "p-web",
        clientSourceId: "c-acme",
        duration: hours * 3600,
        startedAt,
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();
  const expense = (sourceId: string, date: string, amount: string) =>
    t.db
      .insert(schema.expenses)
      .values({
        sourceId,
        vendor: `Vendor ${sourceId}`,
        clientSourceId: "c-acme",
        currencyCode: "USD",
        date,
        amount,
        billable: true,
        status: 1,
        visibilityState: 0,
        rawJson: {},
      })
      .run();
  return { t, deps, template, profile, invoice, time, expense, sends };
}

describe("unbilled time and expenses line", () => {
  it("pulls the client's unbilled time and expenses onto each invoice, once", async () => {
    const { deps, template, profile, invoice, time, expense, t } = setup();
    const tpl = template({
      lines: [{ name: "Retainer for ::month::", qty: 1, unitCost: 500 }],
      unbilled: { time: true, expenses: true, format: "detailed" },
    });
    expect(profile(tpl.sourceId).rawJson).toMatchObject({
      unbilled: { time: true, expenses: true, format: "detailed" },
    });
    time("te-1", "2027-01-10T10:00:00", 2);
    expense("e-1", "2027-01-12", "40.00");
    // After the issue date: left for the next invoice.
    time("te-later", "2027-02-10T10:00:00", 1);

    const [first] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const inv = invoice(first.invoiceSourceId!);
    expect(inv.lines.map((l: Rec) => [l.name, Number(l.amount)])).toEqual([
      ["Retainer for January", 500],
      [expect.any(String), 200],
      ["Vendor e-1", 40],
    ]);
    expect(Number(inv.amount)).toBe(740);
    const te = (id: string) =>
      t.db.select().from(schema.timeEntries).where(eq(schema.timeEntries.sourceId, id)).get()!;
    expect(te("te-1").billed).toBeTruthy();
    expect(te("te-later").billed).toBeFalsy();
    expect(
      t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, "e-1")).get(),
    ).toMatchObject({ status: 2, invoiceSourceId: first.invoiceSourceId });

    // The next invoice bills only what is new: the later hour, not the January time again.
    const [second] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-28" });
    const next = invoice(second.invoiceSourceId!);
    expect(next.lines.map((l: Rec) => Number(l.amount))).toEqual([500, 100]);
  });

  it("makes a $0 invoice already paid, not emailed or charged, when nothing is unbilled", async () => {
    const { deps, template, profile, invoice, sends, time } = setup();
    const tpl = template({
      sendEmail: true,
      autoBill: true,
      unbilled: { time: true, expenses: false },
    });
    const [run] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const inv = invoice(run.invoiceSourceId!);
    expect(Number(inv.amount)).toBe(0);
    expect(inv.v3Status).toBe("paid");
    expect(run).toMatchObject({ sent: false, settledAtZero: true });
    expect(run.autoBill).toBeUndefined();
    expect(sends).toHaveLength(0);
    // With time to bill, the next one is emailed as usual.
    time("te-1", "2027-02-10T10:00:00", 1);
    const [next] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-28" });
    expect(next.settledAtZero).toBeUndefined();
    expect(Number(invoice(next.invoiceSourceId!).amount)).toBe(100);
  });

  it("can be turned off, and needs time or expenses", () => {
    const { t, template, profile } = setup();
    const tpl = template({ unbilled: { time: false, expenses: false } });
    expect(profile(tpl.sourceId).rawJson).toMatchObject({ unbilled: null });
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, {
      unbilled: { expenses: true, format: "simple" },
    });
    expect(profile(tpl.sourceId).rawJson).toMatchObject({
      unbilled: { time: false, expenses: true, format: "simple" },
    });
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { status: "paused" });
    expect(any(profile(tpl.sourceId).rawJson).unbilled).toBeTruthy();
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { unbilled: null });
    expect(any(profile(tpl.sourceId).rawJson).unbilled).toBeNull();
  });
});

describe("unbilled line and flat-rate projects (#313, reported by tommyent)", () => {
  const flatProject = (
    t: ReturnType<typeof setup>["t"],
    sourceId: string,
    title: string,
    price: string | null,
  ) =>
    t.db
      .insert(schema.projects)
      .values({
        sourceId,
        title,
        clientSourceId: "c-acme",
        projectType: "fixed_price",
        fixedPriceAmount: price,
        rawJson: {},
      })
      .run();

  it("doesn't bill a flat-rate project with no time logged", async () => {
    const { t, deps, template, profile, invoice, time } = setup();
    // "Brand redesign", $5,000, not invoiced yet and with no time logged.
    flatProject(t, "p-brand", "Brand redesign", "5000");
    const tpl = template({
      lines: [{ name: "Monthly retainer", qty: 1, unitCost: 500 }],
      unbilled: { time: true, expenses: true, format: "detailed" },
    });
    const [jan] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const inv = invoice(jan.invoiceSourceId!);
    expect(inv.lines.map((l: Rec) => [l.name, Number(l.amount)])).toEqual([
      ["Monthly retainer", 500],
    ]);
    expect(Number(inv.amount)).toBe(500);
    // Hourly time is still pulled in as usual.
    time("te-1", "2027-02-10T10:00:00", 1);
    const [feb] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-28" });
    expect(Number(invoice(feb.invoiceSourceId!).amount)).toBe(600);
  });

  it("leaves out a flat-rate project without a price, bills the rest of the time and says why", async () => {
    const { t, deps, template, profile, invoice, time } = setup();
    flatProject(t, "p-logo", "Logo", null);
    // 1 h on the unpriced flat-rate project, 3 h on the hourly one ($100/h).
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId: "te-logo",
        projectSourceId: "p-logo",
        clientSourceId: "c-acme",
        duration: 3600,
        startedAt: "2027-01-05T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();
    time("te-web", "2027-01-06T10:00:00", 3);
    const tpl = template({ unbilled: { time: true, expenses: false } });
    const events: Array<[string, Rec]> = [];
    const [run] = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-01-31",
      recordEvent: (type, _source, payload) => events.push([type, payload]),
    });
    const inv = invoice(run.invoiceSourceId!);
    expect(Number(inv.amount)).toBe(300);
    expect(inv.v3Status).not.toBe("paid");
    expect(run.unbilledSkipped).toEqual([
      expect.stringMatching(/Time on "Logo" was left off: set a flat-rate price/),
    ]);
    expect(events.find(([type]) => type === "recurring.unbilled_skipped")?.[1]).toMatchObject({
      invoiceSourceId: run.invoiceSourceId,
      reasons: run.unbilledSkipped,
    });
    const te = (id: string) =>
      t.db.select().from(schema.timeEntries).where(eq(schema.timeEntries.sourceId, id)).get()!;
    expect(te("te-web").billed).toBeTruthy();
    expect(te("te-logo").billed).toBeFalsy();
  });
});

describe("a template whose lines bill time that's already billed (#313)", () => {
  it("bills the line without the old time link, so no issue date is skipped", async () => {
    const { t, deps, template, profile, invoice, time } = setup();
    time("te-1", "2027-01-10T10:00:00", 2);
    // Make Recurring on an invoice with imported time used to keep the time link on the template.
    const first = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: "c-acme",
        createDate: "2027-01-15",
        lines: [{ name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] }],
      }),
    );
    expect(first.sourceId).toBeTruthy();
    const tpl = template({
      nextDate: "2027-02-15",
      lines: [{ name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] }],
    });
    const [feb] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-15" });
    expect(Number(invoice(feb.invoiceSourceId!).amount)).toBe(200);
    expect(profile(tpl.sourceId).nextDate).toBe("2027-03-15");
  });

  it("tries a failed issue date again instead of skipping it", async () => {
    const { t, deps, template, profile } = setup();
    const tpl = template({
      nextDate: "2027-02-15",
      lines: [{ name: "Hosting", qty: 1, unitCost: 50 }],
    });
    // A stored line the invoice can't take (the same tax twice), so issuing throws.
    t.sqlite
      .prepare("UPDATE recurring_profiles SET lines_json = ? WHERE source_id = ?")
      .run(
        JSON.stringify([
          { name: "Hosting", qty: 1, unitCost: 50, taxName1: "GST", taxName2: "GST" },
        ]),
        tpl.sourceId,
      );
    await expect(runProfile(deps, profile(tpl.sourceId), { today: "2027-02-15" })).rejects.toThrow(
      /same tax twice/,
    );
    expect(profile(tpl.sourceId).nextDate).toBe("2027-02-15");
    expect(
      t.sqlite
        .prepare("SELECT COUNT(*) AS n FROM recurring_runs WHERE profile_source_id = ?")
        .get(tpl.sourceId),
    ).toEqual({ n: 0 });
    expect(any(profile(tpl.sourceId).rawJson).issue_error).toMatchObject({
      issueDate: "2027-02-15",
      failedOn: "2027-02-15",
    });
    // Not retried again today; tomorrow it is, or once the template is saved.
    expect(dueProfiles(t.db, "2027-02-15").map((p) => p.sourceId)).not.toContain(tpl.sourceId);
    expect(dueProfiles(t.db, "2027-02-16").map((p) => p.sourceId)).toContain(tpl.sourceId);
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, {
      lines: [{ name: "Hosting", qty: 1, unitCost: 50 }],
    });
    expect(dueProfiles(t.db, "2027-02-15").map((p) => p.sourceId)).toContain(tpl.sourceId);
    const [run] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-15" });
    expect(run.issueDate).toBe("2027-02-15");
    expect(run.invoiceSourceId).toBeTruthy();
    expect(any(profile(tpl.sourceId).rawJson).issue_error).toBeUndefined();
  });
});

describe("the template's own recipients and email", () => {
  it("emails each invoice to the template's To and Cc with its subject and message", async () => {
    const { deps, template, profile, sends } = setup();
    const tpl = template({
      sendEmail: true,
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
      email: {
        to: "billing@example.com, jane@example.com",
        cc: "accounts@example.com",
        subject: "Hosting for ::month:: ({{invoice_number}})",
        message: "Hi, here is your ::month:: invoice.",
      },
    });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    expect(sends).toHaveLength(1);
    expect(sends[0].to).toEqual(["billing@example.com", "jane@example.com"]);
    expect(sends[0].cc).toEqual(["accounts@example.com"]);
    expect(sends[0].subject).toMatch(/^Hosting for January \(\d+\)$/);
    expect(sends[0].text).toContain("Hi, here is your January invoice.");
  });

  it("uses the client's email and the invoice email template when the template sets none", async () => {
    const { deps, template, profile, sends } = setup();
    const tpl = template({ sendEmail: true, lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    expect(sends[0].to).toEqual(["ap@example.com"]);
    expect(templateEmail({}, "2027-01-31", "en-US")).toEqual({
      toEmail: undefined,
      ccEmail: undefined,
      subject: undefined,
      body: undefined,
    });
  });

  it("refuses an address that isn't an email", () => {
    const { template } = setup();
    expect(() => template({ email: { to: "not-an-email" } })).toThrow(/isn't an email address/);
  });
});

describe("invoices from a template, and archive / delete / restore", () => {
  it("lists which template made each invoice, older invoices included", async () => {
    const { deps, template, profile, invoice, t } = setup();
    const tpl = template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
    const [run] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const id = run.invoiceSourceId!;
    expect(invoice(id).recurringProfileSourceId).toBe(tpl.sourceId);
    expect(invoice(id).rawJson.recurring_profile_source_id).toBe(tpl.sourceId);
    // An invoice made before the id was stored on invoices: found through recurring_runs.
    t.sqlite
      .prepare(
        "UPDATE invoices SET raw_json = json_remove(raw_json, '$.recurring_profile_source_id')",
      )
      .run();
    expect(invoice(id).recurringProfileSourceId).toBe(tpl.sourceId);
    const other = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: "c-acme",
        lines: [{ name: "One-off", qty: 1, unitCost: 5 }],
      }),
    );
    expect(invoice(other.sourceId).recurringProfileSourceId).toBeNull();
  });

  it("archives, deletes and restores a template; archived ones still bill, deleted ones don't", () => {
    const { t, template } = setup();
    const tpl = template({
      status: "active",
      nextDate: "2027-01-01",
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    });
    const listed = (opts: Rec = {}) =>
      listResources(t.db, "recurringProfiles", undefined, opts).map((r: Rec) => r.sourceId);
    const due = () => dueProfiles(t.db, "2027-01-02").map((p) => p.sourceId);

    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { visibilityState: 2 });
    expect(listed()).not.toContain(tpl.sourceId);
    expect(listed({ visibilityState: "archived" })).toContain(tpl.sourceId);
    expect(due()).toContain(tpl.sourceId);

    deleteTypedResource(t.db, "recurringProfiles", tpl.sourceId);
    expect(listed({ visibilityState: "deleted" })).toContain(tpl.sourceId);
    expect(due()).not.toContain(tpl.sourceId);

    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { visibilityState: 0 });
    expect(listed()).toContain(tpl.sourceId);
    expect(due()).toContain(tpl.sourceId);
  });
});
