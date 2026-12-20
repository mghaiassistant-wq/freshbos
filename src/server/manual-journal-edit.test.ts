// Editing a manual journal entry saves it in place: it keeps its number (FreshBooks does too), its
// ledger lines are replaced, the audit log records one update, and the lock date guards both the
// date it has and the date it would get.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { ensureDefaultChartOfAccounts } from "./repositories/chart-of-accounts";
import { appEvents, journalEntryDetails } from "../db/schema";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Example Trading", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  ensureDefaultChartOfAccounts(app.db, "USD");
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}

const entry = (date: string, amount: string) => ({
  name: "Equipment bought by the owner",
  userEnteredDate: date,
  currencyCode: "USD",
  description: "Laptop",
  lines: [
    { accountSourceId: "default-1500", debit: amount, credit: 0 },
    { accountSourceId: "default-3000", debit: 0, credit: amount },
  ],
});

const trialBalance = (asOf: string) =>
  runReport(app.db, "trial-balance", { currency: "USD", start: "2022-01-01", end: asOf, asOf });
const equipment = (asOf: string) =>
  Number(trialBalance(asOf).rows.find((r) => r.label.startsWith("Equipment ("))?.cells[1] ?? 0);

it("keeps the entry's number and replaces its ledger lines", async () => {
  const first = await api("POST", "resources/manualJournalEntries", entry("2022-03-31", "1200.00"));
  const second = await api("POST", "resources/manualJournalEntries", entry("2022-03-31", "50.00"));
  expect(equipment("2022-03-31")).toBe(1250);

  const updated = await api(
    "PUT",
    `resources/manualJournalEntries/${first.sourceId}`,
    entry("2022-03-30", "1100.00"),
  );
  expect(updated.sourceId).toBe(first.sourceId);
  expect(updated.userEnteredDate).toBe("2022-03-30");

  const list = await api("GET", "resources/manualJournalEntries");
  const ids = list.map((e: { sourceId: string }) => e.sourceId);
  expect(ids).toHaveLength(2);
  expect(ids).toEqual(expect.arrayContaining([first.sourceId, second.sourceId]));
  const lines = app.db
    .select()
    .from(journalEntryDetails)
    .all()
    .filter((d) => d.entryId === first.sourceId);
  expect(lines.map((d) => [d.userEnteredDate, d.debitAmount, d.creditAmount])).toEqual([
    ["2022-03-30", "1100.00", null],
    ["2022-03-30", null, "1100.00"],
  ]);
  expect(equipment("2022-03-31")).toBe(1150);

  const types = app.db
    .select()
    .from(appEvents)
    .all()
    .map((e) => e.type)
    .filter((t) => t.startsWith("manualJournalEntries."));
  expect(types).toEqual([
    "manualJournalEntries.create",
    "manualJournalEntries.create",
    "manualJournalEntries.update",
  ]);
});

it("an edit that leaves the lines out keeps them, and an unbalanced edit changes nothing", async () => {
  const je = await api("POST", "resources/manualJournalEntries", entry("2022-03-31", "1200.00"));
  await api("PUT", `resources/manualJournalEntries/${je.sourceId}`, { name: "Owner's laptop" });
  expect(equipment("2022-03-31")).toBe(1200);
  const r = await app.request("PUT", `/api/resources/manualJournalEntries/${je.sourceId}`, {
    lines: [
      { accountSourceId: "default-1500", debit: "10.00", credit: 0 },
      { accountSourceId: "default-3000", debit: 0, credit: "9.00" },
    ],
  });
  expect(r.status).toBe(400);
  expect(equipment("2022-03-31")).toBe(1200);
});

it("the lock date guards the entry's current date and the date it would move to", async () => {
  const locked = await api("POST", "resources/manualJournalEntries", entry("2022-03-31", "100.00"));
  const open = await api("POST", "resources/manualJournalEntries", entry("2022-05-02", "100.00"));
  await api("PUT", "settings/accounting", { financialLockDate: "2022-04-30" });

  const editLocked = await app.request(
    "PUT",
    `/api/resources/manualJournalEntries/${locked.sourceId}`,
    entry("2022-05-10", "200.00"),
  );
  expect(editLocked.status).toBe(409);
  const moveIn = await app.request(
    "PUT",
    `/api/resources/manualJournalEntries/${open.sourceId}`,
    entry("2022-04-15", "100.00"),
  );
  expect(moveIn.status).toBe(409);
  expect(equipment("2022-12-31")).toBe(200);

  await api(
    "PUT",
    `resources/manualJournalEntries/${open.sourceId}`,
    entry("2022-05-03", "150.00"),
  );
  expect(equipment("2022-12-31")).toBe(250);
});
