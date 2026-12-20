// Project team (FreshBooks: Projects → project → Team, add or remove team members). A member's
// projects live on their team member record (assignedProjectIds, PUT /api/team-members/:id), so
// changing a project's team updates each member whose assignment changed.

export type TeamRecord = {
  sourceId?: unknown;
  userSourceId?: unknown;
  assignedProjectIds?: unknown;
};

export function assignedProjects(member: TeamRecord): string[] {
  return Array.isArray(member.assignedProjectIds) ? member.assignedProjectIds.map(String) : [];
}

/** Whether the member is assigned to the project. */
export function onProject(member: TeamRecord, projectId: string): boolean {
  return assignedProjects(member).includes(projectId);
}

/**
 * The team member updates that make `picked` (user ids) the project's assigned team: members added
 * get the project appended, members removed lose it. Members whose assignment doesn't change are
 * left out, and so are their other projects.
 */
export function projectTeamChanges(
  members: TeamRecord[],
  projectId: string,
  picked: ReadonlySet<string>,
): Array<{ sourceId: string; userSourceId: string; assignedProjectIds: string[] }> {
  const out: Array<{ sourceId: string; userSourceId: string; assignedProjectIds: string[] }> = [];
  for (const m of members) {
    const userSourceId = String(m.userSourceId ?? "");
    const sourceId = String(m.sourceId ?? userSourceId);
    if (!userSourceId) continue;
    const current = assignedProjects(m);
    const was = current.includes(projectId);
    const now = picked.has(userSourceId);
    if (was === now) continue;
    out.push({
      sourceId,
      userSourceId,
      assignedProjectIds: now ? [...current, projectId] : current.filter((id) => id !== projectId),
    });
  }
  return out;
}

/** The roles the team picker filters by (FreshBooks' project team picker: filter by role). */
export const TEAM_ROLE_FILTERS = [
  { value: "", label: "All roles" },
  { value: "owner", label: "Owner" },
  { value: "admin", label: "Admin" },
  { value: "manager", label: "Manager" },
  { value: "employee", label: "Employee" },
  { value: "contractor", label: "Contractor" },
  { value: "accountant", label: "Accountant" },
] as const;

export type PickerMember = TeamRecord & {
  role?: unknown;
  roleLabel?: unknown;
  fullName?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  email?: unknown;
};

/** The members matching the search (name or email) and role ("" = every role). */
export function filterTeamMembers<T extends PickerMember>(
  members: T[],
  search: string,
  role: string,
): T[] {
  const q = search.trim().toLowerCase();
  return members.filter((m) => {
    if (role && String(m.role ?? "").toLowerCase() !== role) return false;
    if (!q) return true;
    const name =
      String(m.fullName ?? "").trim() || [m.firstName, m.lastName].filter(Boolean).join(" ");
    return [name, String(m.email ?? "")].some((v) => v.toLowerCase().includes(q));
  });
}

/**
 * Select All / Clear for the rows shown: every shown member is added to (or taken off) `picked`;
 * members filtered out keep their choice, and `locked` ids (the project manager) stay on.
 */
export function setShownMembers(
  picked: ReadonlySet<string>,
  shown: PickerMember[],
  on: boolean,
  locked: ReadonlySet<string> = new Set(),
): Set<string> {
  const next = new Set(picked);
  for (const m of shown) {
    const id = String(m.userSourceId ?? "");
    if (!id || locked.has(id)) continue;
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
}
