// Invoice management parity with FreshBooks (#245, reported by tommyent): bulk Print puts up to 50
// invoices on one printable page, and View Audit Log shows one invoice's changes only.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function newInvoice(app: NonNullable<typeof t>, name: string) {
  const client = await app.request("POST", "/api/resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  const res = await app.request("POST", "/api/resources/invoices", {
    clientSourceId: client.json.data.sourceId,
    createDate: "2026-03-01",
    lines: [{ name, qty: 1, unitCost: 100 }],
  });
  expect(res.status).toBe(201);
  return res.json.data as { sourceId: string; invoiceNumber: string };
}

describe("bulk Print", () => {
  it("puts each invoice on its own sheet of one printable page", async () => {
    const app = await setupOwner();
    const a = await newInvoice(app, "Design work");
    const b = await newInvoice(app, "Hosting plan");
    const res = await app.app.request(
      `https://books.example.com/api/invoices/print?ids=${a.sourceId},${b.sourceId}&print=1`,
      { headers: { Cookie: app.getCookie() } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    const html = await res.text();
    expect(html.match(/class="sheet /g)).toHaveLength(2);
    expect(html).toContain("Design work");
    expect(html).toContain("Hosting plan");
    expect(html).toContain('data-autoprint="1"');
  });

  it("refuses more than 50 invoices, and none", async () => {
    const app = await setupOwner();
    const ids = Array.from({ length: 51 }, (_, i) => String(i + 1)).join(",");
    const many = await app.app.request(`https://books.example.com/api/invoices/print?ids=${ids}`, {
      headers: { Cookie: app.getCookie() },
    });
    expect(many.status).toBe(400);
    const none = await app.app.request("https://books.example.com/api/invoices/print?ids=", {
      headers: { Cookie: app.getCookie() },
    });
    expect(none.status).toBe(400);
  });

  it("needs a session", async () => {
    const app = await setupOwner();
    const a = await newInvoice(app, "Design work");
    const res = await app.app.request(
      `https://books.example.com/api/invoices/print?ids=${a.sourceId}`,
    );
    expect(res.status).toBe(401);
  });
});

describe("View Audit Log", () => {
  it("shows only the chosen invoice's changes", async () => {
    const app = await setupOwner();
    const a = await newInvoice(app, "Design work");
    const b = await newInvoice(app, "Hosting plan");
    await app.request("PUT", `/api/resources/invoices/${a.sourceId}`, { notes: "Thanks!" });
    await app.request("PUT", `/api/resources/invoices/${b.sourceId}`, { notes: "Net 30" });
    const entities = (record?: string) =>
      runReport(app.db, "audit-log", { start: "2000-01-01", end: "2099-12-31", record }).rows.map(
        (r) => String(r.cells[1]),
      );
    const all = entities();
    expect(all.some((e) => e.includes(`Invoice #${a.sourceId}`))).toBe(true);
    expect(all.some((e) => e.includes(`Invoice #${b.sourceId}`))).toBe(true);
    const onlyA = entities(`invoices:${a.sourceId}`);
    expect(onlyA.length).toBeGreaterThan(0);
    expect(onlyA.every((e) => e.includes(`Invoice #${a.sourceId} `))).toBe(true);
  });
});
