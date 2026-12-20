// #588: Time Entry Details has a Team Member column and filter, and a deleted member's time keeps
// their name and can still be filtered to (FreshBooks: "How does archive or delete work?").
// Fictional data only.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let ownerId = "";
let memberId = "";
let memberCookie = "";

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

async function logTime(identity: string, note: string) {
  const res = await call(ownerCookie, "POST", "/api/resources/timeEntries", {
    duration: 3600,
    isLogged: true,
    startedAt: "2026-12-01T12:00:00",
    identitySourceId: identity,
    note,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
}

const report = async (cookie: string, query = "") => {
  const res = await call(
    cookie,
    "GET",
    `/api/reports/time-entry-details?start=2026-01-01&end=2026-12-31${query}`,
  );
  return res;
};

const lines = (json: { rows: Array<{ kind: string; label: string; cells: unknown[] }> }) =>
  json.rows.filter((r) => r.kind === "line").map((r) => [r.cells[0], r.cells[4]]);

beforeAll(async () => {
  t = createTestApp();
  const setup = await t.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(setup.status).toBe(200);
  ownerCookie = t.getCookie();
  ownerId = (await call(ownerCookie, "GET", "/api/team-members")).json.data[0].userSourceId;
  const invite = await call(ownerCookie, "POST", "/api/team-members", {
    firstName: "Robin",
    lastName: "Example",
    email: "robin@example.com",
    role: "employee",
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  memberId = invite.json.data.userSourceId;
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  await t.request("POST", "/api/auth/reset-password", { token, password: "pw-robin-example-1" });
  memberCookie = t.getCookie();
  await logTime(ownerId, "Owner work");
  await logTime(memberId, "Robin work");
});

afterAll(() => t?.close());

describe("Time Entry Details team member (#588)", () => {
  it("shows each entry's team member and filters to one", async () => {
    const all = await report(ownerCookie);
    expect(all.status, JSON.stringify(all.json)).toBe(200);
    expect(all.json.columns[1]).toMatchObject({ key: "member", label: "Team Member" });
    expect(lines(all.json)).toEqual(
      expect.arrayContaining([
        ["Jane Doe", "Owner work"],
        ["Robin Example", "Robin work"],
      ]),
    );
    const one = await report(ownerCookie, `&teamMember=${memberId}`);
    expect(lines(one.json)).toEqual([["Robin Example", "Robin work"]]);
    expect(one.json.teamMembers.map((m: { value: string }) => m.value)).toEqual(
      expect.arrayContaining([ownerId, memberId]),
    );
  });

  it("shows a member who sees only their own time only their own entries", async () => {
    const res = await report(memberCookie);
    // Employees have no Reports module by default; when they do, they see only their own time.
    if (res.status === 200) {
      expect(lines(res.json).map((l) => l[1])).toEqual(["Robin work"]);
      expect(res.json.teamMembers.map((m: { value: string }) => m.value)).toEqual([memberId]);
    } else expect(res.status).toBe(403);
  });

  it("keeps a deleted member's name on their time and in the filter", async () => {
    const del = await call(ownerCookie, "DELETE", `/api/team-members/${memberId}`);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    const one = await report(ownerCookie, `&teamMember=${memberId}`);
    expect(lines(one.json)).toEqual([["Robin Example (deleted)", "Robin work"]]);
    expect(one.json.teamMembers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: memberId, label: "Robin Example (deleted)" }),
      ]),
    );
  });
});
