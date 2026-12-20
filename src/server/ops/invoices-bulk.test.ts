/**
 * POST /api/invoices/bulk: archive, restore or delete many invoices, counting what really changed,
 * and for "Select all N matching" matching the list again and refusing if it changed (QA R6 bugs
 * 1–3).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function books() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = (
    await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data;
  const made: Array<{ sourceId: string }> = [];
  for (let i = 0; i < 6; i += 1)
    made.push(
      (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          createDate: `2025-01-1${i}`,
          dueDate: "2999-12-31",
          status: i < 2 ? "draft" : "sent",
          description: `Bulk test ${i}`,
          lines: [{ name: "Work", qty: 1, unitCost: 100 + i }],
        })
      ).json.data,
    );
  return { app, made };
}

const bulk = (app: NonNullable<typeof t>, body: Record<string, unknown>) =>
  app.request("POST", "/api/invoices/bulk", body);
const total = async (app: NonNullable<typeof t>, qs: string) =>
  (await app.request("GET", `/api/invoices/list?${qs}`)).json.data.total;

describe("Bulk invoice archive, restore and delete", () => {
  it("restoring active invoices restores nothing and says so", async () => {
    const { app, made } = await books();
    const res = await bulk(app, { action: "restore", sourceIds: made.map((m) => m.sourceId) });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, done: 0, skipped: 6, failed: [] });

    await bulk(app, { action: "delete", sourceIds: [made[0].sourceId, made[1].sourceId] });
    expect(await total(app, "view=deleted")).toBe(2);
    // Restoring a mix: only the deleted ones count.
    const mixed = await bulk(app, {
      action: "restore",
      sourceIds: [made[0].sourceId, made[1].sourceId, made[2].sourceId],
    });
    expect(mixed.json).toMatchObject({ done: 2, skipped: 1 });
    expect(await total(app, "view=deleted")).toBe(0);
  });

  it("archives every matching invoice except the unticked ones", async () => {
    const { app, made } = await books();
    const res = await bulk(app, {
      action: "archive",
      allMatching: {
        filters: { q: "Bulk test", status: "sent" },
        total: 4,
        excluded: [made[5].sourceId],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ done: 3, skipped: 0 });
    expect(await total(app, "view=archived")).toBe(3);
    // The drafts (not matched) and the unticked one stay active.
    expect(await total(app, "view=active")).toBe(3);
  });

  it("refuses when the list no longer has the invoices that were selected", async () => {
    const { app, made } = await books();
    // Selected all 6 matching "Bulk test"; then one was deleted elsewhere.
    await app.request("DELETE", `/api/resources/invoices/${made[3].sourceId}`);
    const res = await bulk(app, {
      action: "archive",
      allMatching: { filters: { q: "Bulk test" }, total: 6, excluded: [] },
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/list changed/i);
    expect(await total(app, "view=archived")).toBe(0);
  });

  it("selects the deleted list's invoices in the deleted view", async () => {
    const { app, made } = await books();
    await bulk(app, { action: "delete", sourceIds: [made[0].sourceId, made[4].sourceId] });
    const all = (await app.request("GET", "/api/invoices/list?view=deleted&all=1")).json.data.rows;
    expect(all.map((r: { sourceId: string }) => r.sourceId).sort()).toEqual(
      [made[0].sourceId, made[4].sourceId].sort(),
    );
    const res = await bulk(app, {
      action: "restore",
      allMatching: { filters: { view: "deleted" }, total: 2, excluded: [] },
    });
    expect(res.json).toMatchObject({ done: 2, skipped: 0 });
    expect(await total(app, "view=active")).toBe(6);
  });

  it("reports invoices it couldn't delete", async () => {
    const { app, made } = await books();
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: made[2].sourceId,
      amount: 10,
      date: "2025-02-01",
      type: "Check",
    });
    const res = await bulk(app, {
      action: "delete",
      sourceIds: [made[2].sourceId, made[3].sourceId],
    });
    expect(res.status).toBe(200);
    expect(res.json.done).toBe(1);
    expect(res.json.failed).toHaveLength(1);
    expect(res.json.failed[0].sourceId).toBe(made[2].sourceId);
  });

  it("needs ids or a list", async () => {
    const { app } = await books();
    expect((await bulk(app, { action: "archive" })).status).toBe(400);
  });
});
