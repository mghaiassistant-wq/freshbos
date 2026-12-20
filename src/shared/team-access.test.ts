import { describe, expect, it } from "vite-plus/test";
import { ROLE_DEFINITIONS } from "./roles";
import type { RoleName } from "./roles";
import { teamMemberEditAccess } from "./team-access";

const editor = (role: RoleName, userSourceId = "me") => ({
  userSourceId,
  role,
  level: ROLE_DEFINITIONS[role].level,
  capabilities: ROLE_DEFINITIONS[role].capabilities,
});
const target = (roleKey: RoleName, userSourceId = "them") => ({
  userSourceId,
  roleKey,
  level: ROLE_DEFINITIONS[roleKey].level,
});

describe("teamMemberEditAccess", () => {
  it("shows managers every member read-only (they can't edit team roles)", () => {
    for (const role of ["employee", "contractor", "accountant", "manager", "admin"] as const) {
      expect(teamMemberEditAccess(editor("manager"), target(role))).toMatchObject({
        canEdit: false,
        canEditAccess: false,
      });
    }
    expect(teamMemberEditAccess(editor("manager"), target("employee")).reason).toMatch(/view/);
  });

  it("lets admins change non-owners, but not owners", () => {
    expect(teamMemberEditAccess(editor("admin"), target("employee"))).toEqual({
      canEdit: true,
      canEditAccess: true,
    });
    expect(teamMemberEditAccess(editor("admin"), target("admin"))).toMatchObject({
      canEdit: true,
      canEditAccess: true,
    });
    expect(teamMemberEditAccess(editor("admin"), target("owner"))).toMatchObject({
      canEdit: false,
      canEditAccess: false,
    });
  });

  it("lets owners change everyone, including other owners", () => {
    expect(teamMemberEditAccess(editor("owner"), target("owner"))).toMatchObject({
      canEdit: true,
      canEditAccess: true,
    });
  });

  it("never lets a member change their own role or access", () => {
    expect(teamMemberEditAccess(editor("admin", "me"), target("admin", "me"))).toMatchObject({
      canEdit: true,
      canEditAccess: false,
    });
  });

  it("follows custom permissions: a manager granted team editing can't touch higher roles", () => {
    const manager = {
      ...editor("manager"),
      capabilities: { ...ROLE_DEFINITIONS.manager.capabilities, canEditTeamRoles: true },
    };
    expect(teamMemberEditAccess(manager, target("employee")).canEdit).toBe(true);
    expect(teamMemberEditAccess(manager, target("admin")).canEdit).toBe(false);
  });
});
