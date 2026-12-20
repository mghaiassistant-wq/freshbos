/**
 * What the signed-in member may change about another team member, in the Team page's dialogs.
 * Mirrors the server's checks (src/server/ops/team.ts and authorizeTeamMemberChange in
 * src/server/services/auth-service.ts), so the UI shows read-only what saving would refuse.
 * Plain code, safe for client and server.
 */

export type TeamEditor = {
  userSourceId: string;
  role: string;
  level: number;
  capabilities: Record<string, boolean | undefined>;
};

export type TeamTarget = { userSourceId?: string; roleKey: string; level: number };

export type TeamMemberEditAccess = {
  /** Profile, status and the rest of the dialog can be saved. */
  canEdit: boolean;
  /** Role, module access, capabilities and client access can be changed. */
  canEditAccess: boolean;
  /** Why the dialog (or its access part) is read-only, for a note in the dialog. */
  reason?: string;
};

export function teamMemberEditAccess(editor: TeamEditor, target: TeamTarget): TeamMemberEditAccess {
  const isOwner = editor.role === "owner";
  const isSelf = Boolean(target.userSourceId) && editor.userSourceId === target.userSourceId;
  const readOnly = (reason: string) => ({ canEdit: false, canEditAccess: false, reason });
  if (!isOwner && editor.capabilities.canEditTeamRoles !== true)
    return readOnly("Your role can view team members but not change them.");
  if (target.roleKey === "owner" && !isOwner)
    return readOnly("Only an owner can change another owner.");
  if (!isOwner && !isSelf && target.level > editor.level)
    return readOnly("You can't change a member with a higher role than yours.");
  if (isSelf)
    return {
      canEdit: true,
      canEditAccess: false,
      reason: "You can't change your own role or access.",
    };
  return { canEdit: true, canEditAccess: true };
}
