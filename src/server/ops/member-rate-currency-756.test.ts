/**
 * #756: team member rates keep their currency. A USD profile or Team Rates rate is never billed as
 * yen when the project's client bills in JPY: it isn't used (the time falls back to the project's
 * own rate, which #719 asks for in the new currency) and Team Rates says so, until a rate is entered
 * in the project's currency. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let usdClient = "";
let jpyClient = "";
let memberId = "";

const api = (method: string, path: string, body?: unknown) => t.request(method, path, body);

async function preview(clientSourceId: string, projectSourceId: string) {
  const res = await api("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
    clientSourceId,
    projectSourceId,
    preview: true,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  const lines = res.json.preview.lines as Array<Record<string, unknown>>;
  return { rates: lines.map((l) => Number(l.unitCost ?? l.rate)), total: res.json.preview.total };
}

async function project(clientSourceId: string, rate: number): Promise<string> {
  const res = await api("POST", "/api/resources/projects", {
    title: `Project ${rate}`,
    clientSourceId,
    rate,
    billingMethod: "team_member_rate",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const id = res.json.data.sourceId;
  const member = (await api("GET", `/api/team-members/${memberId}`)).json.data;
  await api("PUT", `/api/team-members/${memberId}`, {
    assignedProjectIds: [...member.assignedProjectIds, id],
  });
  const logged = await api("POST", "/api/resources/timeEntries", {
    duration: 3600,
    isLogged: true,
    startedAt: "2026-12-01T12:00:00",
    identitySourceId: memberId,
    projectSourceId: id,
  });
  expect(logged.status, JSON.stringify(logged.json)).toBe(201);
  return id;
}

const teamRates = async (projectId: string) => {
  const res = await api("GET", `/api/projects/${projectId}/team-rates`);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return {
    currency: res.json.currency,
    baseCurrency: res.json.baseCurrency,
    row: (res.json.data as Array<Record<string, unknown>>).find(
      (r) => r.userSourceId === memberId,
    )!,
  };
};

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  usdClient = (await api("POST", "/api/resources/clients", { organization: "Acme Inc." })).json.data
    .sourceId;
  jpyClient = (
    await api("POST", "/api/resources/clients", {
      organization: "Example KK",
      currencyCode: "JPY",
    })
  ).json.data.sourceId;
  const invite = await api("POST", "/api/team-members", {
    firstName: "Lee",
    lastName: "Example",
    email: "lee@example.com",
    role: "employee",
    billableRate: 75,
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  memberId = invite.json.data.userSourceId;
});

afterAll(() => t?.close());

describe("team member rates and currencies (#756)", () => {
  it("bills a USD member rate on a USD project", async () => {
    const p = await project(usdClient, 50);
    expect((await preview(usdClient, p)).rates).toEqual([75]);
  });

  it("never bills a USD member rate as yen: the JPY project rate applies until a JPY rate is set", async () => {
    const p = await project(jpyClient, 5000);
    const before = await preview(jpyClient, p);
    expect(before.rates).toEqual([5000]);
    expect(before.total).toBe(5000);
    const unbilled = (await api("GET", `/api/resources/projects/${p}`)).json.data.unbilledAmount;
    expect(unbilled).toBe(5000);

    const rates = await teamRates(p);
    expect(rates).toMatchObject({ currency: "JPY", baseCurrency: "USD" });
    expect(rates.row).toMatchObject({
      billableRate: 75,
      billableCurrency: "USD",
      billableCurrencyMismatch: true,
    });

    const put = await api("PUT", `/api/projects/${p}/team-rates`, {
      rates: [{ userSourceId: memberId, billableRate: 9000 }],
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect((await preview(jpyClient, p)).rates).toEqual([9000]);
    expect((await teamRates(p)).row).toMatchObject({
      billableRate: 9000,
      billableCurrency: "JPY",
      billableCurrencyMismatch: false,
    });
  });

  it("stops using a rate set in one currency once the project's client bills in another", async () => {
    const p = await project(jpyClient, 5000);
    await api("PUT", `/api/projects/${p}/team-rates`, {
      rates: [{ userSourceId: memberId, billableRate: 9000 }],
    });
    const moved = await api("PUT", `/api/resources/projects/${p}`, {
      clientSourceId: usdClient,
      rate: 60,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    // ¥9000 is not billed as $9000: the project's $60 applies.
    expect((await preview(usdClient, p)).rates).toEqual([60]);
    expect((await teamRates(p)).row).toMatchObject({
      billableCurrency: "JPY",
      billableCurrencyMismatch: true,
    });
  });

  it("doesn't bill a USD profile rate for a JPY client's time with no project", async () => {
    const logged = await api("POST", "/api/resources/timeEntries", {
      duration: 3600,
      isLogged: true,
      startedAt: "2026-12-02T12:00:00",
      identitySourceId: memberId,
      clientSourceId: jpyClient,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);
    const res = await api("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: jpyClient,
      timeEntryIds: [logged.json.data.sourceId],
      preview: true,
    });
    const lines = (res.json.preview?.lines ?? []) as Array<Record<string, unknown>>;
    expect(lines.map((l) => Number(l.unitCost ?? l.rate))).not.toContain(75);
  });
});
