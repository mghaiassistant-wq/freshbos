/**
 * #795: Settings → Time Tracking → Default hourly rate. Owners and admins set it in the base
 * currency; it is checked like every hourly rate, kept where time is valued from, and values only
 * time billed in the base currency (#788). Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { loadReportBusinessInfo } from "../repositories/business-info";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let employeeCookie = "";
let clientId = "";

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  clientId = (
    await call(ownerCookie, "POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data.sourceId;
  const invite = await call(ownerCookie, "POST", "/api/team-members", {
    firstName: "Pat",
    lastName: "Example",
    email: "pat@example.com",
    role: "employee",
  });
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  await t.request("POST", "/api/auth/reset-password", { token, password: "pw-pat-example-1" });
  employeeCookie = t.getCookie();
});

afterAll(() => t?.close());

describe("Settings → Time Tracking → Default hourly rate (#795)", () => {
  it("sets the rate time is valued at, in the base currency", async () => {
    const put = await call(ownerCookie, "PUT", "/api/settings/time-tracking", {
      defaultHourlyRate: "65.50",
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data).toMatchObject({
      defaultHourlyRate: 65.5,
      defaultHourlyRateCurrency: "USD",
    });
    expect(loadReportBusinessInfo(t.db).defaultHourlyRate).toBe(65.5);
    const all = (await call(ownerCookie, "GET", "/api/settings")).json;
    expect(all["time-tracking"].defaultHourlyRate).toBe(65.5);

    const logged = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
      duration: 3600,
      isLogged: true,
      startedAt: "2026-12-01T12:00:00",
      clientSourceId: clientId,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);
    const preview = await call(
      ownerCookie,
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { clientSourceId: clientId, timeEntryIds: [logged.json.data.sourceId], preview: true },
    );
    const lines = preview.json.preview.lines as Array<Record<string, unknown>>;
    expect(lines.map((l) => Number(l.unitCost ?? l.rate))).toEqual([65.5]);
  });

  it("refuses rates that aren't a plain amount, and clears with blank", async () => {
    for (const bad of [-5, "abc", "12.345", "1e9", 1e9]) {
      const res = await call(ownerCookie, "PUT", "/api/settings/time-tracking", {
        defaultHourlyRate: bad,
      });
      expect(res.status, String(bad)).toBe(400);
    }
    expect(loadReportBusinessInfo(t.db).defaultHourlyRate).toBe(65.5);
    // Other settings saved with the rate unchanged still save.
    const other = await call(ownerCookie, "PUT", "/api/settings/time-tracking", {
      roundTo: "15",
      defaultHourlyRate: 65.5,
    });
    expect(other.status, JSON.stringify(other.json)).toBe(200);
    const clear = await call(ownerCookie, "PUT", "/api/settings/time-tracking", {
      defaultHourlyRate: "",
    });
    expect(clear.status).toBe(200);
    expect(loadReportBusinessInfo(t.db).defaultHourlyRate).toBeNull();
  });

  it("is for owners and admins", async () => {
    const res = await call(employeeCookie, "PUT", "/api/settings/time-tracking", {
      defaultHourlyRate: 10,
    });
    expect(res.status).toBe(403);
  });
});
