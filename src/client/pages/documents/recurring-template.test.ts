import { describe, expect, it } from "vite-plus/test";
import {
  frequencyCode,
  pastNextDateProblem,
  templateBody,
  templateSettingsFrom,
  templateSettingsProblem,
} from "./recurring-template";
import { frequencyLabel, scheduleFromCode, scheduleProblem } from "../recurring-schedule";

describe("recurring template settings (#244)", () => {
  it("reads a stored template, including custom frequencies and FreshBooks labels", () => {
    const s = templateSettingsFrom(
      {
        frequency: "3w",
        nextDate: "2027-02-01",
        occurrences: 2,
        totalOccurrences: 6,
        sendEmail: false,
        includePdf: false,
        autoBill: true,
        status: "Paused",
        rawJson: { due_offset_days: 15 },
      },
      "2027-01-01",
    );
    expect(s.schedule).toMatchObject({
      preset: "custom",
      customCount: "3",
      customUnit: "w",
      nextDate: "2027-02-01",
      howMany: "count",
      count: "4",
    });
    expect(s).toMatchObject({
      sendEmail: false,
      includePdf: false,
      autoBill: true,
      dueOffsetDays: "15",
      status: "Paused",
    });
    expect(templateSettingsFrom({ frequency: "Quarterly" }, "2027-01-01").schedule).toMatchObject({
      preset: "custom",
      customCount: "3",
      customUnit: "m",
    });
    expect(frequencyCode("Monthly")).toBe("m");
    expect(frequencyLabel("10d")).toBe("Every 10 days");
  });

  it("defaults a new template to monthly, emailed, due in 30 days, starting today", () => {
    expect(templateSettingsFrom(null, "2027-01-01")).toMatchObject({
      schedule: { preset: "m", nextDate: "2027-01-01", howMany: "infinite" },
      sendEmail: true,
      includePdf: true,
      autoBill: false,
      dueOffsetDays: "30",
      status: "Active",
    });
    expect(scheduleFromCode("y", null, "2027-01-01").preset).toBe("y");
    expect(scheduleProblem({ ...scheduleFromCode("m", "", "x"), nextDate: "" }, "invoice")).toBe(
      "Choose the next issue date.",
    );
  });

  it("turns the editor's invoice body into a template body", () => {
    const settings = templateSettingsFrom(null, "2027-01-01");
    settings.schedule = {
      ...settings.schedule,
      preset: "custom",
      customCount: "10",
      customUnit: "d",
    };
    settings.schedule.howMany = "count";
    settings.schedule.count = "3";
    settings.autoBill = true;
    const invoiceBody = {
      clientSourceId: "7",
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
      discountPercent: 10,
      notes: "Thanks",
      terms: "Net 15",
      poNumber: "PO-1",
      currencyCode: "EUR",
      invoiceNumber: "0000042",
      dueDate: "2027-01-31",
      depositAmount: 50,
      paymentSchedule: null,
      lateFee: null,
      status: "draft",
      onlinePaymentsEnabled: false,
    };
    const body = templateBody(invoiceBody, settings, { createDate: "2026-12-01", isNew: true });
    expect(body).toMatchObject({
      clientSourceId: "7",
      lines: invoiceBody.lines,
      discountPercent: 10,
      notes: "Thanks",
      terms: "Net 15",
      poNumber: "PO-1",
      currencyCode: "EUR",
      createDate: "2026-12-01",
      frequency: "10d",
      nextDate: "2027-01-01",
      totalOccurrences: 3,
      sendEmail: true,
      includePdf: true,
      // No online payments, so no AutoPay.
      autoBill: false,
      onlinePaymentsEnabled: false,
      dueOffsetDays: 30,
      status: "Active",
    });
    for (const k of ["invoiceNumber", "dueDate", "depositAmount", "paymentSchedule", "lateFee"])
      expect(body).not.toHaveProperty(k);
    // An existing template keeps its status setting and counts what it has made.
    const edited = templateBody(
      invoiceBody,
      { ...settings, status: "Paused" },
      { createDate: "2026-12-01", isNew: false, occurrences: 2 },
    );
    expect(edited).toMatchObject({ status: "Paused", totalOccurrences: 5 });
  });
});

describe("recurring template unbilled line and email (#244)", () => {
  it("reads and writes the unbilled line and the template's email", () => {
    const s = templateSettingsFrom(
      {
        rawJson: {
          unbilled: { time: true, expenses: false, format: "grouped" },
          email: { to: "jane@example.com", cc: "", subject: "Hosting ::month::", message: "Hi" },
        },
      },
      "2027-01-01",
    );
    expect(s.unbilled).toEqual({ time: true, expenses: false, format: "grouped" });
    expect(s.email).toEqual({
      to: "jane@example.com",
      cc: "",
      subject: "Hosting ::month::",
      message: "Hi",
    });
    const body = templateBody({ email: "client@example.com" }, s, {
      createDate: "2027-01-01",
      isNew: false,
    });
    // The editor's client email field never reaches the template's email settings.
    expect(body.email).toEqual({
      to: "jane@example.com",
      cc: "",
      subject: "Hosting ::month::",
      message: "Hi",
    });
    expect(body.unbilled).toEqual({ time: true, expenses: false, format: "grouped" });
    const off = templateBody({}, templateSettingsFrom(null, "2027-01-01"), {
      createDate: "2027-01-01",
      isNew: true,
    });
    expect(off.unbilled).toBeNull();
  });

  // R3-Sales QA: a past date billed every missed period at once; "-5" days was saved as 5.
  it("refuses a new or changed next issue date in the past, as FreshBooks does", () => {
    expect(pastNextDateProblem("2026-12-01", "2026-12-18")).toMatch(/can't be in the past/);
    expect(pastNextDateProblem("2026-12-18", "2026-12-18")).toBeNull();
    expect(pastNextDateProblem("2027-01-01", "2026-12-18")).toBeNull();
    // An existing template keeps the past date it already has (the schedule catches it up).
    expect(pastNextDateProblem("2026-12-01", "2026-12-18", "2026-12-01")).toBeNull();
    expect(pastNextDateProblem("2026-11-01", "2026-12-18", "2026-12-01")).toMatch(/past/);
  });

  it("refuses payment terms that aren't 0 to 365 days", () => {
    const base = templateSettingsFrom(null, "2027-01-01");
    for (const bad of ["-5", "1.5", "", "366", "abc"])
      expect(templateSettingsProblem({ ...base, dueOffsetDays: bad })).toMatch(/0 to 365/);
    for (const ok of ["0", "30", "365"])
      expect(templateSettingsProblem({ ...base, dueOffsetDays: ok })).toBeNull();
  });

  // #313 (reported by tommyent): Make Recurring kept imported time, so later issue dates failed.
  it("leaves imported unbilled time and expenses off a template and turns its unbilled line on", () => {
    const body = templateBody(
      {
        description: "Hosting",
        lines: [
          { name: "Hosting", qty: 1, unitCost: 50, modernTimeEntries: [], expenseSourceId: null },
          { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
          { name: "Fonts", qty: 1, unitCost: 40, modernTimeEntries: [], expenseSourceId: "e-1" },
        ],
      },
      templateSettingsFrom(null, "2027-01-01"),
      { createDate: "2027-01-01", isNew: true },
    );
    expect(body.lines).toEqual([{ name: "Hosting", qty: 1, unitCost: 50 }]);
    expect(body.unbilled).toEqual({ time: true, expenses: true, format: "detailed" });
  });

  it("keeps a saved template's description, and the count left on a completed one (#313)", () => {
    const settings = templateSettingsFrom(
      { frequency: "m", nextDate: null, occurrences: 2, totalOccurrences: 2 },
      "2027-01-01",
    );
    expect(settings.schedule.count).toBe("0");
    expect(scheduleProblem(settings.schedule, "invoice", 2)).toBeNull();
    expect(scheduleProblem({ ...settings.schedule, count: "0" }, "invoice", 0)).toMatch(
      /1 and 1000/,
    );
    const body = templateBody({ description: "Managed hosting, ::month::", lines: [] }, settings, {
      createDate: "2027-01-01",
      occurrences: 2,
      isNew: false,
      description: "Hosting for ::month::",
    });
    expect(body).toMatchObject({ description: "Hosting for ::month::", totalOccurrences: 2 });
  });

  it("reads every frequency the server accepts", () => {
    for (const [stored, code] of [
      ["biweekly", "2w"],
      ["daily", "d"],
      ["semi-annually", "6m"],
      ["2 w", "2w"],
      ["1m", "m"],
      ["Every 2 years", "2y"],
      ["", "m"],
    ])
      expect(frequencyCode(stored)).toBe(code);
  });
});
