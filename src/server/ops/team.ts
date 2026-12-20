/**
 * Team members and roles (RBAC): the /api/team-members/* endpoints.
 *
 * The coarse check (module + "may mutate team members") runs in executeOp through
 * checkApiEndpointPermission. Each op then checks the specific capability and the role rules
 * (nobody assigns a role above their own, only owners touch owners, the last owner stays).
 */
import { diffValues } from "../../shared/audit-changes";
import { inArray } from "drizzle-orm";
import { projects } from "../../db/schema";
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import type { AuthInfo } from "../app-context";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  ROLE_DEFINITIONS,
  authorizeTeamMemberChange,
  createTeamMemberRecord,
  deleteTeamMemberRecord,
  findTeamMemberByIdentifier,
  listTeamMembers,
  normalizeRoleName,
  parseRoleName,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { ResolvedPermissions, TeamMemberRecord } from "../services/auth-service";
import { TeamMemberError } from "../services/auth-service";
import { EmailNotConfiguredError, isEmailConfigured, sendEmail } from "../services/email-service";
import { pauseRecurringExpensesOf, stopRecurringExpensesOf } from "../recurring/recurring-expenses";
import { getBusinessProfile } from "../settings-store";
import { businessLinkParam } from "../business-context";
import { emailLinkBase, INACTIVE_STATUSES } from "./session";
import {
  applyProfileRatesToProjects,
  freezeMemberRates,
  memberProjectIds,
  snapshotMemberRates,
} from "../repositories/project-member-rates";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

type Capability = keyof ResolvedPermissions["capabilities"];

/**
 * "[Person] added you to the project [Project]" (FreshBooks, #571): one `project.member_added` per
 * project newly assigned to `member`, for their bell, email and push only (`recipientUserSourceId`).
 */
function recordProjectsAdded(
  ctx: OpContext,
  auth: AuthInfo,
  before: string[],
  member: TeamMemberRecord,
): void {
  if (member.status !== "Active" && member.status !== "Invited") return;
  if (member.userSourceId === auth.userSourceId) return;
  const had = new Set(before);
  const added = member.assignedProjectIds.filter((id) => !had.has(id));
  if (!added.length) return;
  const found = new Map(
    ctx.db
      .select({ sourceId: projects.sourceId, title: projects.title })
      .from(projects)
      .where(inArray(projects.sourceId, added.slice(0, 100)))
      .all()
      .map((p) => [p.sourceId, p.title]),
  );
  for (const projectSourceId of added) {
    if (!found.has(projectSourceId)) continue;
    ctx.services.recordEvent("project.member_added", "team-api", {
      userSourceId: auth.userSourceId,
      actorName: auth.member.fullName || auth.member.email,
      recipientUserSourceId: member.userSourceId,
      projectSourceId,
      projectTitle: found.get(projectSourceId) ?? "",
    });
  }
}

/** Any JSON object. The services sanitize and allowlist the fields they use. */
export const JsonObject = z.record(z.string(), z.unknown());

export const MemberIdInput = z.object({ sourceId: z.string().trim().min(1).max(200) });
export const MemberBodyInput = MemberIdInput.extend({ body: JsonObject.default({}) });

function requireCapability(ctx: OpContext, capability: Capability, message: string): AuthInfo {
  const auth = ctx.session!;
  if (!auth.member.permissions.capabilities[capability]) throw new OpError(403, message);
  return auth;
}

/** 400 for a role that isn't one (instead of quietly making the member an employee). */
function assertValidRole(value: unknown): void {
  if (value === undefined || value === null || value === "") return;
  if (!parseRoleName(value)) {
    throw new OpError(
      400,
      `Unknown role '${String(value).slice(0, 40)}'. Use one of: ${Object.keys(ROLE_DEFINITIONS).join(", ")}`,
    );
  }
}

/** The member fields whose before and after go in the audit log (team_members.update). */
const MEMBER_AUDIT_FIELDS = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "address",
  "jobTitle",
  "role",
  "status",
  "billableRate",
  "costRate",
  "capacityHours",
  "currencyCode",
  "clientAccess",
] as const;

/** Cost rates are for owners and admins (members who edit the team), as in FreshBooks. */
function seesCostRates(ctx: OpContext): boolean {
  return ctx.session?.member.permissions.capabilities.canEditTeamRoles === true;
}

/**
 * The member as the caller may see it: no cost rate for members who don't manage the team. Team
 * editors also get `rateProjectIds`: the projects a profile rate change keeps the old rate on
 * (assigned, or with time logged by them), so the form can offer to apply the new rate there (#728).
 */
function visibleMember(
  ctx: OpContext,
  member: TeamMemberRecord,
): TeamMemberRecord & { rateProjectIds?: string[] } {
  if (!seesCostRates(ctx)) return { ...member, costRate: 0 };
  let rateProjectIds: string[] = [];
  try {
    rateProjectIds = [...memberProjectIds(ctx.db, member)];
  } catch {
    // No time tables yet (fresh install): only the assigned projects.
    rateProjectIds = member.assignedProjectIds.filter(Boolean);
  }
  return { ...member, rateProjectIds };
}

/**
 * Keeps project rates going forward (#559): a project the member joins gets their current profile
 * rates; a profile rate change keeps the old rate on the projects they're already on, unless
 * `applyRatesToExistingProjects` is true (the editor's explicit choice to re-price their unbilled
 * time on every project). Time already on an invoice keeps its invoiced amount either way.
 */
function syncProjectRates(
  ctx: OpContext,
  before: TeamMemberRecord | null,
  after: TeamMemberRecord,
  body: Record<string, unknown>,
): void {
  const joined = after.assignedProjectIds.filter(
    (id) => !before || !before.assignedProjectIds.includes(id),
  );
  if (before) {
    const changing = {
      billable: before.billableRate !== after.billableRate,
      cost: before.costRate !== after.costRate,
    };
    if (changing.billable || changing.cost) {
      if (body.applyRatesToExistingProjects === true) {
        applyProfileRatesToProjects(ctx.db, after.userSourceId, changing);
      } else {
        const existing = memberProjectIds(ctx.db, before);
        for (const id of joined) existing.delete(id);
        freezeMemberRates(ctx.db, before, changing, existing);
      }
    }
  }
  snapshotMemberRates(ctx.db, after, joined);
}

function findMember(ctx: OpContext, sourceId: string): TeamMemberRecord {
  const found = findTeamMemberByIdentifier(ctx.db, sourceId);
  if (!found) throw new OpError(404, "Team member not found");
  return found.member;
}

/** Owners may grant anything; everyone else is capped at their own permissions. */
const ceilingFor = (auth: AuthInfo) =>
  auth.member.role === "owner" ? null : auth.member.permissions;

/**
 * The service's own validation errors (bad email, duplicate, last owner) are the caller's problem
 * and keep their message. Anything else (a database error) is rethrown as is, so errorToResult
 * logs it and answers "Internal server error" in production rather than showing its text.
 */
function asBadRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof TeamMemberError) throw new OpError(err.status, err.message);
    throw err;
  }
}

/** Creates a one-time invite link and emails it when email is configured. The link is also returned to the inviter. */
async function sendInvite(
  ctx: OpContext,
  inviter: TeamMemberRecord,
  member: TeamMemberRecord,
  personalMessage = "",
) {
  // Someone who already has a login of their own (a password, or another business) is never sent a
  // set-password link by a business: only the invitation in their switcher, which they accept
  // signed in as themselves.
  if (await ctx.services.identity.hasEstablishedLogin(member.userSourceId))
    return sendJoinNotice(ctx, inviter, member, personalMessage);
  const { token } = await ctx.services.identity.createUserToken(member.userSourceId, "invite");
  const base = emailLinkBase(ctx.env, ctx.request, true)!;
  const inviteUrl = `${base}/login?reset=${encodeURIComponent(token)}&invite=1${businessLinkParam(ctx.sqlite)}`;
  let emailSent = false;
  let emailError: string | null = null;
  if (isEmailConfigured(ctx.db)) {
    const businessName = getBusinessProfile(ctx.db).name;
    try {
      await sendEmail(ctx.db, {
        entityType: "team_invite",
        entitySourceId: member.sourceId,
        toEmail: member.email,
        subject: `${inviter.fullName || "A teammate"} invited you to ${businessName || APP_NAME}`,
        body: `Hi ${member.firstName || "there"},\n\n${inviter.fullName || "A teammate"} has invited you to join ${
          businessName || "their business"
        } on ${APP_NAME} as ${member.roleLabel}.\n\n${personalMessage ? `${personalMessage}\n\n` : ""}Set your password and sign in here:\n\n${inviteUrl}\n\nThis link works once and expires in 7 days.\n\n${APP_NAME}`,
        attachPdf: false,
      });
      emailSent = true;
      // Using a link that reached their inbox also confirms the address (#831).
      await ctx.services.identity.noteInviteEmailed(token, member.email);
    } catch (err) {
      emailError = err instanceof Error ? err.message : String(err);
    }
  } else {
    emailError = new EmailNotConfiguredError(ctx.db).message;
  }
  // In production the link is shown to the inviter only when it couldn't be emailed (a development
  // server, which only logs email, shows it always).
  return { ...(emailSent && ctx.env.production ? {} : { inviteUrl }), emailSent, emailError };
}

/**
 * Someone who already has a login (in another business) is invited without a second one: the
 * invitation waits in their business switcher (FreshBooks: "You've been added to …"), and an email
 * tells them. No set-password link.
 */
async function sendJoinNotice(
  ctx: OpContext,
  inviter: TeamMemberRecord,
  member: TeamMemberRecord,
  personalMessage = "",
) {
  await ctx.services.identity.inviteMember(member.userSourceId, member.roleLabel);
  const base = emailLinkBase(ctx.env, ctx.request, true)!;
  const signInUrl = `${base}/login`;
  const businessName = getBusinessProfile(ctx.db).name || "their business";
  let emailSent = false;
  let emailError: string | null = null;
  if (isEmailConfigured(ctx.db)) {
    try {
      await sendEmail(ctx.db, {
        entityType: "team_invite",
        entitySourceId: member.sourceId,
        toEmail: member.email,
        subject: `${inviter.fullName || "A teammate"} added you to ${businessName}`,
        body: `Hi ${member.firstName || "there"},\n\n${inviter.fullName || "A teammate"} has invited you to join ${businessName} on ${APP_NAME} as ${member.roleLabel}.\n\n${personalMessage ? `${personalMessage}\n\n` : ""}Sign in with your ${APP_NAME} account and accept the invitation from the business menu:\n\n${signInUrl}\n\n${APP_NAME}`,
        attachPdf: false,
      });
      emailSent = true;
    } catch (err) {
      emailError = err instanceof Error ? err.message : String(err);
    }
  } else {
    emailError = new EmailNotConfiguredError(ctx.db).message;
  }
  // Accepting needs a confirmed sign-in email, and the confirmation link is sent by this
  // business: without email set up here, someone who hasn't confirmed theirs can't join.
  const emailSetupNeeded =
    !isEmailConfigured(ctx.db) &&
    !(await ctx.services.identity.isEmailVerified(member.userSourceId));
  return {
    ...(emailSent ? {} : { inviteUrl: signInUrl }),
    emailSent,
    emailError,
    existingAccount: true,
    emailSetupNeeded,
  };
}

/** The inviter's own note for the invite email (FreshBooks: "Add a personal message"). */
function inviteMessage(body: Record<string, unknown>): string {
  const raw = typeof body.message === "string" ? body.message : "";
  return raw.replaceAll("\r\n", "\n").trim().slice(0, 2000);
}

/** GET /api/team-members/roles: the role catalogue, module and capability keys. */
export const roles = defineOp({
  access: "session",
  run: () => ({
    ok: true as const,
    data: Object.values(ROLE_DEFINITIONS),
    modules: ALL_MODULE_KEYS,
    capabilities: ALL_CAPABILITY_KEYS,
  }),
});

/** GET /api/team-members */
export const list = defineOp({
  access: "session",
  run: (ctx) => ({
    ok: true as const,
    data: listTeamMembers(ctx.db).map((m) => visibleMember(ctx, m)),
    roles: Object.values(ROLE_DEFINITIONS),
  }),
});

/** GET /api/team-members/:sourceId (user id, membership id, username or email). */
export const get = defineOp({
  access: "session",
  input: MemberIdInput,
  run: (ctx, { sourceId }) => ({
    ok: true as const,
    data: visibleMember(ctx, findMember(ctx, sourceId)),
  }),
});

/** POST /api/team-members: invite a member (status Invited, no password until they accept). 201. */
export const create = defineOp({
  access: "session",
  input: JsonObject,
  run: async (ctx, body) => {
    const auth = requireCapability(
      ctx,
      "canInviteTeamMembers",
      "You do not have permission to invite team members",
    );
    assertValidRole(body.role ?? body.type);
    const role = normalizeRoleName(body.role ?? body.type);
    if (role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can assign the Owner role");
    if (auth.member.role !== "owner" && ROLE_DEFINITIONS[role].level > auth.member.level) {
      throw new OpError(403, "You cannot assign a role higher than your own");
    }
    const fields: Record<string, unknown> = { ...body };
    delete fields.message;
    if (!seesCostRates(ctx)) delete fields.costRate;
    // Inviting a deleted member's email again brings that member back (Invited), so their past
    // time, expenses and name stay linked to one person instead of a new user.
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const deleted = email
      ? listTeamMembers(ctx.db).find(
          (m) => m.status === "Deleted" && m.email.toLowerCase() === email,
        )
      : undefined;
    const existingLogin = email ? await ctx.services.identity.findUserByEmail(email) : null;
    // Someone with a login goes by their own name everywhere (My Account), not the one typed here.
    const ownName = existingLogin ? await ctx.services.identity.nameOf(existingLogin.userId) : null;
    if (ownName) Object.assign(fields, ownName);
    if (deleted && deleted.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can modify another owner");
    const created = deleted
      ? asBadRequest(() =>
          updateTeamMemberRecord(
            ctx.db,
            deleted.userSourceId,
            {
              ...fields,
              role,
              email,
              status: "Invited",
              visibilityState: 0,
              assignedProjectIds: Array.isArray(fields.assignedProjectIds)
                ? fields.assignedProjectIds
                : [],
              customPermissions: fields.customPermissions ?? fields.permissions ?? null,
            },
            { ceiling: ceilingFor(auth) },
          ),
        )
      : asBadRequest(() =>
          createTeamMemberRecord(ctx.db, fields, {
            status: "Invited",
            allowOwner: auth.member.role === "owner",
            ceiling: ceilingFor(auth),
            // Someone who already signs in (to another business) keeps their one login (#290).
            userSourceId: existingLogin?.userId,
          }),
        );
    syncProjectRates(ctx, deleted ?? null, created, fields);
    const invite =
      existingLogin && !deleted
        ? await sendJoinNotice(ctx, auth.member, created, inviteMessage(body))
        : await sendInvite(ctx, auth.member, created, inviteMessage(body));
    recordProjectsAdded(ctx, auth, [], created);
    ctx.services.recordEvent("team_members.create", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: created.sourceId,
      member: created.fullName || created.email,
      role: created.role,
      ...(deleted ? { undeleted: true } : {}),
    });
    ctx.setStatus(201);
    const shown = visibleMember(ctx, created);
    return { ok: true as const, data: shown, member: shown, ...invite };
  },
});

/** POST /api/team-members/:sourceId/invite: send a fresh invite link to a member who has no password yet. */
export const invite = defineOp({
  access: "session",
  input: MemberIdInput.extend({ message: z.string().max(4000).optional() }),
  run: async (ctx, { sourceId, message }) => {
    const auth = requireCapability(
      ctx,
      "canInviteTeamMembers",
      "You do not have permission to invite team members",
    );
    const member = findMember(ctx, sourceId);
    // The invite link signs whoever opens it in as this member, so the same rank rules as a password reset apply.
    if (member.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can invite another owner");
    if (auth.member.role !== "owner" && member.level > auth.member.level) {
      throw new OpError(403, "You cannot invite a member with a higher role than yours");
    }
    if (member.hasPassword)
      throw new OpError(
        400,
        "This member has already set a password. Send a password reset instead.",
      );
    if (member.status === "Deleted")
      throw new OpError(400, "This member was deleted. Undelete them first.");
    return {
      ok: true as const,
      ...(await sendInvite(ctx, auth.member, member, inviteMessage({ message }))),
    };
  },
});

/** POST /api/team-members/:sourceId/reset-password: email the member a password reset link. 503 without email. */
export const sendPasswordReset = defineOp({
  access: "session",
  input: MemberIdInput,
  run: async (ctx, { sourceId }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to manage team members",
    );
    const member = findMember(ctx, sourceId);
    if (member.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can modify another owner");
    if (auth.member.role !== "owner" && member.level > auth.member.level) {
      throw new OpError(403, "You cannot modify a member with a higher role than yours");
    }
    // A login shared with other businesses is the person's own (#831): they reset it themselves,
    // from the sign-in page, and no business sends them a link.
    const here = await ctx.services.identity.businessId();
    const shared = (await ctx.services.identity.listBusinessesOf(member.userSourceId)).some(
      (b) => b.status === "active" && b.businessId !== here,
    );
    if (shared)
      throw new OpError(
        400,
        `${member.fullName || "This person"} signs in to other businesses too, so they reset their own password: "Forgot password?" on the sign-in page.`,
      );
    if (!isEmailConfigured(ctx.db)) throw new EmailNotConfiguredError(ctx.db);
    const base = emailLinkBase(ctx.env, ctx.request, true)!;
    const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
    if (loginEmail?.endsWith("@users.invalid"))
      throw new OpError(400, "This person has no sign-in email of their own to send a reset to.");
    const { token } = await ctx.services.identity.createUserToken(member.userSourceId, "reset");
    await sendEmail(ctx.db, {
      entityType: "auth_password_reset",
      entitySourceId: member.userSourceId,
      // Always to the address the person signs in with, never one a business set for them.
      toEmail: loginEmail ?? member.email,
      subject: `Reset your ${APP_NAME} password`,
      body: `Hi ${member.firstName || "there"},\n\n${auth.member.fullName} sent you a link to set a new ${APP_NAME} password:\n\n${base}/login?reset=${encodeURIComponent(token)}${businessLinkParam(ctx.sqlite)}\n\nThe link works once and expires in 30 minutes.\n\n${APP_NAME}`,
      attachPdf: false,
    });
    return { ok: true as const, emailSent: true };
  },
});

/**
 * A person's name and sign-in email: the same in every business, changed only in My Account (#729,
 * #753). Phone and address stay editable here, like the rest of the team record.
 */
const PERSONAL_FIELDS = ["firstName", "lastName", "email"] as const;

/**
 * Once someone has a login of their own (a password, or another business), their name and email are theirs (FreshBooks: only
 * the team member edits them, from My Account). A team edit that changes them is refused, so no
 * business's copy drifts from the others; the same values (a form saved as it was) pass.
 */
async function refusePersonalChanges(
  ctx: OpContext,
  auth: AuthInfo,
  member: TeamMemberRecord,
  body: Record<string, unknown>,
): Promise<void> {
  const changed = PERSONAL_FIELDS.filter((field) => {
    if (body[field] === undefined) return false;
    const next = String(body[field] ?? "").trim();
    const current = String(member[field] ?? "").trim();
    return field === "email" ? next.toLowerCase() !== current.toLowerCase() : next !== current;
  });
  if (!changed.length || !(await ctx.services.identity.hasEstablishedLogin(member.userSourceId)))
    return;
  throw new OpError(
    400,
    member.userSourceId === auth.userSourceId
      ? "Change your name and email in My Account."
      : `${member.fullName || "This member"} changes their name and email in My Account.`,
    { fields: changed },
  );
}

/** PUT /api/team-members/:sourceId: edit a member (role, status, details). Disabling signs them out. */
export const update = defineOp({
  access: "session",
  input: MemberBodyInput,
  run: async (ctx, { sourceId, body }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to edit team members",
    );
    assertValidRole(body.role);
    const member = findMember(ctx, sourceId);
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, body);
    if (denied) throw new OpError(403, denied);
    // A login's sign-in email is the person's own: they change it in My Account (#729).
    const newEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : null;
    if (
      newEmail !== null &&
      newEmail !== member.email.toLowerCase() &&
      (await ctx.services.identity.hasEstablishedLogin(member.userSourceId))
    )
      throw new OpError(
        400,
        "This person signs in with their own email. They can change it in My Account.",
      );
    await refusePersonalChanges(ctx, auth, member, body);
    const updated = asBadRequest(() =>
      updateTeamMemberRecord(ctx.db, member.userSourceId, body, { ceiling: ceilingFor(auth) }),
    );
    syncProjectRates(ctx, member, updated, body);
    await syncMembershipRole(ctx, updated);
    // A suspended, archived or deleted member loses every way into this business: its personal
    // access tokens and connected apps, and their requests here are refused. Their sign-in stays
    // for their other businesses (#814). (Tokens are not restored on reactivation.)
    if (INACTIVE_STATUSES.has(updated.status))
      await ctx.services.identity.cutAccess(updated.userSourceId);
    // Deleted means gone from the team: their recurring expenses are deleted, like FreshBooks.
    // Archiving can be undone, so it only pauses them (#315). A suspension keeps their schedule.
    if (updated.status === "Deleted") stopMemberRecurringExpenses(ctx, updated);
    else if (updated.status === "Archived" && member.status !== "Archived") {
      const paused = pauseRecurringExpensesOf(ctx, [updated.userSourceId]);
      if (paused.length) {
        ctx.services.recordEvent("recurring_expenses.member_archived", "team-api", {
          memberSourceId: updated.sourceId,
          recurringExpenses: paused,
        });
      }
    }
    recordProjectsAdded(ctx, auth, member.assignedProjectIds, updated);
    ctx.services.recordEvent("team_members.update", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: updated.sourceId,
      member: updated.fullName || updated.email,
      fields: Object.keys(body),
      changes: diffValues(
        member as unknown as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
        MEMBER_AUDIT_FIELDS,
      ),
    });
    const shown = visibleMember(ctx, updated);
    return { ok: true as const, data: shown, member: shown };
  },
});

/**
 * POST/PUT /api/team-members/:sourceId/permissions: set a member's role and custom permissions.
 * Body: `{ role?, customPermissions? , resetToDefault? }`, or the custom permissions object itself.
 */
export const updatePermissions = defineOp({
  access: "session",
  input: MemberBodyInput,
  run: async (ctx, { sourceId, body }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to modify member access",
    );
    assertValidRole(body.role);
    const member = findMember(ctx, sourceId);
    const isObject = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    const change: Record<string, unknown> = {
      ...(body.role ? { role: body.role } : {}),
      customPermissions:
        body.resetToDefault === true
          ? null
          : isObject(body.customPermissions)
            ? body.customPermissions
            : body,
    };
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, change);
    if (denied) throw new OpError(403, denied);
    const updated = asBadRequest(() =>
      updateTeamMemberRecord(ctx.db, member.userSourceId, change, { ceiling: ceilingFor(auth) }),
    );
    await syncMembershipRole(ctx, updated);
    ctx.services.recordEvent("team_members.permissions.update", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: updated.sourceId,
      member: updated.fullName || updated.email,
      changes: diffValues(
        member as unknown as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
        ["role", "customPermissions"],
      ),
    });
    return { ok: true as const, data: updated, permissions: updated.permissions };
  },
});

/**
 * The role the directory keeps with the person's membership (the switcher, and who may create a
 * business: an Owner of at least one), updated with the change. A suspended, archived or deleted
 * member has none: they can't act as this business's owner.
 */
async function syncMembershipRole(ctx: OpContext, after: TeamMemberRecord): Promise<void> {
  const label = INACTIVE_STATUSES.has(after.status) ? null : after.roleLabel;
  await ctx.services.identity.setMembershipRole(after.userSourceId, label);
}

/**
 * A member deleted from the team: their recurring expenses are deleted, as FreshBooks does. The
 * expenses those already created stay.
 */
function stopMemberRecurringExpenses(ctx: OpContext, member: TeamMemberRecord): void {
  const removed = stopRecurringExpensesOf(ctx, [member.userSourceId]);
  if (removed.length) {
    ctx.services.recordEvent("recurring_expenses.member_removed", "team-api", {
      memberSourceId: member.sourceId,
      recurringExpenses: removed,
    });
  }
}

/**
 * DELETE /api/team-members/:sourceId: deletes the member from the team. Their password, sessions
 * and tokens go; the member record stays (status Deleted) so their time keeps its rate and their
 * name, and they can be undeleted (PUT status Active), as in FreshBooks.
 */
export const remove = defineOp({
  access: "session",
  input: MemberIdInput,
  run: async (ctx, { sourceId }) => {
    const auth = requireCapability(
      ctx,
      "canDeleteTeamMembers",
      "You do not have permission to delete team members",
    );
    const member = findMember(ctx, sourceId);
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, {}, "delete");
    if (denied) throw new OpError(403, denied);
    const deleted = asBadRequest(() => deleteTeamMemberRecord(ctx.db, member.userSourceId));
    await ctx.services.identity.removeMember(deleted.userSourceId);
    stopMemberRecurringExpenses(ctx, deleted);
    ctx.services.recordEvent("team_members.delete", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: deleted.sourceId,
      member: deleted.fullName || deleted.email,
      email: deleted.email,
      role: deleted.role,
    });
    return { ok: true as const };
  },
});
