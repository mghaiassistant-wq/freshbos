// R5 test round (import-other, bug 6): with no chart of accounts yet, the trial balance named the
// 6000 account "Expenses"; once the starter chart was seeded (opening the Chart of Accounts) the
// same report said "Operating Expenses". Account names must not change by themselves.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { DEFAULT_ROLE_ACCOUNTS } from "./repositories/account-mapping";
import { DEFAULT_CHART_OF_ACCOUNTS } from "./repositories/chart-of-accounts";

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

it("every role account the starter chart has is named and typed as in the chart", () => {
  for (const role of Object.values(DEFAULT_ROLE_ACCOUNTS)) {
    const seeded = DEFAULT_CHART_OF_ACCOUNTS.find((a) => a.number === role.accountNumber);
    if (seeded) expect([role.accountName, role.accountType]).toEqual([seeded.name, seeded.type]);
  }
});

it("the trial balance names accounts the same before and after the starter chart is seeded", async () => {
  const exp = await app.request("POST", "/api/resources/expenses", {
    vendor: "Example Supplies",
    amount: "40.00",
    date: "2026-03-10",
  });
  expect(exp.status, JSON.stringify(exp.json)).toBeLessThan(300);
  const labels = () =>
    runReport(app.db, "trial-balance", { asOf: "2026-12-31", currency: "USD" })
      .rows.map((r) => r.label)
      .filter(Boolean);
  const before = labels();
  expect(before.some((l) => l.startsWith("Operating Expenses (6000)"))).toBe(true);
  // Opening the Chart of Accounts seeds the starter chart.
  expect((await app.request("GET", "/api/resources/journalEntryAccounts")).status).toBe(200);
  expect(
    (app.sqlite.prepare("SELECT count(*) AS n FROM journal_entry_accounts").get() as { n: number })
      .n,
  ).toBeGreaterThan(0);
  expect(labels()).toEqual(before);
});
