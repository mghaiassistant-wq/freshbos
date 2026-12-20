// R5 test round (import-other, bug 9): a client with no name or email showed as "—" in Accounts
// Aging, and Accounts Payable Aging had no summary cards. Fictional data only.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  const r = await app.request("POST", "/api/setup", {
    business: { name: "Acme Inc.", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBeLessThan(300);
});
afterEach(() => app.close());

it("names a client with no name or email by its id in Accounts Aging", async () => {
  const client = await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." });
  const id = client.json.data.sourceId as string;
  const inv = await app.request("POST", "/api/resources/invoices", {
    clientSourceId: id,
    createDate: "2026-03-01",
    lines: [{ name: "Design work", qty: 1, unitCost: 100 }],
  });
  expect(inv.status).toBe(201);
  const sent = await app.request(
    "POST",
    `/api/resources/invoices/${inv.json.data.sourceId}/actions/mark_sent`,
  );
  expect(sent.status).toBeLessThan(300);
  // As FreshBooks allows: a client with no organization, person or email.
  app.sqlite
    .prepare(
      "UPDATE clients SET organization = NULL, first_name = NULL, last_name = NULL, email = NULL WHERE source_id = ?",
    )
    .run(id);
  app.sqlite
    .prepare("UPDATE invoices SET organization = NULL, first_name = NULL, last_name = NULL")
    .run();
  const aging = runReport(app.db, "accounts-aging", { asOf: "2026-12-31", currency: "USD" });
  expect(aging.rows.map((r) => r.label)).toContain(`Client ${id}`);
});

it("gives Accounts Payable Aging the same summary cards as Accounts Aging", () => {
  const ap = runReport(app.db, "accounts-payable-aging", { asOf: "2026-12-31", currency: "USD" });
  const ar = runReport(app.db, "accounts-aging", { asOf: "2026-12-31", currency: "USD" });
  expect(ap.summaryCards?.map((c) => c.label)).toEqual(ar.summaryCards?.map((c) => c.label));
});
