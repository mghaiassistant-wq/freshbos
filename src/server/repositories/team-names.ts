/**
 * Team members' display names for the records a member may already see: who logged a time entry,
 * a project's manager and its team. FreshBooks shows these to everyone on a project, including a
 * contractor or employee who manages it ("Project Managers", https://support.freshbooks.com/hc/en-us/articles/360004026291),
 * but those roles can't open Team Members. So the names travel with the records: names only, never
 * emails, roles or permissions, and the Team Members endpoint stays closed to them.
 */
import type { DatabaseClient } from "../../db/client";
import { memberships, users } from "../../db/schema";

export type TeamMemberName = { userSourceId: string; name: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A member's display name: first and last name, else their username. Never their email. */
export function memberName(user: {
  firstName: string | null;
  lastName: string | null;
  rawJson: unknown;
}): string {
  const raw = isRecord(user.rawJson) ? user.rawJson : {};
  return (
    [text(user.firstName), text(user.lastName)].filter(Boolean).join(" ") ||
    text(raw.username) ||
    "Team member"
  );
}

/** Deleted from the team (status Deleted, visibility 2), read as the team member record does. */
function isDeleted(own: Record<string, unknown>, user: Record<string, unknown>): boolean {
  if (user.deleted === true) return true;
  const vis = Number(
    own.visibilityState ?? own.vis_state ?? user.visibilityState ?? user.vis_state,
  );
  const status = String(own.status ?? user.status ?? "").toLowerCase();
  return vis === 2 || status === "deleted";
}

/**
 * Looks up names (by user source id or team member source id) and project teams: members assigned to
 * the project in Team → member → projects, plus its project manager.
 */
export function teamNames(db: DatabaseClient) {
  const allUsers = db
    .select({
      sourceId: users.sourceId,
      firstName: users.firstName,
      lastName: users.lastName,
      rawJson: users.rawJson,
    })
    .from(users)
    .all();
  const allMemberships = db
    .select({ userSourceId: memberships.userSourceId, rawJson: memberships.rawJson })
    .from(memberships)
    .all();

  const names = new Map<string, string>();
  const assigned = new Map<string, string[]>();
  // Deleted members keep their name on their time, but leave every project's team (#684).
  const deleted = new Set<string>();
  const userRaw = new Map<string, Record<string, unknown>>();
  for (const u of allUsers) {
    names.set(u.sourceId, memberName(u));
    const raw = isRecord(u.rawJson) ? u.rawJson : {};
    userRaw.set(u.sourceId, raw);
    if (isDeleted(raw, raw)) deleted.add(u.sourceId);
    if (raw.deleted === true) continue;
    if (Array.isArray(raw.assignedProjectIds))
      assigned.set(u.sourceId, raw.assignedProjectIds.map(String));
  }
  for (const m of allMemberships) {
    const raw = isRecord(m.rawJson) ? m.rawJson : {};
    const name = names.get(m.userSourceId);
    if (name && typeof raw.sourceId === "string") names.set(raw.sourceId, name);
    // The membership's status and list win over the user's, as in the team member record.
    if (names.has(m.userSourceId)) {
      if (isDeleted(raw, userRaw.get(m.userSourceId) ?? {})) deleted.add(m.userSourceId);
      else deleted.delete(m.userSourceId);
    }
    if (Array.isArray(raw.assignedProjectIds) && names.has(m.userSourceId))
      assigned.set(m.userSourceId, raw.assignedProjectIds.map(String));
  }

  const nameOf = (id: string | null | undefined): string | null =>
    id ? (names.get(String(id)) ?? null) : null;

  const teamOf = (projectSourceId: string, managerId: string | null | undefined) => {
    const team: TeamMemberName[] = [];
    const seen = new Set<string>();
    const add = (userSourceId: string) => {
      const name = names.get(userSourceId);
      if (!name || seen.has(userSourceId) || deleted.has(userSourceId)) return;
      seen.add(userSourceId);
      team.push({ userSourceId, name });
    };
    if (managerId) add(String(managerId));
    for (const [userSourceId, ids] of assigned)
      if (ids.includes(projectSourceId)) add(userSourceId);
    return team;
  };

  return { nameOf, teamOf };
}
