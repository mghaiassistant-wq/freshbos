/**
 * From a manual QA pass:
 * - Logging time for a team member (FreshBooks: owners, admins and managers log and edit time for
 *   their team, https://support.freshbooks.com/hc/en-us/articles/360004025971 and
 *   https://support.freshbooks.com/hc/en-us/articles/115002137288). Employees and contractors only
 *   log their own time (403 otherwise); no one logs time for a contractor; the entry must be for an
 *   active member of the team; and the member's
 *   billable rate values it on a "Team member rates" project.
 * - Assigning team members to projects (PUT /api/team-members/:id { assignedProjectIds }), which the
 *   project page's Team → Manage Team and Team → member → Projects send.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let ownerId = "";
const members = {} as Record<
  "manager" | "employee" | "contractor",
  { cookie: string; userId: string; teamId: string }
>;
let clientId = "";
let memberRateProject = "";
let otherProject = "";

const as = (cookie: string) => {
  t.setCookie(cookie);
  return t;
};
const call = (cookie: string, method: string, path: string, body?: unknown) =>
  as(cookie).request(method, path, body);
const logTime = (cookie: string, body: Record<string, unknown>) =>
  call(cookie, "POST", "/api/resources/timeEntries", {
    duration: 3600,
    isLogged: true,
    startedAt: "2026-12-01T12:00:00",
    ...body,
  });

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  ownerId = (await call(ownerCookie, "GET", "/api/auth/session")).json.user.sourceId;
  clientId = (
    await call(ownerCookie, "POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data.sourceId;
  memberRateProject = (
    await call(ownerCookie, "POST", "/api/resources/projects", {
      title: "Support",
      clientSourceId: clientId,
      rate: 50,
      billingMethod: "team_member_rate",
    })
  ).json.data.sourceId;
  otherProject = (
    await call(ownerCookie, "POST", "/api/resources/projects", {
      title: "Website",
      clientSourceId: clientId,
    })
  ).json.data.sourceId;

  for (const role of ["manager", "employee", "contractor"] as const) {
    const invite = await call(ownerCookie, "POST", "/api/team-members", {
      firstName: role[0].toUpperCase() + role.slice(1),
      lastName: "Tester",
      email: `${role}@example.com`,
      role,
      billableRate: role === "employee" ? 80 : 0,
      ...(role === "manager" ? {} : { assignedProjectIds: [memberRateProject] }),
    });
    expect(invite.status).toBe(201);
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    members[role] = {
      cookie: t.getCookie(),
      userId: invite.json.data.userSourceId,
      teamId: invite.json.data.sourceId,
    };
  }
});

afterAll(() => t?.close());

describe("logging time for a team member", () => {
  it("an owner logs time for an employee, and the employee sees it as theirs", async () => {
    const res = await logTime(ownerCookie, {
      identitySourceId: members.employee.userId,
      projectSourceId: memberRateProject,
      clientSourceId: clientId,
      note: "Logged by the owner",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.data.identitySourceId).toBe(members.employee.userId);
    const mine = await call(members.employee.cookie, "GET", "/api/resources/timeEntries");
    expect(mine.json.data.map((e: any) => e.sourceId)).toContain(res.json.data.sourceId);
  });

  it("a manager logs time for a team member and can move it to another member", async () => {
    const res = await logTime(members.manager.cookie, {
      identitySourceId: members.employee.userId,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.data.identitySourceId).toBe(members.employee.userId);
    const moved = await call(
      members.manager.cookie,
      "PUT",
      `/api/resources/timeEntries/${res.json.data.sourceId}`,
      { identitySourceId: ownerId },
    );
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(moved.json.data.identitySourceId).toBe(ownerId);
  });

  it("no one logs time for a contractor (FreshBooks: contractors edit only their own time)", async () => {
    for (const cookie of [ownerCookie, members.manager.cookie]) {
      const res = await logTime(cookie, { identitySourceId: members.contractor.userId });
      expect(res.status).toBe(403);
      expect(res.json.error).toMatch(/Contractors log their own time/);
    }
    // Nor move an entry to one.
    const mine = await logTime(ownerCookie, {});
    const moved = await call(
      ownerCookie,
      "PUT",
      `/api/resources/timeEntries/${mine.json.data.sourceId}`,
      { identitySourceId: members.contractor.userId },
    );
    expect(moved.status).toBe(403);
    // Nor copy a contractor's week.
    const copy = await call(
      ownerCookie,
      "POST",
      "/api/resources/timeEntries/all/actions/copy_previous_week",
      { weekStart: "2026-12-06", identitySourceId: members.contractor.userId },
    );
    expect(copy.status).toBe(403);
  });

  it("refuses time for someone who isn't an active team member", async () => {
    const res = await logTime(ownerCookie, { identitySourceId: "not-a-member" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/active member of your team/);
    const wrapped = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
      time_entry: { duration: 60, identity_id: "not-a-member" },
    });
    expect(wrapped.status).toBe(400);
  });

  it("refuses time for an archived member", async () => {
    const invite = await call(ownerCookie, "POST", "/api/team-members", {
      firstName: "Former",
      email: "former@example.com",
      role: "employee",
    });
    const archived = await call(
      ownerCookie,
      "PUT",
      `/api/team-members/${encodeURIComponent(invite.json.data.sourceId)}`,
      { status: "Archived", visibilityState: 1 },
    );
    expect(archived.status).toBe(200);
    const res = await logTime(ownerCookie, { identitySourceId: invite.json.data.userSourceId });
    expect(res.status).toBe(400);
  });

  it("employees and contractors only log their own time", async () => {
    for (const role of ["employee", "contractor"] as const) {
      const other = await logTime(members[role].cookie, {
        identitySourceId: ownerId,
        projectSourceId: memberRateProject,
      });
      expect(other.status).toBe(403);
      expect(other.json.error).toBe("You can only log your own time");

      const res = await logTime(members[role].cookie, {
        identitySourceId: members[role].userId,
        projectSourceId: memberRateProject,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      expect(res.json.data.identitySourceId).toBe(members[role].userId);
      const unnamed = await logTime(members[role].cookie, { projectSourceId: memberRateProject });
      expect(unnamed.json.data.identitySourceId).toBe(members[role].userId);

      const edited = await call(
        members[role].cookie,
        "PUT",
        `/api/resources/timeEntries/${res.json.data.sourceId}`,
        { identitySourceId: members.manager.userId },
      );
      expect(edited.status).toBe(403);
      const kept = await call(
        members[role].cookie,
        "PUT",
        `/api/resources/timeEntries/${res.json.data.sourceId}`,
        { identitySourceId: members[role].userId, note: "Still mine" },
      );
      expect(kept.status).toBe(200);
      expect(kept.json.data.identitySourceId).toBe(members[role].userId);
    }
  });

  it("values the entry at the team member's billable rate", async () => {
    const preview = await call(
      ownerCookie,
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { clientSourceId: clientId, projectSourceId: memberRateProject, preview: true },
    );
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    const lines = preview.json.preview.lines as Array<Record<string, any>>;
    // The employee's hours at their 80/h; the contractor (no rate of their own) falls back to the
    // project's 50/h.
    expect(
      [...new Set(lines.map((l) => Number(l.unitCost ?? l.rate)))].sort((a, b) => a - b),
    ).toEqual([50, 80]);
  });
});

describe("assigning team members to projects", () => {
  it("round-trips assignedProjectIds and changes what an employee sees", async () => {
    const before = await call(
      members.employee.cookie,
      "GET",
      `/api/resources/projects/${otherProject}`,
    );
    expect(before.status).toBe(404);

    const res = await call(
      ownerCookie,
      "PUT",
      `/api/team-members/${encodeURIComponent(members.employee.teamId)}`,
      { assignedProjectIds: [memberRateProject, otherProject] },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.assignedProjectIds).toEqual([memberRateProject, otherProject]);
    // Nothing else changed.
    expect(res.json.data).toMatchObject({ role: "employee", billableRate: 80 });

    const list = await call(ownerCookie, "GET", "/api/team-members");
    const employee = list.json.data.find((m: any) => m.userSourceId === members.employee.userId);
    expect(employee.assignedProjectIds).toEqual([memberRateProject, otherProject]);

    const project = await call(ownerCookie, "GET", `/api/resources/projects/${otherProject}`);
    expect(project.json.data.team.map((m: any) => m.userSourceId)).toContain(
      members.employee.userId,
    );
    const after = await call(
      members.employee.cookie,
      "GET",
      `/api/resources/projects/${otherProject}`,
    );
    expect(after.status).toBe(200);
    expect((await logTime(members.employee.cookie, { projectSourceId: otherProject })).status).toBe(
      201,
    );

    // Removing the project takes it away again.
    await call(
      ownerCookie,
      "PUT",
      `/api/team-members/${encodeURIComponent(members.employee.teamId)}`,
      { assignedProjectIds: [memberRateProject] },
    );
    expect(
      (await call(members.employee.cookie, "GET", `/api/resources/projects/${otherProject}`))
        .status,
    ).toBe(404);
  });

  it("a manager can't change project assignments", async () => {
    const res = await call(
      members.manager.cookie,
      "PUT",
      `/api/team-members/${encodeURIComponent(members.employee.teamId)}`,
      { assignedProjectIds: [] },
    );
    expect(res.status).toBe(403);
  });
});

describe("team-member billable rates", () => {
  it("are whole cents, like every hourly rate: more decimals are refused, not rounded (#602)", async () => {
    const path = `/api/team-members/${encodeURIComponent(members.employee.teamId)}`;
    const res = await call(ownerCookie, "PUT", path, { billableRate: 75.555 });
    expect(res.status, JSON.stringify(res.json)).toBe(400);
    expect(res.json.error).toContain("decimals");
    const ok = await call(ownerCookie, "PUT", path, { billableRate: 75.56 });
    expect(ok.json.data.billableRate).toBe(75.56);
    await call(ownerCookie, "PUT", path, { billableRate: 80 });
  });
});
