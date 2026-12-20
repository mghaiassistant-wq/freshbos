import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource, getResource, updateTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp } from "../test-utils";
import {
  addMonths,
  dueProfiles,
  fillDatePlaceholders,
  generateNow,
  nextIssueDate,
  parseFrequency,
  recurringPendingAt,
  runProfile,
  runRecurringStep,
} from "./recurring";
import type { LockedSkip } from "./locked-skips";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

const any = (v: unknown) => v as Record<string, any>;

function setup(opts: { email?: boolean } = {}) {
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
  const sends: Array<{ to: string[]; subject: string }> = [];
  if (opts.email) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sends.push({ to: m.to, subject: m.subject });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }
  const client = any(
    createTypedResource(t.db, "clients", { organization: "Globex", email: "ap@example.com" }),
  );
  // A past next date can't be saved on an Active template (the API refuses it), so a template that
  // fell behind (the Worker was down on its issue date) is made with a later date and moved back.
  const template = (body: Record<string, unknown>) => {
    const { nextDate } = body;
    const past = typeof nextDate === "string" && nextDate < new Date().toISOString().slice(0, 10);
    const tpl = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        lines: [{ name: "Retainer for ::month:: ::year::", qty: 1, unitCost: 1500 }],
        ...body,
        ...(past ? { nextDate: "2999-01-01" } : {}),
      }),
    );
    if (past)
      t.db
        .update(schema.recurringProfiles)
        .set({ nextDate })
        .where(eq(schema.recurringProfiles.sourceId, tpl.sourceId))
        .run();
    return tpl;
  };
  const deps = { db: t.db, sqlite: t.sqlite };
  const invoices = () =>
    t.db
      .select()
      .from(schema.invoices)
      .all()
      .filter((i) => (i.visibilityState ?? 0) === 0);
  const profile = (id: string) =>
    t.db
      .select()
      .from(schema.recurringProfiles)
      .all()
      .find((p) => p.sourceId === id)!;
  return { t, deps, client, template, invoices, profile, sends };
}

describe("schedule math", () => {
  it("parses FreshBooks frequencies", () => {
    expect(parseFrequency("m")).toEqual({ count: 1, unit: "m" });
    expect(parseFrequency("2w")).toEqual({ count: 2, unit: "w" });
    expect(parseFrequency("3M")).toEqual({ count: 3, unit: "m" });
    expect(parseFrequency("Quarterly")).toEqual({ count: 3, unit: "m" });
    expect(parseFrequency("once in a blue moon")).toBeNull();
    expect(parseFrequency("0m")).toBeNull();
  });

  it("keeps the template's day of the month and clamps short months", () => {
    expect(nextIssueDate("2027-01-31", "m", 31)).toBe("2027-02-28");
    expect(nextIssueDate("2027-02-28", "m", 31)).toBe("2027-03-31");
    expect(nextIssueDate("2028-01-31", "m", 31)).toBe("2028-02-29");
    expect(nextIssueDate("2027-03-15", "3m")).toBe("2027-06-15");
    expect(nextIssueDate("2027-12-20", "2w")).toBe("2028-01-03");
    expect(nextIssueDate("2028-02-29", "y", 29)).toBe("2029-02-28");
    expect(addMonths("2027-11-30", 3)).toBe("2028-02-29");
  });

  it("fills FreshBooks date placeholders from the issue date", () => {
    const text =
      "Hosting ::month:: ::year:: (renews ::month+1::, next year ::year+1::, day ::day::)";
    expect(fillDatePlaceholders(text, "2027-12-05")).toBe(
      "Hosting December 2027 (renews January, next year 2028, day 5)",
    );
    expect(fillDatePlaceholders("::month-1::", "2027-01-10")).toBe("December");
    expect(fillDatePlaceholders("no placeholders", "2027-01-10")).toBe("no placeholders");
  });

  it("fills ::quarter:: as Q1-Q4, with offsets that wrap around the year", () => {
    expect(fillDatePlaceholders("Support for ::quarter:: ::year::", "2027-06-01")).toBe(
      "Support for Q2 2027",
    );
    expect(fillDatePlaceholders("::quarter-1::", "2027-06-01")).toBe("Q1");
    expect(fillDatePlaceholders("::quarter-1::", "2027-02-01")).toBe("Q4");
    expect(fillDatePlaceholders("::quarter+1::", "2027-12-31")).toBe("Q1");
    expect(fillDatePlaceholders("::QUARTER+6::", "2027-01-01")).toBe("Q3");
    expect(fillDatePlaceholders("::quarter::", "2027-10-01")).toBe("Q4");
  });
});

describe("issuing recurring invoices", () => {
  it("issues a due template's invoice with filled-in lines, then moves the date on", async () => {
    const { deps, template, invoices, profile, client } = setup();
    const tpl = template({ nextDate: "2027-01-31", notes: "Thanks for ::month::" });
    const results = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    expect(results).toHaveLength(1);
    const [inv] = invoices();
    const full = any(getResource(deps.db, "invoices", inv.sourceId));
    expect(full).toMatchObject({
      clientSourceId: client.sourceId,
      createDate: "2027-01-31",
      dueDate: "2027-03-02",
      amount: "1500.00",
      notes: "Thanks for January",
    });
    expect(full.lines[0].name).toBe("Retainer for January 2027");
    expect(full.displayStatus ?? full.status).toMatch(/draft/i);
    expect(profile(tpl.sourceId)).toMatchObject({ nextDate: "2027-02-28", occurrences: 1 });
  });

  it("fills placeholders in the PO number, and month names in the client's language (R3-Sales)", async () => {
    const { t, deps, template, invoices, profile } = setup();
    const french = any(
      createTypedResource(t.db, "clients", {
        organization: "Acme SARL",
        email: "jean@example.com",
        language: "fr",
      }),
    );
    const tpl = template({
      clientSourceId: french.sourceId,
      nextDate: "2027-12-05",
      poNumber: "PO-::quarter::-::year::",
      notes: "Période ::month:: ::year::",
    });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-12-05" });
    const [inv] = invoices();
    expect(inv.poNumber).toBe("PO-Q4-2027");
    expect(inv.notes).toBe("Période décembre 2027");
  });

  it("keeps the template's fixed discount on the invoices it issues", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2027-01-31", discountTotal: 100 });
    expect(tpl.amount).toBe("1400.00");
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const [inv] = invoices();
    expect([inv.amount, inv.discountTotal]).toEqual(["1400.00", "-100.00"]);
  });

  it("never issues the same date twice, even when run again", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2027-01-01" });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-01" });
    // Simulate a retried alarm that still sees the old next date.
    const stale = { ...profile(tpl.sourceId), nextDate: "2027-01-01" };
    const again = await runProfile(deps, stale, { today: "2027-01-01" });
    expect(again[0].skipped).toBe("already-issued");
    expect(invoices()).toHaveLength(1);
  });

  it("emails the invoice when the template sends automatically", async () => {
    const { deps, template, invoices, profile, sends } = setup({ email: true });
    const tpl = template({ nextDate: "2027-01-01", sendEmail: true });
    const [r] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-01" });
    expect(r.sent).toBe(true);
    expect(sends).toHaveLength(1);
    expect(sends[0].to).toEqual(["ap@example.com"]);
    expect(invoices()[0].displayStatus).toBe("sent");
  });

  it("leaves a draft when it was meant to be emailed but email isn't set up", async () => {
    const { deps, template, invoices, profile } = setup();
    const events: string[] = [];
    const tpl = template({ nextDate: "2027-01-01", sendEmail: true });
    const [r] = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-01-01",
      recordEvent: (type) => void events.push(type),
    });
    expect(r.sent).toBe(false);
    expect(r.sendError).toMatch(/not configured/i);
    expect(events).toContain("recurring.send_failed");
    expect(invoices()[0].displayStatus).toMatch(/draft/i);
  });

  it("records the invoice it issues in the audit trail, as the schedule (#171)", async () => {
    const { deps, template, profile } = setup();
    const events: Array<{ type: string; payload: Record<string, any> }> = [];
    const tpl = template({ nextDate: "2027-01-01" });
    const [r] = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-01-01",
      recordEvent: (type, _source, payload) => void events.push({ type, payload }),
    });
    const created = events.find((e) => e.type === "audit.invoices.create")!;
    expect(created.payload).toMatchObject({
      actor: "System (recurring)",
      sourceId: r!.invoiceSourceId,
      audit: { action: "create", resource: "invoices" },
    });
    expect(created.payload.audit.changes).toContainEqual(
      expect.objectContaining({ field: "createDate", from: null, to: "2027-01-01" }),
    );
  });

  it("catches up missed dates but only emails the most recent one", async () => {
    const { deps, template, invoices, profile, sends } = setup({ email: true });
    const tpl = template({ nextDate: "2027-01-15", sendEmail: true });
    const results = await runProfile(deps, profile(tpl.sourceId), { today: "2027-04-20" });
    expect(results.map((r) => r.issueDate)).toEqual([
      "2027-01-15",
      "2027-02-15",
      "2027-03-15",
      "2027-04-15",
    ]);
    expect(invoices()).toHaveLength(4);
    expect(sends).toHaveLength(1);
    expect(results.map((r) => r.sent)).toEqual([false, false, false, true]);
    expect(profile(tpl.sourceId).nextDate).toBe("2027-05-15");
  });

  it("skips missed dates in locked books instead of back-dating into them", async () => {
    const { t, deps, template, invoices, profile } = setup();
    writeSettingsSection(t.db, "accounting", { financialLockDate: "2027-02-28" });
    const tpl = template({ nextDate: "2027-01-15" });
    const lockedSkips: LockedSkip[] = [];
    const results = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-04-20",
      lockedSkips,
    });
    expect(results.map((r) => r.issueDate)).toEqual(["2027-03-15", "2027-04-15"]);
    expect(lockedSkips).toMatchObject([
      { kind: "recurring_invoice", sourceId: tpl.sourceId, dates: ["2027-01-15", "2027-02-15"] },
    ]);
    expect(invoices().map((i) => i.createDate)).toEqual(["2027-03-15", "2027-04-15"]);
    expect(profile(tpl.sourceId)).toMatchObject({ nextDate: "2027-05-15", occurrences: 2 });
  });

  it("stops after the template's number of invoices and marks it completed", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2027-01-01", totalOccurrences: 2 });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-06-01" });
    expect(invoices()).toHaveLength(2);
    expect(profile(tpl.sourceId)).toMatchObject({
      status: "completed",
      occurrences: 2,
      nextDate: null,
    });
    expect(dueProfiles(deps.db, "2027-12-31")).toHaveLength(0);
  });

  it("does nothing for templates without a next date (imported) or that are paused", async () => {
    const { deps, template, invoices, t } = setup();
    template({ nextDate: null });
    const paused = template({ nextDate: "2027-01-01" });
    t.db.update(schema.recurringProfiles).set({ nextDate: null }).run();
    t.db
      .update(schema.recurringProfiles)
      .set({ nextDate: "2027-01-01", status: "disabled" })
      .where(eq(schema.recurringProfiles.sourceId, paused.sourceId))
      .run();
    await runRecurringStep({ ...deps, recordEvent: () => {} });
    expect(invoices()).toHaveLength(0);
  });

  it("schedules the alarm for the next issue date, or now when something is due", () => {
    const { deps, template } = setup();
    expect(recurringPendingAt(deps.db)).toBeNull();
    template({ nextDate: "2999-01-01" });
    const at = recurringPendingAt(deps.db, Date.UTC(2026, 0, 1))!;
    expect(new Date(at).toISOString()).toBe("2999-01-01T06:00:00.000Z");
    template({ nextDate: "2000-01-01" });
    const now = Date.now();
    expect(recurringPendingAt(deps.db, now)).toBe(now + 2_000);
  });

  it("'Generate now' delivers the invoice as the template says, and stands in for today's run only", async () => {
    const { deps, template, invoices, profile, sends } = setup({ email: true });
    const today = new Date().toISOString().slice(0, 10);
    // Due today, emailed automatically, with AutoPay (Stripe is off here, so the charge is skipped).
    const due = template({ nextDate: today, sendEmail: true, autoBill: true });
    const r = await generateNow(deps, due.sourceId);
    expect(r.sent).toBe(true);
    expect(r.autoBill).toMatchObject({ status: "skipped", reason: "stripe-off" });
    expect(sends).toHaveLength(1);
    expect(invoices()[0].displayStatus).toBe("sent");
    // It was today's invoice: the schedule moves on, and the scheduler doesn't issue today again.
    expect(profile(due.sourceId).nextDate).not.toBe(today);
    expect(await runProfile(deps, profile(due.sourceId), { today })).toEqual([]);

    // A template with missed dates: today's invoice stands in for them, so the schedule moves past
    // today and the scheduler doesn't bill those periods again.
    const missed = template({ nextDate: "2000-01-01", sendEmail: false, totalOccurrences: 0 });
    await generateNow(deps, missed.sourceId);
    expect(profile(missed.sourceId).nextDate! > today).toBe(true);
    expect(profile(missed.sourceId).nextDate!.slice(8)).toBe("01");
  });

  // R3-Sales QA bug 1: a new template dated in the past billed three invoices and emailed twice.
  describe("a new template dated 18 days ago, every 10 days", () => {
    const day = (offset: number) => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + offset);
      return d.toISOString().slice(0, 10);
    };

    it("left to the scheduler: issues the two missed dates and emails only the latest", async () => {
      const { deps, template, invoices, profile, sends } = setup({ email: true });
      const tpl = template({ nextDate: day(-18), frequency: "10d", sendEmail: true });
      await runRecurringStep({ ...deps, recordEvent: () => {} });
      await runRecurringStep({ ...deps, recordEvent: () => {} });
      const issued = invoices().sort((a, b) => a.createDate!.localeCompare(b.createDate!));
      expect(issued.map((i) => [i.createDate, i.displayStatus])).toEqual([
        [day(-18), "draft"],
        [day(-8), "sent"],
      ]);
      expect(sends).toHaveLength(1);
      expect(profile(tpl.sourceId)).toMatchObject({ nextDate: day(2), occurrences: 2 });
    });

    it("with Generate Now right after saving (the old editor): one invoice today, one email", async () => {
      const { deps, template, invoices, profile, sends } = setup({ email: true });
      const tpl = template({ nextDate: day(-18), frequency: "10d", sendEmail: true });
      const r = await generateNow(deps, tpl.sourceId);
      expect(r.sent).toBe(true);
      await runRecurringStep({ ...deps, recordEvent: () => {} });
      await runRecurringStep({ ...deps, recordEvent: () => {} });
      expect(invoices().map((i) => [i.createDate, i.displayStatus])).toEqual([[day(0), "sent"]]);
      expect(sends).toHaveLength(1);
      // The schedule keeps its cadence from the start date (-18, -8, +2).
      expect(profile(tpl.sourceId)).toMatchObject({ nextDate: day(2), occurrences: 1 });
    });
  });

  it("'Generate now' leaves a draft for a template that doesn't email, and counts it", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2999-01-01", sendEmail: false });
    const r = await generateNow(deps, tpl.sourceId);
    expect(r.invoiceSourceId).toBeTruthy();
    expect(invoices()).toHaveLength(1);
    expect(profile(tpl.sourceId)).toMatchObject({ occurrences: 1, nextDate: "2999-01-01" });
    await expect(generateNow(deps, tpl.sourceId)).rejects.toThrow(/already issued/);
  });

  it("saves auto-bill when a template is edited", () => {
    const { t, template, profile } = setup();
    const tpl = template({ autoBill: true });
    expect(profile(tpl.sourceId).autoBill).toBe(true);
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { autoBill: false });
    expect(profile(tpl.sourceId).autoBill).toBe(false);
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { description: "Retainer" });
    expect(profile(tpl.sourceId).autoBill).toBe(false);
  });
});
