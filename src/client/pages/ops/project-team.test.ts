import { describe, expect, it } from "vite-plus/test";
import { filterTeamMembers, projectTeamChanges, setShownMembers } from "./project-team";

describe("projectTeamChanges", () => {
  const members = [
    { sourceId: "m1", userSourceId: "u1", assignedProjectIds: ["5"] },
    { sourceId: "m2", userSourceId: "u2", assignedProjectIds: ["5", "7"] },
    { sourceId: "m3", userSourceId: "u3" },
  ];

  it("adds and removes only the project, keeping members' other projects", () => {
    const changes = projectTeamChanges(members, "7", new Set(["u1", "u3"]));
    expect(changes).toEqual([
      { sourceId: "m1", userSourceId: "u1", assignedProjectIds: ["5", "7"] },
      { sourceId: "m2", userSourceId: "u2", assignedProjectIds: ["5"] },
      { sourceId: "m3", userSourceId: "u3", assignedProjectIds: ["7"] },
    ]);
  });

  it("leaves unchanged members out", () => {
    expect(projectTeamChanges(members, "5", new Set(["u1", "u2"]))).toEqual([]);
  });
});

describe("team picker search, role filter and Select All", () => {
  const team = [
    { userSourceId: "u1", fullName: "Jane Doe", email: "jane@example.com", role: "employee" },
    { userSourceId: "u2", fullName: "Sam Lee", email: "sam@example.com", role: "contractor" },
    {
      userSourceId: "u3",
      firstName: "Alex",
      lastName: "Kim",
      email: "alex@example.com",
      role: "employee",
    },
  ];

  it("filters by name or email and by role", () => {
    expect(filterTeamMembers(team, "jane", "").map((m) => m.userSourceId)).toEqual(["u1"]);
    expect(filterTeamMembers(team, "EXAMPLE.com", "employee").map((m) => m.userSourceId)).toEqual([
      "u1",
      "u3",
    ]);
    expect(filterTeamMembers(team, "alex kim", "").map((m) => m.userSourceId)).toEqual(["u3"]);
    expect(filterTeamMembers(team, "", "contractor").map((m) => m.userSourceId)).toEqual(["u2"]);
  });

  it("selects or clears only the shown members, keeping the locked project manager", () => {
    const shown = filterTeamMembers(team, "", "employee");
    expect([...setShownMembers(new Set(["u2"]), shown, true)].sort()).toEqual(["u1", "u2", "u3"]);
    expect(
      [...setShownMembers(new Set(["u1", "u2", "u3"]), shown, false, new Set(["u3"]))].sort(),
    ).toEqual(["u2", "u3"]);
  });
});
