/**
 * Three-decimal currencies on templates, rates and project totals (#491): a KWD business's recurring
 * templates, retainers, checkout links, item, service, task and project rates, and project billed
 * totals keep the fils instead of rounding to 2 decimals. Fictional data only.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { loadTaxRules } from "./account-mapping";
import { createTypedResource, updateTypedResource } from "./resources";
import { loadExpenseTaxSplit } from "./tax-lines";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;

async function kwdBusiness() {
  t = createTestApp();
  const r = await t.request("POST", "/api/setup", {
    business: { ...TEST_BUSINESS, country: "KW", currency: "KWD" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBe(200);
  const client = any(
    createTypedResource(t.db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: "KWD",
    }),
  );
  return { db: t.db, clientId: client.sourceId as string };
}

describe("three-decimal currencies keep fils on templates and rates (#491)", () => {
  it("a recurring template's total and discount", async () => {
    const { db, clientId } = await kwdBusiness();
    const p = any(
      createTypedResource(db, "recurringProfiles", {
        clientSourceId: clientId,
        currencyCode: "KWD",
        frequency: "m",
        nextDate: "2099-01-01",
        discountValue: 10,
        lines: [{ name: "Hosting", qty: 1, unitCost: "10.005" }],
      }),
    );
    const row = db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, p.sourceId))
      .get()!;
    // 10.005 less 10% (1.001 rounded half-up from 1.0005) = 9.004.
    expect(row.amount).toBe("9.004");
    expect(Math.abs(Number(row.discountTotal))).toBe(1.001);
  });

  it("a retainer's fee and excess rate, on create and update", async () => {
    const { db, clientId } = await kwdBusiness();
    const r = any(
      createTypedResource(db, "retainers", {
        clientSourceId: clientId,
        title: "Support",
        amount: "250.125",
        excessRate: "15.555",
        currencyCode: "KWD",
      }),
    );
    let row = db
      .select()
      .from(schema.retainers)
      .where(eq(schema.retainers.sourceId, r.sourceId))
      .get()!;
    expect(row.amount).toBe("250.125");
    expect(row.rateAmount).toBe("15.555");
    updateTypedResource(db, "retainers", r.sourceId, { amount: "300.375", excessRate: "20.005" });
    row = db
      .select()
      .from(schema.retainers)
      .where(eq(schema.retainers.sourceId, r.sourceId))
      .get()!;
    expect(row.amount).toBe("300.375");
    expect(row.rateAmount).toBe("20.005");
  });

  it("a checkout link's amount, on create and update", async () => {
    const { db } = await kwdBusiness();
    const l = any(createTypedResource(db, "checkoutLinks", { name: "Consult", amount: "12.345" }));
    let row = db
      .select()
      .from(schema.checkoutLinks)
      .where(eq(schema.checkoutLinks.sourceId, l.sourceId))
      .get()!;
    expect(row.amount).toBe("12.345");
    expect(row.currencyCode).toBe("KWD");
    updateTypedResource(db, "checkoutLinks", l.sourceId, { amount: "7.005" });
    row = db
      .select()
      .from(schema.checkoutLinks)
      .where(eq(schema.checkoutLinks.sourceId, l.sourceId))
      .get()!;
    expect(row.amount).toBe("7.005");
  });

  it("item, service, task and project rates", async () => {
    const { db, clientId } = await kwdBusiness();
    const item = any(createTypedResource(db, "items", { name: "Widget", unitCost: "3.125" }));
    let itemRow = db
      .select()
      .from(schema.items)
      .where(eq(schema.items.sourceId, item.sourceId))
      .get()!;
    expect(itemRow.unitCostAmount).toBe("3.125");
    updateTypedResource(db, "items", item.sourceId, { unitCost: "4.375" });
    itemRow = db.select().from(schema.items).where(eq(schema.items.sourceId, item.sourceId)).get()!;
    expect(itemRow.unitCostAmount).toBe("4.375");

    const svc = any(createTypedResource(db, "services", { name: "Design", rate: "20.125" }));
    const rate = () =>
      db
        .select()
        .from(schema.serviceRates)
        .where(eq(schema.serviceRates.serviceSourceId, svc.sourceId))
        .get()!.amount;
    expect(rate()).toBe("20.125");
    updateTypedResource(db, "services", svc.sourceId, { rate: "22.505" });
    expect(rate()).toBe("22.505");

    const task = any(createTypedResource(db, "tasks", { name: "Review", rate: "9.995" }));
    const taskRate = () =>
      db.select().from(schema.tasks).where(eq(schema.tasks.sourceId, task.sourceId)).get()!
        .rateAmount;
    expect(taskRate()).toBe("9.995");
    updateTypedResource(db, "tasks", task.sourceId, { rate: "11.115" });
    expect(taskRate()).toBe("11.115");

    const proj = any(
      createTypedResource(db, "projects", {
        title: "Site",
        clientSourceId: clientId,
        projectType: "hourly_rate",
        rate: "12.345",
        fixedPrice: "500.125",
      }),
    );
    const projRow = () =>
      db.select().from(schema.projects).where(eq(schema.projects.sourceId, proj.sourceId)).get()!;
    expect(projRow().rateAmount).toBe("12.345");
    expect(projRow().fixedPriceAmount).toBe("500.125");
    updateTypedResource(db, "projects", proj.sourceId, { rate: "13.335", fixedPrice: "600.005" });
    expect(projRow().rateAmount).toBe("13.335");
    expect(projRow().fixedPriceAmount).toBe("600.005");
  });

  it("a flat-rate project's billed total", async () => {
    const { db, clientId } = await kwdBusiness();
    const proj = any(
      createTypedResource(db, "projects", {
        title: "Flat site",
        clientSourceId: clientId,
        projectType: "fixed_price",
        fixedPrice: "100.125",
      }),
    );
    const r = await t!.request(
      "POST",
      `/api/resources/projects/${proj.sourceId}/actions/generate_invoice`,
      { currencyCode: "KWD" },
    );
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const row = db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, proj.sourceId))
      .get()!;
    expect(row.billedAmount).toBe("100.125");
  });

  it("an old imported expense with no currency splits its tax in the base currency", async () => {
    const { db } = await kwdBusiness();
    const e = any(
      createTypedResource(db, "expenses", {
        vendor: "Paper Co",
        amount: "3.465",
        date: "2026-03-11",
        currencyCode: "KWD",
        taxName1: "VAT",
        taxPercent1: 5,
        taxAmount1: "0.165",
      }),
    );
    // As an old import: neither the expense nor its tax row says its currency.
    db.update(schema.expenses)
      .set({ currencyCode: null })
      .where(eq(schema.expenses.sourceId, e.sourceId))
      .run();
    db.update(schema.expenseTaxes)
      .set({ currencyCode: null })
      .where(eq(schema.expenseTaxes.expenseSourceId, e.sourceId))
      .run();
    const split = loadExpenseTaxSplit(db, loadTaxRules(db, true)).get(e.sourceId)!;
    expect(split.recoverableMinor + split.nonRecoverableMinor).toBe(165);
  });
});
