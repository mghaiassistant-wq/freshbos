/**
 * Totals and fees someone types (recurring template amounts, retainer fees, an invoice made from an
 * amount with no lines) follow the payment amount rule (src/shared/money.ts moneyAmountProblem):
 * more than 2 decimals is refused, so the amount stored is the amount typed.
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

describe("typed amounts", () => {
  it("refuses a recurring template amount with 3 decimals, on create and edit", async () => {
    const { t, client } = await setup();
    const base = { clientSourceId: client.sourceId, frequency: "m", nextDate: "2027-01-01" };
    const bad = await t.request("POST", "/api/resources/recurringProfiles", {
      ...base,
      amount: "55.555",
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("Enter the amount with no more than 2 decimal places");
    const ok = await t.request("POST", "/api/resources/recurringProfiles", {
      ...base,
      amount: "55.56",
    });
    expect(ok.status).toBe(201);
    expect(ok.json.data.amount).toBe("55.56");
    const url = `/api/resources/recurringProfiles/${ok.json.data.sourceId}`;
    expect((await t.request("PUT", url, { amount: "60.125" })).status).toBe(400);
    expect((await t.request("PUT", url, { amount: "60.13" })).json.data.amount).toBe("60.13");
  });

  it("refuses a retainer fee with 3 decimals", async () => {
    const { t, client } = await setup();
    const res = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: client.sourceId,
      frequency: "Monthly",
      startDate: "2027-01-01",
      amount: "100.005",
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/2 decimal places/);
  });

  it("refuses an invoice made from a 3-decimal amount, and keeps 4-decimal unit costs", async () => {
    const { t, client } = await setup();
    const fromAmount = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      amount: "100.005",
    });
    expect(fromAmount.status).toBe(400);
    // A rate (unit cost) may have more decimals: the line amount is rounded half up once.
    const fromLines = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 3, unitCost: "33.335" }],
    });
    expect(fromLines.status).toBe(201);
    expect(fromLines.json.data.amount).toBe("100.01");
  });
});
