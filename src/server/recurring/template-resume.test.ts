/**
 * Resuming a paused recurring template, or restoring a deleted one, doesn't bill the dates it missed
 * (#325): it picks up at its first date on or after today, as a resumed recurring expense does (#321).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { addDays, addMonths, dueProfiles } from "./recurring";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Rec = Record<string, any>;

async function owner() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  const app = t;
  const today = businessToday(loadReportBusinessInfo(app.db));
  // A monthly template whose next date fell three months ago (the day after, three months back).
  const missed = addDays(addMonths(today, -3), 1);
  // An Active template can't be saved with a past date, so one that fell behind (the Worker was
  // down on its issue date) is made Paused and switched on in the database.
  const template = async (body: Rec) => {
    const res = await app.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      lines: [{ name: "Hosting", qty: 1, unitCost: 50 }],
      sendEmail: false,
      nextDate: missed,
      ...body,
      status: "Paused",
    });
    expect(res.status).toBe(201);
    const tpl = res.json.data as Rec;
    if (body.status && body.status !== "Paused")
      app.sqlite
        .prepare("UPDATE recurring_profiles SET status = ? WHERE source_id = ?")
        .run(body.status, tpl.sourceId);
    return tpl;
  };
  const get = async (id: string): Promise<Rec> =>
    (await app.request("GET", `/api/resources/recurringProfiles/${id}`)).json.data;
  const invoiceCount = () =>
    (app.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n;
  return { t: app, today, missed, template, get, invoiceCount };
}

describe("resuming or restoring a recurring template (#325)", () => {
  it("resumes a template paused for three months at its next date, issuing nothing", async () => {
    const { t, today, missed, template, get, invoiceCount } = await owner();
    const tpl = await template({ status: "Paused" });
    const res = await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      status: "Active",
    });
    expect(res.status).toBe(200);
    const expected = addMonths(missed, 3, Number(missed.slice(8, 10)));
    expect(res.json.data.nextDate).toBe(expected);
    expect(expected > today).toBe(true);
    expect((await get(tpl.sourceId)).rawJson.next_date).toBe(expected);
    expect(dueProfiles(t.db, today).map((p) => p.sourceId)).not.toContain(tpl.sourceId);
    expect(invoiceCount()).toBe(0);
  });

  it("restores a deleted template from today, by a save or the restore action", async () => {
    const { t, today, template, get } = await owner();
    for (const how of ["put", "action"]) {
      const tpl = await template({ status: "Active" });
      t.sqlite
        .prepare("UPDATE recurring_profiles SET visibility_state = 1 WHERE source_id = ?")
        .run(tpl.sourceId);
      const res =
        how === "put"
          ? await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
              visibilityState: 0,
            })
          : await t.request(
              "POST",
              `/api/resources/recurringProfiles/${tpl.sourceId}/actions/restore`,
              {},
            );
      expect(res.status, how).toBe(200);
      expect((await get(tpl.sourceId)).nextDate > today, how).toBe(true);
    }
  });

  it("skips a date already issued, so the reply says when the next invoice really is", async () => {
    const { t, today, template, invoiceCount } = await owner();
    // Weekly, and today's invoice went out before the template was paused.
    const tpl = await template({ status: "Paused", frequency: "w", nextDate: addDays(today, -7) });
    t.sqlite
      .prepare(
        "INSERT INTO recurring_runs (profile_source_id, issue_date, created_at) VALUES (?, ?, ?)",
      )
      .run(tpl.sourceId, today, new Date().toISOString());
    const res = await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      status: "Active",
    });
    expect(res.json.data.nextDate).toBe(addDays(today, 7));
    expect(invoiceCount()).toBe(0);
  });

  it("keeps the date of a run that failed, so it's issued on resume", async () => {
    const { t, missed, template, get } = await owner();
    const tpl = await template({ status: "Paused" });
    t.sqlite
      .prepare(
        "UPDATE recurring_profiles SET raw_json = json_set(raw_json, '$.issue_error', json(?)) WHERE source_id = ?",
      )
      .run(JSON.stringify({ issueDate: missed, failedOn: missed, message: "x" }), tpl.sourceId);
    await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      status: "Active",
    });
    expect((await get(tpl.sourceId)).nextDate).toBe(missed);
  });

  it("refuses a past next date on an Active template, from the API as from the editor", async () => {
    const { t, today, missed, template, get, invoiceCount } = await owner();
    const create = await t.request("POST", "/api/resources/recurringProfiles", {
      frequency: "m",
      lines: [{ name: "Hosting", qty: 1, unitCost: 50 }],
      nextDate: missed,
      status: "Active",
    });
    expect(create.status).toBe(400);
    expect(create.json.error).toMatch(/can't be in the past/);

    const tpl = await template({ status: "Paused", nextDate: addMonths(today, 1) });
    await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      status: "Active",
    });
    const res = await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      nextDate: missed,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/can't be in the past/);
    // Activating with a past date in the same save is refused too.
    await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      status: "Paused",
    });
    const both = await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
      status: "Active",
      nextDate: missed,
    });
    expect(both.status).toBe(400);
    expect((await get(tpl.sourceId)).nextDate).toBe(addMonths(today, 1));
    // Today is fine, and a paused template may hold any date (resuming moves it on).
    expect(
      (
        await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
          nextDate: missed,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, {
          status: "Active",
          nextDate: today,
        })
      ).status,
    ).toBe(200);
    expect(invoiceCount()).toBe(0);
  });

  it("leaves an active template's past date alone when it's saved", async () => {
    const { t, missed, template, get } = await owner();
    const tpl = await template({ status: "Active" });
    await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, { notes: "Hi" });
    expect((await get(tpl.sourceId)).nextDate).toBe(missed);
  });
});
