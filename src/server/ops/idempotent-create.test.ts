/**
 * Save clicked several times on a new document makes one record: the form sends one
 * clientRequestId per document, and the server answers repeats with the first record.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data;
  return { t, client };
}

const invoiceCount = async (app: NonNullable<typeof t>) =>
  ((await app.request("GET", "/api/resources/invoices")).json.data as unknown[]).length;

describe("idempotent creates", () => {
  it("makes one invoice from three Save clicks sent at once", async () => {
    const { t, client } = await setup();
    const body = {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      clientRequestId: "req-7f3c",
    };
    const results = await Promise.all([
      t.request("POST", "/api/resources/invoices", body),
      t.request("POST", "/api/resources/invoices", body),
      t.request("POST", "/api/resources/invoices", body),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const ids = new Set(results.map((r) => r.json.data.sourceId));
    expect(ids.size).toBe(1);
    expect(await invoiceCount(t)).toBe(1);
    // A later repeat (a retried request) gets the same invoice too.
    const again = await t.request("POST", "/api/resources/invoices", body);
    expect(again.json).toMatchObject({ replayed: true, data: { sourceId: [...ids][0] } });
    expect(await invoiceCount(t)).toBe(1);
    // The request id isn't stored on the invoice.
    expect(JSON.stringify(again.json.data)).not.toContain("req-7f3c");
  });

  it("creates again for another request id, or none", async () => {
    const { t, client } = await setup();
    const body = {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 5 }],
    };
    await t.request("POST", "/api/resources/invoices", { ...body, clientRequestId: "a" });
    await t.request("POST", "/api/resources/invoices", { ...body, clientRequestId: "b" });
    await t.request("POST", "/api/resources/invoices", body);
    await t.request("POST", "/api/resources/invoices", body);
    expect(await invoiceCount(t)).toBe(4);
  });

  it("lets a failed create be tried again with the same id", async () => {
    const { t, client } = await setup();
    const bad = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: "not a number" }],
      clientRequestId: "retry-1",
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const ok = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 5 }],
      clientRequestId: "retry-1",
    });
    expect(ok.status).toBe(201);
    expect(ok.json.replayed).toBeUndefined();
  });
});
