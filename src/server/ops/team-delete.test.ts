/**
 * Deleting a team member (#347), as FreshBooks does ("View Deleted Team Members", "Team members can
 * be undeleted"): the member can't sign in and leaves the active list, but stays on the books, so
 * their unbilled time keeps their billable rate, reports and the audit log keep their name, and they
 * can be undeleted. Inviting a deleted member's email again brings the same member back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let clientId = "";
let projectId = "";

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

async function inviteAndAccept(email: string, rate: number) {
  const invite = await call(ownerCookie, "POST", "/api/team-members", {
    firstName: "Drew",
    lastName: "Example",
    email,
    role: "employee",
    billableRate: rate,
    assignedProjectIds: [projectId],
    message: "Welcome aboard, see you Monday.",
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  const password = `pw-${crypto.randomUUID()}`;
  t.setCookie("");
  expect((await t.request("POST", "/api/auth/reset-password", { token, password })).status).toBe(
    200,
  );
  return { member: invite.json.data, password, cookie: t.getCookie() };
}

async function previewRates(): Promise<number[]> {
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

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  clientId = (
    await call(ownerCookie, "POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data.sourceId;
  projectId = (
    await call(ownerCookie, "POST", "/api/resources/projects", {
      title: "Support",
      clientSourceId: clientId,
      rate: 50,
      billingMethod: "team_member_rate",
    })
  ).json.data.sourceId;
});

afterAll(() => t?.close());

describe("team member profile", () => {
  it("saves a phone number and home address", async () => {
    const { member } = await inviteAndAccept("lee@example.com", 0);
    const res = await call(ownerCookie, "PUT", `/api/team-members/${member.userSourceId}`, {
      phone: "555-0100",
      address: "1 Example Street, Springfield",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toMatchObject({
      phone: "555-0100",
      address: "1 Example Street, Springfield",
    });
  });
});

describe("deleting a team member", () => {
  it("keeps their rate, name and record, blocks sign-in, and can be undone", async () => {
    const { member, password } = await inviteAndAccept("drew@example.com", 100);
    const logged = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
      duration: 7200,
      isLogged: true,
      startedAt: "2026-12-01T12:00:00",
      identitySourceId: member.userSourceId,
      projectSourceId: projectId,
      clientSourceId: clientId,
    });
    expect(logged.status, JSON.stringify(logged.json)).toBe(201);
    expect(await previewRates()).toEqual([100]);
    t.setCookie("");
    expect(
      (await t.request("POST", "/api/auth/login", { username: "drew@example.com", password }))
        .status,
    ).toBe(200);

    const del = await call(ownerCookie, "DELETE", `/api/team-members/${member.userSourceId}`);
    expect(del.json).toEqual({ ok: true });

    // Their unbilled time still bills at their rate, not the project's.
    expect(await previewRates()).toEqual([100]);

    // Still on the team list, as Deleted (the deleted view), with no password.
    const list = (await call(ownerCookie, "GET", "/api/team-members")).json.data as Array<
      Record<string, unknown>
    >;
    const deleted = list.find((m) => m.userSourceId === member.userSourceId)!;
    expect(deleted).toMatchObject({
      status: "Deleted",
      visibilityState: 2,
      active: false,
      hasPassword: false,
      fullName: "Drew Example",
    });

    // They can't sign in.
    t.setCookie("");
    const login = await t.request("POST", "/api/auth/login", {
      username: "drew@example.com",
      password,
    });
    expect(login.status).not.toBe(200);

    // Reports and the audit log keep their name, and the delete entry says who was removed.
    const util = await call(ownerCookie, "GET", "/api/reports/team-utilization");
    expect(JSON.stringify(util.json)).toContain("Drew Example");
    expect(JSON.stringify(util.json)).not.toContain("Team member user-");
    const audit = await call(ownerCookie, "GET", "/api/reports/audit-log");
    expect(JSON.stringify(audit.json)).toContain("Drew Example");

    // Undelete: back on the active list, Invited (deleting removed their password).
    const undelete = await call(ownerCookie, "PUT", `/api/team-members/${member.userSourceId}`, {
      status: "Active",
    });
    expect(undelete.status, JSON.stringify(undelete.json)).toBe(200);
    expect(undelete.json.data).toMatchObject({ status: "Invited", visibilityState: 0 });
    const resend = await call(
      ownerCookie,
      "POST",
      `/api/team-members/${member.userSourceId}/invite`,
    );
    expect(resend.status, JSON.stringify(resend.json)).toBe(200);
    expect(resend.json.inviteUrl).toMatch(/invite=1/);
  });

  it("a PUT to status Deleted moves the member to the deleted view", async () => {
    const { member } = await inviteAndAccept("sam@example.com", 0);
    const res = await call(ownerCookie, "PUT", `/api/team-members/${member.userSourceId}`, {
      status: "Deleted",
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ status: "Deleted", visibilityState: 2 });
  });

  it("inviting a deleted member's email again brings the same member back", async () => {
    const { member } = await inviteAndAccept("kim@example.com", 70);
    await call(ownerCookie, "DELETE", `/api/team-members/${member.userSourceId}`);
    const again = await call(ownerCookie, "POST", "/api/team-members", {
      firstName: "Kim",
      lastName: "Example",
      email: "KIM@example.com",
      role: "employee",
      billableRate: 75,
    });
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    expect(again.json.data).toMatchObject({
      userSourceId: member.userSourceId,
      status: "Invited",
      visibilityState: 0,
      billableRate: 75,
      firstName: "Kim",
    });
    const list = (await call(ownerCookie, "GET", "/api/team-members")).json.data as Array<
      Record<string, unknown>
    >;
    expect(list.filter((m) => m.email === "kim@example.com")).toHaveLength(1);
  });
});
