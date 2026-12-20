// #757: a bank account's opening balance posts an opening entry (Cash vs Opening Balance Equity)
// on its date, seeds the first reconciliation, can be removed, and respects the lock date.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
async function call(method: string, path: string, body?: unknown) {
  return app.request(method, "/api/" + path, body);
}
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await call(method, path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data ?? json;
}
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Example Store",
      currency: "USD",
      country: "US",
      timezone: "America/New_York",
      locale: "en-US",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

const report = (kind: string, start: string, end: string) =>
  runReport(app.db, kind, { currency: "USD", start, end, asOf: end, method: "accrual" });
const cents = (v: unknown) => Math.round(100 * Number(v)) || 0;
/** Debit minus credit of the trial-balance rows whose label starts with `name (`. */
function balance(end: string, name: string) {
  return report("trial-balance", "2026-01-01", end)
    .rows.filter((r) => r.label.startsWith(name + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}
const addAccount = (sourceId: string, accountType = "checking") =>
  api("POST", "resources/bankConnections", {
    sourceId,
    institutionName: "Example Bank",
    accountName: "Operating",
    accountType,
    currencyCode: "USD",
    status: "manual",
  });
const setOpening = (sourceId: string, body: Record<string, unknown>) =>
  call("PUT", `resources/bankConnections/${sourceId}`, body);

describe("bank account opening balance (#757)", () => {
  it("posts Cash vs Opening Balance Equity on its date, and removing it takes the entry out", async () => {
    await addAccount("bank-1");
    const saved = await setOpening("bank-1", {
      openingBalance: "1234.56",
      openingBalanceDate: "2026-11-30",
    });
    expect(saved.status).toBe(200);

    expect(balance("2026-11-29", "Cash")).toBe(0);
    expect(balance("2026-11-30", "Cash")).toBe(123456);
    expect(balance("2026-11-30", "Opening Balance Equity")).toBe(-123456);
    const gl = JSON.stringify(report("general-ledger", "2026-11-01", "2026-12-01").rows);
    expect(gl).toContain("Opening balance — Example Bank — Operating");
    const bs = report("balance-sheet", "2026-01-01", "2026-12-01");
    expect(cents(bs.summaryCards?.find((c) => c.label === "Total Assets")?.value)).toBe(123456);

    // An empty amount clears it: no "0.00" left behind, and no entry.
    const cleared = await setOpening("bank-1", { openingBalance: "" });
    expect(cleared.status).toBe(200);
    expect(cleared.json.data.rawJson.openingBalance).toBeUndefined();
    expect(cleared.json.data.rawJson.openingBalanceDate).toBeUndefined();
    expect(balance("2026-12-01", "Cash")).toBe(0);
    expect(balance("2026-12-01", "Opening Balance Equity")).toBe(0);
  });

  it("posts a card's balance owed the other way", async () => {
    await addAccount("card-1", "credit card");
    await setOpening("card-1", { openingBalance: "500", openingBalanceDate: "2026-11-30" });
    // A new card has its own account under Cards Payable (#832), not Cash.
    expect(balance("2026-11-30", "Cash")).toBe(0);
    expect(balance("2026-11-30", "Cards Payable")).toBe(-50000);
    expect(balance("2026-11-30", "Opening Balance Equity")).toBe(50000);
  });

  it("refuses a future date", async () => {
    await addAccount("bank-1");
    const res = await setOpening("bank-1", {
      openingBalance: "10",
      openingBalanceDate: "2999-01-01",
    });
    expect(res.status).toBe(400);
    expect(String(res.json.error)).toMatch(/future/);
  });

  it("respects the lock date when setting, changing, clearing or removing the account", async () => {
    await addAccount("bank-1");
    await addAccount("bank-2");
    await setOpening("bank-1", { openingBalance: "100", openingBalanceDate: "2026-10-01" });
    await api("PUT", "settings/accounting", { financialLockDate: "2026-10-31" });

    expect((await setOpening("bank-1", { openingBalance: "200" })).status).toBe(409);
    expect((await setOpening("bank-1", { openingBalance: null })).status).toBe(409);
    expect(
      (await setOpening("bank-1", { openingBalanceDate: "2026-11-15", openingBalance: "100" }))
        .status,
    ).toBe(409);
    expect(
      (await setOpening("bank-2", { openingBalance: "5", openingBalanceDate: "2026-10-15" }))
        .status,
    ).toBe(409);
    // After the lock date it is fine.
    expect(
      (await setOpening("bank-2", { openingBalance: "5", openingBalanceDate: "2026-11-15" }))
        .status,
    ).toBe(200);
    // Turning it into a card would flip its locked opening entry.
    expect((await setOpening("bank-1", { accountType: "credit card" })).status).toBe(409);
    // Other changes to the account are not blocked.
    expect((await setOpening("bank-1", { accountName: "Renamed" })).status).toBe(200);
    // Removing the account would remove a locked entry.
    const removed = await call("DELETE", "resources/bankConnections/bank-1");
    expect(removed.status).toBe(409);
    expect(balance("2026-12-01", "Cash")).toBe(10500);
  });

  it("seeds the first reconciliation", async () => {
    await addAccount("bank-1");
    await setOpening("bank-1", { openingBalance: "250.00", openingBalanceDate: "2026-11-01" });
    const list = await api("GET", "banking/reconciliations");
    const account = (list.accounts as Array<Record<string, unknown>>).find(
      (a) => a.sourceId === "bank-1",
    );
    expect(account).toMatchObject({ openingBalance: "250.00", openingBalanceDate: "2026-11-01" });
    const started = await api("POST", "banking/reconciliations", {
      bankConnectionSourceId: "bank-1",
      statementEndDate: "2026-11-30",
      endingBalance: "250.00",
    });
    expect(started.reconciliation.statementStartDate).toBe("2026-11-01");
    expect(started.summary).toMatchObject({ openingBalance: "250.00", balanced: true });
  });
});
