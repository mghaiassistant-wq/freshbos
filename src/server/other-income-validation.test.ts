// R5 test round (import-other, bugs 3 and 7): Other Income created through the API took values the
// form and the update refuse, and a repeated create made a second entry. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  const r = await app.request("POST", "/api/setup", {
    business: { name: "Example Trading", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBeLessThan(300);
});
afterEach(() => app.close());

const base = {
  sourceName: "Example Shop",
  categoryName: "Royalties",
  paymentType: "Bank Transfer",
  amount: "100.00",
  currencyCode: "USD",
  date: "2026-03-15",
};
const create = (body: Record<string, unknown>) =>
  app.request("POST", "/api/resources/otherIncomes", { ...base, ...body });
const count = () =>
  (app.sqlite.prepare("SELECT count(*) AS n FROM other_incomes").get() as { n: number }).n;

describe("Other Income API validation", () => {
  it.each([
    [{ date: "2023-02-29" }, "2023-02-29 isn't a real date"],
    [{ date: "" }, "Enter the date as YYYY-MM-DD"],
    [{ date: "15/03/2026" }, "date"],
    [{ amount: "-5.00" }, "Enter an amount greater than zero"],
    [{ amount: "0" }, "Enter an amount greater than zero"],
    [{ amount: undefined }, "Enter the amount"],
    [{ amount: "12.345" }, "no more than 2 decimal places"],
    [{ currencyCode: "XYZ" }, "XYZ isn't a currency code"],
    [{ currencyCode: "dollars" }, "currencyCode"],
    [{ currencyCode: "JPY", amount: "1000.5" }, "JPY amounts are whole numbers"],
  ])("refuses %o on create", async (body, message) => {
    const r = await create(body);
    expect(r.status).toBe(400);
    expect(r.json.error).toContain(message);
    expect(count()).toBe(0);
  });

  it("accepts a leap day, a lower-case code and whole JPY", async () => {
    expect((await create({ date: "2024-02-29" })).status).toBe(201);
    const jpy = await create({ currencyCode: "jpy", amount: "1000" });
    expect(jpy.status).toBe(201);
    expect(jpy.json.data).toMatchObject({ currencyCode: "JPY", amount: "1000.00" });
  });

  it("refuses the same values on update", async () => {
    const id = (await create({})).json.data.sourceId as string;
    const edit = (body: Record<string, unknown>) =>
      app.request("PUT", `/api/resources/otherIncomes/${id}`, body);
    expect((await edit({ date: "2026-02-30" })).status).toBe(400);
    expect((await edit({ amount: "-1" })).status).toBe(400);
    expect((await edit({ currencyCode: "ABC" })).status).toBe(400);
    // 100.00 can be written in JPY; 100.50 can't.
    expect((await edit({ amount: "100.50" })).status).toBe(200);
    expect((await edit({ currencyCode: "JPY" })).json.error).toContain("whole numbers");
    expect((await edit({ currencyCode: "JPY", amount: "101" })).status).toBe(200);
  });

  it("records one entry when the same create is sent several times", async () => {
    const body = { clientRequestId: "other-income-form-1" };
    const results = await Promise.all([create(body), create(body), create(body)]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(results.map((r) => r.json.data.sourceId)).size).toBe(1);
    expect(count()).toBe(1);
  });
});
