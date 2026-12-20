/**
 * #616 follow-up: what time and expenses are worth before they're invoiced (Generate Invoice's
 * preview, the unbilled summary, the dashboard's Unbilled Time, a project's unbilled expenses)
 * rounds as the invoice will: to the fils for KWD and the whole yen for JPY. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { expenseBilledAmount, unbilledExpenseLines } from "../../shared/project-expenses";
import { timeInvoiceLines } from "../../shared/time-invoice-lines";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { valueUnbilledTime } from "./time-rates";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function books() {
  t = createTestApp();
  const r = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(r.status).toBe(200);
  const db = t.db;
  for (const [sourceId, organization, currencyCode] of [
    ["c-kwd", "Acme Inc.", "KWD"],
    ["c-jpy", "Globex", "JPY"],
    ["c-flat", "Initech", "KWD"],
  ])
    db.insert(schema.clients).values({ sourceId, organization, currencyCode, rawJson: {} }).run();
  const project = (sourceId: string, v: Record<string, unknown>) =>
    db
      .insert(schema.projects)
      .values({ sourceId, title: sourceId, projectType: "hourly_rate", rawJson: {}, ...v })
      .run();
  project("p-kwd", {
    clientSourceId: "c-kwd",
    billingMethod: "project_rate",
    rateAmount: "10.100",
  });
  project("p-jpy", { clientSourceId: "c-jpy", billingMethod: "project_rate", rateAmount: "1001" });
  project("p-flat", {
    clientSourceId: "c-flat",
    projectType: "fixed_price",
    billingMethod: "flat_rate",
    fixedPriceAmount: "1000.125",
  });
  const time = (sourceId: string, projectSourceId: string) =>
    db
      .insert(schema.timeEntries)
      .values({
        sourceId,
        projectSourceId,
        // 1.25 h.
        duration: 4500,
        startedAt: "2026-12-01T10:00:00",
        localStartedAt: "2026-12-01T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();
  time("te-kwd", "p-kwd");
  time("te-jpy", "p-jpy");
  time("te-flat", "p-flat");
  return db;
}

describe("unbilled time and expenses round as their invoice will (#616)", () => {
  it("lays out time lines in the invoice currency's decimals", () => {
    const entry = (rate: number) => ({
      sourceId: "te",
      projectSourceId: null,
      projectTitle: "",
      groupKey: "",
      serviceName: "",
      rate,
      rateSource: "project",
      hours: 1.25,
      date: "2026-12-01",
      note: "",
    });
    expect(timeInvoiceLines("detailed", [entry(10.1)], "KWD")[0].amount).toBe(12.625);
    expect(timeInvoiceLines("simple", [entry(10.1)], "KWD")[0].amount).toBe(12.625);
    expect(timeInvoiceLines("detailed", [entry(1001)], "JPY")[0].amount).toBe(1251);
    expect(timeInvoiceLines("detailed", [entry(10.1)], "USD")[0].amount).toBe(12.63);
  });

  it("values unbilled time per currency: KWD 12.625, a flat KWD 1,000.125, ¥1,251", async () => {
    const db = await books();
    const { byProject } = valueUnbilledTime(db);
    expect(byProject.get("p-kwd")?.amount).toBe(12.625);
    expect(byProject.get("p-flat")?.amount).toBe(1000.125);
    expect(byProject.get("p-jpy")?.amount).toBe(1251);
  });

  it("previews Generate Invoice as the invoice bills it", async () => {
    await books();
    const preview = async (clientSourceId: string) => {
      const r = await t!.request(
        "POST",
        "/api/resources/timeEntries/all/actions/generate_invoice",
        { preview: true, clientSourceId },
      );
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      return r.json.preview ?? r.json.data?.preview ?? r.json.data;
    };
    const kwd = await preview("c-kwd");
    expect(kwd.lines.map((l: { amount: number }) => l.amount)).toEqual([12.625]);
    expect(kwd.total).toBe(12.625);
    const flat = await preview("c-flat");
    expect(flat.total).toBe(1000.125);
    const jpy = await preview("c-jpy");
    expect(jpy.total).toBe(1251);
  });

  it("bills a ¥1,001 expense with 15% markup as ¥1,151, its unit cost included", () => {
    const expense = { amount: "1001", markup_percent: 15, currency_code: "JPY", billable: 1 };
    expect(expenseBilledAmount(expense)).toBe(1151);
    const { lines } = unbilledExpenseLines([{ ...expense, source_id: "e1" }], "JPY");
    expect(lines[0]).toMatchObject({ qty: 1, unitCost: 1151 });
    expect(expenseBilledAmount({ amount: "10.005", markup_percent: 10 }, "KWD")).toBe(11.006);
    expect(expenseBilledAmount({ amount: "108.50", markup_percent: 15 }, "USD")).toBe(124.78);
  });
});
