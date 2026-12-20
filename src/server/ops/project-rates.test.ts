/**
 * Team member rates per project and going forward (#559), Cost Rate and Capacity (#560), and the
 * project's cost rates, default expense markup and service hour budgets (#578), as in FreshBooks:
 * a profile rate change applies "to new projects moving forward", a project's own rates "apply to
 * the current project only", Project Profitability subtracts labour at cost rates and Team
 * Utilization measures logged time against weekly capacity. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let clientId = "";
let memberId = "";
let memberCookie = "";

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

async function newProject(title: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await call(ownerCookie, "POST", "/api/resources/projects", {
    title,
    clientSourceId: clientId,
    rate: 50,
    billingMethod: "team_member_rate",
    ...extra,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId;
}

async function logTime(projectId: string, seconds = 7200, day = "2026-12-01") {
  const res = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
    duration: seconds,
    isLogged: true,
    startedAt: `${day}T12:00:00`,
    identitySourceId: memberId,
    projectSourceId: projectId,
    clientSourceId: clientId,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
}

/** The rates the project's unbilled time would be invoiced at. */
async function previewRates(projectId: string): Promise<number[]> {
  const preview = await call(
    ownerCookie,
    "POST",
    "/api/resources/timeEntries/all/actions/generate_invoice",
    { clientSourceId: clientId, projectSourceId: projectId, preview: true },
  );
  expect(preview.status, JSON.stringify(preview.json)).toBe(200);
  const lines = preview.json.preview.lines as Array<Record<string, unknown>>;
  return lines.map((l) => Number(l.unitCost ?? l.rate));
}

const updateMember = async (body: Record<string, unknown>) => {
  const res = await call(ownerCookie, "PUT", `/api/team-members/${memberId}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.data as Record<string, unknown>;
};

const assigned = async (): Promise<string[]> =>
  (await call(ownerCookie, "GET", `/api/team-members/${memberId}`)).json.data.assignedProjectIds;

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
    firstName: "Sam",
    lastName: "Example",
    email: "sam@example.com",
    role: "employee",
    billableRate: 100,
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  memberId = invite.json.data.userSourceId;
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  await t.request("POST", "/api/auth/reset-password", { token, password: "pw-sam-example-1" });
  memberCookie = t.getCookie();
});

afterAll(() => t?.close());

describe("team member rates going forward (#559)", () => {
  it("keeps an existing project's rate when the profile rate changes; new projects get the new one", async () => {
    const first = await newProject("Website");
    await updateMember({ assignedProjectIds: [first] });
    await logTime(first);
    expect(await previewRates(first)).toEqual([100]);

    await updateMember({ billableRate: 150 });
    // FreshBooks: the new rate applies to new projects moving forward.
    expect(await previewRates(first)).toEqual([100]);

    const second = await newProject("Mobile app");
    await updateMember({ assignedProjectIds: [...(await assigned()), second] });
    await logTime(second);
    expect(await previewRates(second)).toEqual([150]);
    expect(await previewRates(first)).toEqual([100]);
  });

  it("freezes the old rate on a project they logged time to without being on its team", async () => {
    const loose = await newProject("Support");
    await logTime(loose);
    expect(await previewRates(loose)).toEqual([150]);
    await updateMember({ billableRate: 160 });
    expect(await previewRates(loose)).toEqual([150]);
  });

  it("changes one project's rate from its Team rates, and only that project", async () => {
    const a = await newProject("Branding");
    const b = await newProject("Hosting");
    await updateMember({ assignedProjectIds: [...(await assigned()), a, b] });
    await logTime(a);
    await logTime(b);
    expect(await previewRates(a)).toEqual([160]);

    const get = await call(ownerCookie, "GET", `/api/projects/${a}/team-rates`);
    expect(get.status, JSON.stringify(get.json)).toBe(200);
    // The project manager (the owner who made it) and the member on its team.
    expect(get.json.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userSourceId: memberId,
          assigned: true,
          billableRate: 160,
          profileBillableRate: 160,
        }),
      ]),
    );

    const put = await call(ownerCookie, "PUT", `/api/projects/${a}/team-rates`, {
      rates: [{ userSourceId: memberId, billableRate: "80" }],
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(await previewRates(a)).toEqual([80]);
    expect(await previewRates(b)).toEqual([160]);

    // Blank goes back to the profile rate.
    await call(ownerCookie, "PUT", `/api/projects/${a}/team-rates`, {
      rates: [{ userSourceId: memberId, billableRate: null }],
    });
    expect(await previewRates(a)).toEqual([160]);

    // Someone not on the project is refused.
    const bad = await call(ownerCookie, "PUT", `/api/projects/${a}/team-rates`, {
      rates: [{ userSourceId: "user-nobody", billableRate: 10 }],
    });
    expect(bad.status).toBe(400);
  });

  it("re-prices existing projects only when the editor explicitly applies the new rate", async () => {
    const p = await newProject("Consulting");
    await updateMember({ assignedProjectIds: [...(await assigned()), p] });
    await logTime(p);
    expect(await previewRates(p)).toEqual([160]);
    await updateMember({ billableRate: 175, applyRatesToExistingProjects: true });
    expect(await previewRates(p)).toEqual([175]);
  });

  it("keeps team rates from members who don't manage the team", async () => {
    const p = await newProject("Private");
    const res = await call(memberCookie, "GET", `/api/projects/${p}/team-rates`);
    expect(res.status).toBe(403);
    const put = await call(memberCookie, "PUT", `/api/projects/${p}/team-rates`, { rates: [] });
    expect(put.status).toBe(403);
  });
});

describe("cost rate and capacity (#560, #578)", () => {
  it("saves cost rate and weekly capacity on the member", async () => {
    const m = await updateMember({ costRate: 40, capacityHours: "37.5" });
    expect(m).toMatchObject({ costRate: 40, capacityHours: 37.5 });
    const bad = await updateMember({ capacityHours: 500 });
    expect(bad.capacityHours).toBe(168);
    await updateMember({ capacityHours: 40 });
  });

  it("subtracts labour at cost rates in Project Profitability, the project's cost rate first", async () => {
    const p = await newProject("Labour test");
    await updateMember({ assignedProjectIds: [...(await assigned()), p] });
    await logTime(p, 3 * 3600, "2026-11-10");
    const range = { start: "2026-11-01", end: "2026-11-30", currency: "USD" };
    const labourOf = () => {
      const r = runReport(t.db, "profitability-summary", range);
      const labourCol = r.columns.findIndex((c) => c.key === "labour") - 1;
      const profitCol = r.columns.findIndex((c) => c.key === "profit") - 1;
      const row = r.rows.find((x) => x.label === "Labour test")!;
      return { labour: row.cells[labourCol], profit: row.cells[profitCol] };
    };
    // 3h at the profile cost rate of 40.
    expect(labourOf()).toEqual({ labour: 120, profit: -120 });

    // The project's own cost rate wins.
    const put = await call(ownerCookie, "PUT", `/api/projects/${p}/team-rates`, {
      rates: [{ userSourceId: memberId, costRate: 55 }],
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(labourOf()).toEqual({ labour: 165, profit: -165 });
  });

  it("keeps the old cost rate on existing projects when the profile cost rate changes", async () => {
    const p = await newProject("Cost freeze");
    await updateMember({ assignedProjectIds: [...(await assigned()), p] });
    await logTime(p, 3600, "2026-10-10");
    const range = { start: "2026-10-01", end: "2026-10-31", currency: "USD" };
    const labour = () => {
      const r = runReport(t.db, "profitability-summary", range);
      const col = r.columns.findIndex((c) => c.key === "labour") - 1;
      return r.rows.find((x) => x.label === "Cost freeze")!.cells[col];
    };
    expect(labour()).toBe(40);
    await updateMember({ costRate: 60 });
    expect(labour()).toBe(40);
  });

  it("measures logged time against weekly capacity in Team Utilization", () => {
    // Four weeks at 40 hours a week; Sam logged 3h on 2026-11-10.
    const r = runReport(t.db, "team-utilization", {
      start: "2026-11-02",
      end: "2026-11-29",
      currency: "USD",
    });
    const cap = r.columns.findIndex((c) => c.key === "capacity") - 1;
    const use = r.columns.findIndex((c) => c.key === "capacityUse") - 1;
    const sam = r.rows.find((x) => x.label === "Sam Example")!;
    expect(sam.cells[cap]).toBe("160.00h");
    expect(sam.cells[use]).toBe("2%");
  });

  it("shows cost rates only to members who manage the team", async () => {
    const own = await call(ownerCookie, "GET", "/api/team-members");
    const sam = (own.json.data as Array<Record<string, unknown>>).find(
      (m) => m.userSourceId === memberId,
    );
    expect(sam?.costRate).toBe(60);
    const asMember = await call(memberCookie, "GET", "/api/team-members");
    if (asMember.status === 200) {
      for (const m of asMember.json.data as Array<Record<string, unknown>>)
        expect(m.costRate).toBe(0);
    } else expect(asMember.status).toBe(403);
  });
});

describe("project expense markup and service budgets (#578)", () => {
  it("starts new expenses on the project with its markup", async () => {
    const p = await newProject("Rebilled", { expenseMarkupPercent: 15 });
    const project = (await call(ownerCookie, "GET", `/api/resources/projects/${p}`)).json.data;
    expect(project.rawJson.expense_markup_percent).toBe(15);
    const cats = (await call(ownerCookie, "GET", "/api/resources/expenseCategories")).json.data;
    const exp = await call(ownerCookie, "POST", "/api/resources/expenses", {
      amount: "100",
      vendor: "Example Supplies",
      categorySourceId: cats[0].sourceId,
      date: "2026-12-02",
      billable: true,
      clientSourceId: clientId,
      projectSourceId: p,
    });
    expect(exp.status, JSON.stringify(exp.json)).toBe(201);
    expect(Number(exp.json.data.markupPercent)).toBe(15);
    // A markup typed on the expense wins.
    const typed = await call(ownerCookie, "POST", "/api/resources/expenses", {
      amount: "100",
      vendor: "Example Supplies",
      categorySourceId: cats[0].sourceId,
      date: "2026-12-02",
      billable: true,
      clientSourceId: clientId,
      projectSourceId: p,
      markupPercent: 0,
    });
    expect(Number(typed.json.data.markupPercent)).toBe(0);
  });

  it("validates the markup and per-service hour budgets", async () => {
    const p = await newProject("Budgets");
    const bad = await call(ownerCookie, "PUT", `/api/resources/projects/${p}`, {
      expenseMarkupPercent: 2000,
    });
    expect(bad.status).toBe(400);
    const svc = await call(ownerCookie, "POST", "/api/resources/services", {
      name: "Design",
      rate: 90,
    });
    expect(svc.status, JSON.stringify(svc.json)).toBe(201);
    const serviceId = svc.json.data.sourceId;
    const ok = await call(ownerCookie, "PUT", `/api/resources/projects/${p}`, {
      serviceBudgets: { [serviceId]: "12.5" },
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.rawJson.service_budgets).toEqual({ [serviceId]: 12.5 });
    const unknown = await call(ownerCookie, "PUT", `/api/resources/projects/${p}`, {
      serviceBudgets: { "svc-missing": 3 },
    });
    expect(unknown.status).toBe(400);
  });
});

describe("Duplicate Project (#615)", () => {
  it("copies the expense markup, service budgets, team and team rates", async () => {
    const svc = await call(ownerCookie, "POST", "/api/resources/services", {
      name: "Research",
      rate: 70,
    });
    const serviceId = svc.json.data.sourceId;
    const source = await newProject("Original", {
      expenseMarkupPercent: 12,
      serviceBudgets: { [serviceId]: 8 },
    });
    await updateMember({ assignedProjectIds: [...(await assigned()), source] });
    const put = await call(ownerCookie, "PUT", `/api/projects/${source}/team-rates`, {
      rates: [{ userSourceId: memberId, billableRate: 95, costRate: 30 }],
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);

    const copy = await newProject("Original (Copy)", { duplicateOf: source });
    const row = (await call(ownerCookie, "GET", `/api/resources/projects/${copy}`)).json.data;
    expect(row.rawJson.expense_markup_percent).toBe(12);
    expect(row.rawJson.service_budgets).toEqual({ [serviceId]: 8 });
    expect(row.rawJson.duplicateOf).toBeUndefined();
    expect(await assigned()).toContain(copy);
    const rates = (await call(ownerCookie, "GET", `/api/projects/${copy}/team-rates`)).json.data;
    expect(rates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userSourceId: memberId, billableRate: 95, costRate: 30 }),
      ]),
    );
    await logTime(copy);
    expect(await previewRates(copy)).toEqual([95]);
  });

  it("refuses to duplicate a project that doesn't exist", async () => {
    const res = await call(ownerCookie, "POST", "/api/resources/projects", {
      title: "Ghost",
      duplicateOf: "no-such-project",
    });
    expect(res.status).toBe(404);
  });
});

describe("review of #602", () => {
  async function inviteNoRate(email: string): Promise<string> {
    const invite = await call(ownerCookie, "POST", "/api/team-members", {
      firstName: "Kim",
      lastName: "Example",
      email,
      role: "employee",
    });
    expect(invite.status, JSON.stringify(invite.json)).toBe(201);
    return invite.json.data.userSourceId;
  }

  it("keeps the fallback rate on existing projects when a member without a rate gets one", async () => {
    const kim = await inviteNoRate("kim@example.com");
    const p = await newProject("Fallback");
    const put = (body: Record<string, unknown>) =>
      call(ownerCookie, "PUT", `/api/team-members/${kim}`, body);
    expect((await put({ assignedProjectIds: [p] })).status).toBe(200);
    const res = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
      duration: 7200,
      isLogged: true,
      startedAt: "2026-12-01T12:00:00",
      identitySourceId: kim,
      projectSourceId: p,
      clientSourceId: clientId,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    // No member rate: the project's $50.
    expect(await previewRates(p)).toEqual([50]);

    expect((await put({ billableRate: 100 })).status).toBe(200);
    expect(await previewRates(p)).toEqual([50]);
    // Back to no rate and up again: still the project rate.
    expect((await put({ billableRate: 0 })).status).toBe(200);
    expect((await put({ billableRate: 120 })).status).toBe(200);
    expect(await previewRates(p)).toEqual([50]);

    // Only the explicit choice re-prices it.
    expect((await put({ billableRate: 130, applyRatesToExistingProjects: true })).status).toBe(200);
    expect(await previewRates(p)).toEqual([130]);
  });

  it("refuses rates that aren't a plain, non-negative amount", async () => {
    for (const bad of [-5, "-5", "abc", "12.345", 1e9, "1e9", "1000000000"]) {
      for (const field of ["billableRate", "costRate"]) {
        const res = await call(ownerCookie, "PUT", `/api/team-members/${memberId}`, {
          [field]: bad,
        });
        expect(res.status, `${field} ${bad}`).toBe(400);
      }
    }
    // Blank and 0 mean no rate on the profile; 12.34 is fine.
    const ok = await call(ownerCookie, "PUT", `/api/team-members/${memberId}`, {
      costRate: "12.34",
    });
    expect(ok.status).toBe(200);
    expect(ok.json.data.costRate).toBe(12.34);
  });

  it("refuses bad Team Rates and saves none of them", async () => {
    const p = await newProject("Validation");
    await updateMember({ assignedProjectIds: [...(await assigned()), p] });
    const rates = async () =>
      (
        (await call(ownerCookie, "GET", `/api/projects/${p}/team-rates`)).json.data as Array<
          Record<string, unknown>
        >
      ).find((r) => r.userSourceId === memberId);
    const before = await rates();
    for (const bad of [-5, "abc", 0, "0", "12.345", 1e9]) {
      for (const field of ["billableRate", "costRate"]) {
        const res = await call(ownerCookie, "PUT", `/api/projects/${p}/team-rates`, {
          rates: [{ userSourceId: memberId, [field]: bad }],
        });
        expect(res.status, `${field} ${bad}`).toBe(400);
      }
    }
    expect(await rates()).toEqual(before);
  });
});

describe("legacy 3-decimal member rates (#680)", () => {
  it("saves a profile or Team Rates edit that leaves a rate from before v0.7.2 unchanged", async () => {
    const lee = (
      await call(ownerCookie, "POST", "/api/team-members", {
        firstName: "Lee",
        lastName: "Example",
        email: "lee@example.com",
        role: "employee",
        billableRate: 75,
        costRate: 40,
      })
    ).json.data.userSourceId as string;
    const p = await newProject("Legacy rates");
    expect(
      (await call(ownerCookie, "PUT", `/api/team-members/${lee}`, { assignedProjectIds: [p] }))
        .status,
    ).toBe(200);
    // What v0.7.1 could save: 3 decimals on the profile and on the project (migration 50).
    for (const table of ["users", "memberships"]) {
      const col = table === "users" ? "source_id" : "user_source_id";
      t.sqlite
        .prepare(
          `UPDATE ${table} SET raw_json = json_set(raw_json, '$.billableRate', 75.555, '$.costRate', 40.125) WHERE ${col} = ?`,
        )
        .run(lee);
    }
    t.sqlite
      .prepare(
        "UPDATE project_member_rates SET billable_rate = 75.555, cost_rate = 40.125 WHERE project_source_id = ? AND user_source_id = ?",
      )
      .run(p, lee);

    // Profile: the form sends the rates back as they are with another change.
    const profile = await call(ownerCookie, "PUT", `/api/team-members/${lee}`, {
      jobTitle: "Designer",
      billableRate: 75.555,
      costRate: "40.125",
    });
    expect(profile.status, JSON.stringify(profile.json)).toBe(200);
    expect(profile.json.data.billableRate).toBe(75.555);
    expect(profile.json.data.costRate).toBe(40.125);
    // A new value still follows the rules.
    const changed = await call(ownerCookie, "PUT", `/api/team-members/${lee}`, {
      billableRate: "75.556",
    });
    expect(changed.status).toBe(400);

    // Team Rates: the unchanged rate saves as is, next to a change to the cost rate.
    const put = await call(ownerCookie, "PUT", `/api/projects/${p}/team-rates`, {
      rates: [{ userSourceId: lee, billableRate: "75.555", costRate: "41" }],
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    const row = (put.json.data as Array<Record<string, unknown>>).find(
      (r) => r.userSourceId === lee,
    );
    expect(row).toMatchObject({ billableRate: 75.555, costRate: 41 });
    const bad = await call(ownerCookie, "PUT", `/api/projects/${p}/team-rates`, {
      rates: [{ userSourceId: lee, billableRate: "75.554" }],
    });
    expect(bad.status).toBe(400);
  });
});

describe("a rate frozen at no rate (#683)", () => {
  it("isn't copied by Duplicate: the copy uses the member's current profile rate", async () => {
    const ray = (
      await call(ownerCookie, "POST", "/api/team-members", {
        firstName: "Ray",
        lastName: "Example",
        email: "ray@example.com",
        role: "employee",
      })
    ).json.data.userSourceId as string;
    const source = await newProject("Frozen");
    const put = (body: Record<string, unknown>) =>
      call(ownerCookie, "PUT", `/api/team-members/${ray}`, body);
    expect((await put({ assignedProjectIds: [source] })).status).toBe(200);
    expect((await put({ billableRate: 88.12 })).status).toBe(200);
    const rateOn = async (project: string) =>
      (
        (await call(ownerCookie, "GET", `/api/projects/${project}/team-rates`)).json.data as Array<
          Record<string, unknown>
        >
      ).find((r) => r.userSourceId === ray);
    expect(await rateOn(source)).toMatchObject({ billableRate: 0 });

    const copy = await newProject("Frozen (Copy)", { duplicateOf: source });
    expect(await rateOn(copy)).toMatchObject({ billableRate: null, profileBillableRate: 88.12 });
    const res = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
      duration: 7200,
      isLogged: true,
      startedAt: "2026-12-02T12:00:00",
      identitySourceId: ray,
      projectSourceId: copy,
      clientSourceId: clientId,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(await previewRates(copy)).toEqual([88.12]);

    // Team Rates' "Use profile rate" sends null for the frozen rate.
    const use = await call(ownerCookie, "PUT", `/api/projects/${source}/team-rates`, {
      rates: [{ userSourceId: ray, billableRate: null }],
    });
    expect(use.status).toBe(200);
    expect(await rateOn(source)).toMatchObject({ billableRate: null });
  });
});

describe("applying a new profile rate to a member's existing projects (#728)", () => {
  it("lists the projects a rate change keeps the old rate on, and applying clears a frozen no-rate", async () => {
    const ann = (
      await call(ownerCookie, "POST", "/api/team-members", {
        firstName: "Ann",
        lastName: "Example",
        email: "ann@example.com",
        role: "employee",
      })
    ).json.data.userSourceId as string;
    const onTeam = await newProject("On the team");
    const loggedOnly = await newProject("Logged only");
    const put = (body: Record<string, unknown>) =>
      call(ownerCookie, "PUT", `/api/team-members/${ann}`, body);
    expect((await put({ assignedProjectIds: [onTeam] })).status).toBe(200);
    const res = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
      duration: 3600,
      isLogged: true,
      startedAt: "2026-12-03T12:00:00",
      identitySourceId: ann,
      projectSourceId: loggedOnly,
      clientSourceId: clientId,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);

    const member = (await call(ownerCookie, "GET", `/api/team-members/${ann}`)).json.data;
    expect(member.rateProjectIds).toEqual(expect.arrayContaining([onTeam, loggedOnly]));
    expect(member.rateProjectIds).toHaveLength(2);
    // Only team editors get it.
    expect(
      (await call(memberCookie, "GET", `/api/team-members/${ann}`)).json.data?.rateProjectIds,
    ).toBeUndefined();

    // A member who had no rate gets one and the editor applies it: no frozen 0 left.
    expect((await put({ billableRate: 88.12, applyRatesToExistingProjects: true })).status).toBe(
      200,
    );
    for (const p of [onTeam, loggedOnly]) {
      const row = (
        (await call(ownerCookie, "GET", `/api/projects/${p}/team-rates`)).json.data as Array<
          Record<string, unknown>
        >
      ).find((r) => r.userSourceId === ann);
      expect(row?.billableRate ?? null, p).toBeNull();
    }
    expect(await previewRates(loggedOnly)).toEqual([88.12]);
  });
});
