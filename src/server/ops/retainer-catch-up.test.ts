/**
 * A retainer that starts in the past issues its started periods when it is saved, so the response
 * and the Retainers list show the real next invoice date at once (not after the alarm runs).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let clientId = "";
let today = "";

/** The first of the month `n` months from `date` (YYYY-MM-DD). */
function monthStart(date: string, n: number): string {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  clientId = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json
    .data.sourceId;
  today = businessToday(loadReportBusinessInfo(t.db));
});
afterAll(() => {
  configureEmailBinding(null);
  t.close();
});

const invoicesFor = async () =>
  ((await t.request("GET", "/api/resources/invoices?limit=500")).json.data as any[]).filter(
    (i) => i.clientSourceId === clientId,
  );

describe("creating a retainer that started earlier", () => {
  it("issues the started periods and returns the next invoice date", async () => {
    const start = monthStart(today, -1);
    const res = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: clientId,
      title: "Monthly support",
      startDate: start,
      frequency: "Monthly",
      monthlyHours: 5,
      excessRate: 120,
      amount: 1000,
    });
    expect(res.status).toBe(201);
    // Last month's and this month's periods are invoiced; the next one starts next month.
    const next = monthStart(today, 1);
    expect(res.json.data.nextIssueDate?.slice(0, 10)).toBe(next);
    expect(await invoicesFor()).toHaveLength(2);

    // The list the page refetches agrees.
    const list = (await t.request("GET", "/api/resources/retainers")).json.data as any[];
    const row = list.find((r) => r.sourceId === res.json.data.sourceId);
    expect(row.nextIssueDate?.slice(0, 10)).toBe(next);
  });

  it("leaves a retainer that starts later alone", async () => {
    const start = monthStart(today, 2);
    const res = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: clientId,
      title: "Future support",
      startDate: start,
      frequency: "Monthly",
      amount: 500,
    });
    expect(res.status).toBe(201);
    expect(res.json.data.nextIssueDate?.slice(0, 10)).toBe(start);
    expect(await invoicesFor()).toHaveLength(2);
  });

  it("a paused retainer that is resumed catches up when saved", async () => {
    const start = monthStart(today, -1);
    const created = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: clientId,
      title: "Paused support",
      startDate: start,
      frequency: "Monthly",
      amount: 300,
      status: "inactive",
    });
    expect(created.status).toBe(201);
    expect(created.json.data.nextIssueDate?.slice(0, 10)).toBe(start);
    expect(await invoicesFor()).toHaveLength(2);

    const resumed = await t.request(
      "PUT",
      `/api/resources/retainers/${created.json.data.sourceId}`,
      { status: "active" },
    );
    expect(resumed.status).toBe(200);
    expect(resumed.json.data.nextIssueDate?.slice(0, 10)).toBe(monthStart(today, 1));
    expect(await invoicesFor()).toHaveLength(4);
  });

  it("never emails as a side effect of saving: catch-up invoices stay drafts", async () => {
    const send = vi.fn(async () => ({ messageId: "<m1@example.com>" }));
    configureEmailBinding({ send });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    // A client with an email address, so an automatic send would go out.
    const emailClient = (
      await t.request("POST", "/api/resources/clients", {
        organization: "Globex Ltd.",
        email: "ap@example.com",
      })
    ).json.data.sourceId;
    const invoicesOf = async () =>
      ((await t.request("GET", "/api/resources/invoices?limit=500")).json.data as any[]).filter(
        (i) => i.clientSourceId === emailClient,
      );
    const res = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: emailClient,
      title: "Auto-send support",
      startDate: monthStart(today, -1),
      frequency: "Monthly",
      amount: 800,
      sendEmail: true,
    });
    expect(res.status).toBe(201);
    expect(res.json.data.nextIssueDate?.slice(0, 10)).toBe(monthStart(today, 1));
    const made = await invoicesOf();
    expect(made).toHaveLength(2);
    expect(made.every((i) => i.v3Status === "draft")).toBe(true);
    expect(send).not.toHaveBeenCalled();

    // Editing it (here: pausing and resuming) doesn't send either.
    const id = res.json.data.sourceId;
    await t.request("PUT", `/api/resources/retainers/${id}`, { status: "inactive" });
    await t.request("PUT", `/api/resources/retainers/${id}`, { status: "active" });
    expect(send).not.toHaveBeenCalled();
  });
});
