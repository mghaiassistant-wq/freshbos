// Statement periods are checked: real YYYY-MM-DD dates, start on or before end (400 otherwise).
import { afterEach, describe, expect, it } from "vite-plus/test";
import { statementPeriodProblem } from "../shared/client-statement";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("statement period", () => {
  it("accepts real dates in order, or none", () => {
    expect(statementPeriodProblem("2026-01-01", "2026-12-31")).toBeNull();
    expect(statementPeriodProblem("2024-02-29", "2024-02-29")).toBeNull();
    expect(statementPeriodProblem(undefined, "")).toBeNull();
  });

  it("refuses impossible dates, other formats and reversed periods", () => {
    expect(statementPeriodProblem("2026-02-30", undefined)).toMatch(
      /start date .* isn't a real date/,
    );
    expect(statementPeriodProblem(undefined, "2026-13-45")).toMatch(/end date/);
    expect(statementPeriodProblem("12/31/2026", undefined)).toMatch(/YYYY-MM-DD/);
    expect(statementPeriodProblem("2026-12-31", "2026-01-01")).toBe(
      "The start date is after the end date.",
    );
  });

  it("answers 400 from the statement API", async () => {
    t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const client = (
      await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const get = (qs: string) =>
      t!.request("GET", `/api/clients/${client.sourceId}/statement?format=json&${qs}`);
    const reversed = await get("start=2026-12-31&end=2026-01-01");
    expect(reversed.status).toBe(400);
    expect(JSON.stringify(reversed.json)).toContain("The start date is after the end date.");
    expect((await get("start=2026-02-30&end=2026-13-45")).status).toBe(400);
    expect((await get("start=2026-01-01&end=2026-12-31")).status).toBe(200);
  });
});
