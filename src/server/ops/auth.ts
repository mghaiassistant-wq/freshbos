/**
 * Sign-in, sign-out, password reset / invite acceptance and the signed-in user's own profile:
 * the /api/auth/* endpoints. Plus an admin-token op to set a password when an owner is locked out.
 */
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { validatePasswordPolicy } from "../security/passwords";
import {
  activateInvitedMember,
  findLoginMember,
  getTeamMemberByUserId,
  isValidEmail,
  parseSessionTokenFromHeaders,
  TeamMemberError,
  touchLastLogin,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import {
  durableRateLimit,
  durableRateLimitReached,
  markHasPassword,
  resetDurableRateLimit,
  retryAfterText,
} from "../services/auth-store";
import { EmailNotConfiguredError, isEmailConfigured, sendEmail } from "../services/email-service";
import { getBusinessProfile, isValidTimezone } from "../settings-store";
import { buildSessionPayload, emailLinkBase, INACTIVE_STATUSES, toSessionUser } from "./session";
import { accessItems, markAccessReview } from "./access-review";
import { businessLinkParam, nonPrimaryBusinessId } from "../business-context";
import { BUSINESS_COOKIE } from "../business-id";
import type { PersonalProfile } from "../directory/service";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const GENERIC_LOGIN_ERROR = "Invalid email/username or password";
const INVALID_LINK = "This link is invalid or has expired.";
const FIFTEEN_MIN = 15 * 60 * 1000;

/** Text field that may be absent; other JSON types are tolerated and treated as absent. */
const looseText = z
  .unknown()
  .optional()
  .transform((v) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined));

const firstIdentifier = (...values: Array<string | undefined>) =>
  (values.find((v) => v !== undefined) ?? "").trim().toLowerCase().slice(0, 254);

/** Starts a session, then re-reads the member so the payload has the new status and lastLoginAt. */
async function signedInPayload(ctx: OpContext, member: TeamMemberRecord) {
  await ctx.startSession(member);
  const fresh = getTeamMemberByUserId(ctx.db, member.userSourceId)!;
  return {
    ...(await buildSessionPayload(ctx.services, fresh)),
    ok: true as const,
    user: toSessionUser(ctx.services, fresh),
  };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** GET /api/auth/session */
export const session = defineOp({
  access: "public",
  run: async (ctx) => {
    const payload = await buildSessionPayload(ctx.services, ctx.session?.member ?? null);
    if (!ctx.session) return payload;
    // The business opened last is where the next sign-in starts (#290).
    const profile = await ctx.services.identity
      .touchMembership(ctx.session.userSourceId, ctx.session.member.roleLabel)
      .catch(() => null);
    // A profile changed in another business (#729) shows here too.
    if (profile && applyPersonalProfile(ctx, ctx.session.member, profile)) {
      const fresh = getTeamMemberByUserId(ctx.db, ctx.session.userSourceId)!;
      return {
        ...(await buildSessionPayload(ctx.services, fresh)),
        businessId: await ctx.services.identity.businessId(),
      };
    }
    return { ...payload, businessId: await ctx.services.identity.businessId() };
  },
});

export const LoginInput = z.object({
  identifier: looseText,
  email: looseText,
  username: looseText,
  password: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/auth/login { identifier, password }: signs in through Better Auth's email/password
 * sign-in (src/server/auth/better-auth.ts), which checks the password and, for members with
 * two-factor authentication, answers `twoFactorRequired` instead of starting a session. The second
 * step is Better Auth's /api/auth/two-factor/verify-totp (or verify-backup-code).
 */
const LOGIN_FAILURES_PER_IP = 30;
const LOGIN_FAILURES_PER_ACCOUNT = 10;

export const login = defineOp({
  access: "public",
  input: LoginInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.identifier, input.email, input.username);
    const password = input.password;
    if (!identifier || !password)
      throw new OpError(400, "Email/username and password are required");

    // Kept in the database, so a restart of the Durable Object doesn't hand out fresh tries. Only
    // failed sign-ins count (#833): an office behind one IP signing in each morning, or a script,
    // never locks anyone out. 30 failures per IP and 10 per account in 15 minutes. An email is
    // one login across the install, so its count is kept in the directory: trying it through
    // several businesses doesn't give more tries. A username belongs to this business.
    const ipKey = `login-ip:${ctx.request.clientIp}`;
    const accountKey = `login-id:${identifier.toLowerCase()}`;
    const installWide = identifier.includes("@");
    const accountLimit = {
      reached: () =>
        installWide
          ? ctx.services.identity.rateLimitReached(accountKey, LOGIN_FAILURES_PER_ACCOUNT)
          : durableRateLimitReached(sqlite, accountKey, LOGIN_FAILURES_PER_ACCOUNT),
      count: async () => {
        if (installWide)
          await ctx.services.identity.rateLimit(
            accountKey,
            LOGIN_FAILURES_PER_ACCOUNT,
            FIFTEEN_MIN,
          );
        else durableRateLimit(sqlite, accountKey, LOGIN_FAILURES_PER_ACCOUNT, FIFTEEN_MIN);
      },
      reset: async () => {
        if (installWide) await ctx.services.identity.resetRateLimit(accountKey);
        else resetDurableRateLimit(sqlite, accountKey);
      },
    };
    const byIp = durableRateLimitReached(sqlite, ipKey, LOGIN_FAILURES_PER_IP);
    const byAccount = byIp.allowed ? await accountLimit.reached() : byIp;
    /** A wrong email or password: counts against the IP and the account. */
    const failed = async () => {
      durableRateLimit(sqlite, ipKey, LOGIN_FAILURES_PER_IP, FIFTEEN_MIN);
      await accountLimit.count();
      return new OpError(401, GENERIC_LOGIN_ERROR);
    };
    if (!byIp.allowed || !byAccount.allowed) {
      const lockedAccount = byIp.allowed ? findLoginMember(db, identifier) : null;
      if (lockedAccount)
        ctx.services.recordEvent("auth.login.locked", "auth-api", {
          userSourceId: lockedAccount.userSourceId,
        });
      throw new OpError(
        429,
        `Too many sign-in attempts. ${retryAfterText(Math.max(byIp.retryAfterMs, byAccount.retryAfterMs))}`,
        {
          retryAfterSeconds: Math.ceil(Math.max(byIp.retryAfterMs, byAccount.retryAfterMs) / 1000),
        },
      );
    }

    const identity = ctx.services.identity;
    /** Signed in, for a business other than this one: the browser opens that one. */
    const openElsewhere = async (elsewhere: {
      cookies: string[];
      businessId: string | null;
      twoFactorRequired: boolean;
    }) => {
      await accountLimit.reset();
      for (const cookie of elsewhere.cookies) ctx.appendHeader("Set-Cookie", cookie);
      ctx.appendHeader(
        "Set-Cookie",
        `${BUSINESS_COOKIE}=${elsewhere.businessId}; Path=/; SameSite=Lax; Max-Age=31536000`,
      );
      return {
        ok: true as const,
        authenticated: false,
        twoFactorRequired: elsewhere.twoFactorRequired,
        /** Open this business: the person isn't a member of the one the request reached. */
        switchBusiness: elsewhere.businessId!,
      };
    };
    let member = findLoginMember(db, identifier);
    if (member && identifier.includes("@")) {
      // A sign-in email changed (and confirmed) since this business last saw them: take it first,
      // so the old address stops working here too.
      const profile = await identity.profileOf(member.userSourceId);
      if (profile && applyPersonalProfile(ctx, member, profile))
        member = findLoginMember(db, identifier);
    }
    if (!member) {
      // Someone of another business on this install (#290): one login, so sign them in and open the
      // business they used last. Otherwise the slow hash runs anyway, so a missing account takes as
      // long as a wrong password.
      const elsewhere = identifier.includes("@")
        ? await identity.signInAnywhere(identifier, password, requestInfo(ctx))
        : (await identity.verifyPassword("__none__", password), null);
      if (elsewhere?.retryAfterSeconds) throw tooManySignIns(elsewhere.retryAfterSeconds);
      if (!elsewhere?.ok || !elsewhere.businessId) throw await failed();
      return openElsewhere(elsewhere);
    }
    if (INACTIVE_STATUSES.has(member.status)) {
      if (!(await identity.verifyPassword(member.userSourceId, password))) throw await failed();
      // Left (or removed from) this business but still in another (#748): open that one.
      const loginEmail = await identity.loginEmailOf(member.userSourceId);
      const elsewhere = loginEmail
        ? await identity.signInAnywhere(
            loginEmail,
            password,
            requestInfo(ctx),
            await identity.businessId(),
          )
        : null;
      if (elsewhere?.ok && elsewhere.businessId) return openElsewhere(elsewhere);
      throw new OpError(403, "This account is disabled. Ask an owner to reactivate it.");
    }

    // Better Auth's email/password sign-in in the directory (two-factor included); its cookies are
    // passed on. No password on file fails like a wrong one.
    const result = await identity.signIn(member.userSourceId, password, requestInfo(ctx));
    if (result.retryAfterSeconds) throw tooManySignIns(result.retryAfterSeconds);
    if (!result.ok) throw await failed();
    for (const cookie of result.cookies) ctx.appendHeader("Set-Cookie", cookie);
    await accountLimit.reset();
    if (member.status === "Invited") activateInvitedMember(db, member.userSourceId);
    if (result.twoFactorRequired) {
      return {
        ok: true as const,
        authenticated: false,
        twoFactorRequired: true,
      };
    }
    touchLastLogin(db, member.userSourceId);
    ctx.services.recordEvent("auth.login", "auth-api", { userSourceId: member.userSourceId });
    const fresh = getTeamMemberByUserId(db, member.userSourceId)!;
    return {
      ...(await buildSessionPayload(ctx.services, fresh)),
      ok: true as const,
      user: toSessionUser(ctx.services, fresh),
    };
  },
});

/**
 * Better Auth's own sign-in limiter said no (#754): a 429 like ours, never "invalid password" (the
 * password may be right, e.g. one just set by a reset).
 */
function tooManySignIns(retryAfterSeconds: number): OpError {
  const when =
    retryAfterSeconds <= 60 ? "Try again in a moment." : retryAfterText(retryAfterSeconds * 1000);
  return new OpError(429, `Too many sign-in attempts. ${when}`, { retryAfterSeconds });
}

/** `/<businessId>` after /api/mcp for a business other than #1. */
function mcpSuffix(ctx: OpContext): string {
  const id = nonPrimaryBusinessId(ctx.sqlite);
  return id ? `/${id}` : "";
}

/**
 * Brings the person's profile (#729: name, email, phone, time zone, kept in the directory) to
 * their member record here. True when anything changed. An email another member here already
 * has is left as it is.
 */
export function applyPersonalProfile(
  ctx: OpContext,
  member: TeamMemberRecord,
  profile: PersonalProfile,
): boolean {
  const current = toSessionUser(ctx.services, member);
  const updates: Record<string, unknown> = {};
  if (profile.firstName !== member.firstName) updates.firstName = profile.firstName;
  if (profile.lastName !== member.lastName) updates.lastName = profile.lastName;
  if (profile.phone !== member.phone) updates.phone = profile.phone;
  if (profile.timezone && profile.timezone !== current.timezone)
    updates.timezone = profile.timezone;
  if (profile.language !== null && profile.language !== current.language)
    updates.language = profile.language;
  const email = profile.email.trim().toLowerCase();
  if (email && email !== member.email.toLowerCase()) updates.email = email;
  if (!Object.keys(updates).length) return false;
  try {
    updateTeamMemberRecord(ctx.db, member.userSourceId, updates);
  } catch (err) {
    if (!(err instanceof TeamMemberError) || !("email" in updates)) throw err;
    delete updates.email;
    if (!Object.keys(updates).length) return false;
    updateTeamMemberRecord(ctx.db, member.userSourceId, updates);
  }
  return true;
}

/**
 * This business takes the signed-in person's profile from the directory (after a My Account save,
 * src/routes/api/auth/profile.ts). Also where they're only invited, or their member record isn't
 * active (#753): it is their own record, so the copy here never drifts.
 */
export const syncProfile = defineOp({
  access: "public",
  run: async (ctx) => {
    const who = await ctx.services.identity.whoIs({
      url: ctx.request.url,
      forwardedProto: ctx.request.forwardedProto,
      authorization: ctx.request.authorization,
      cookie: ctx.request.cookie,
    });
    if (!who) throw new OpError(401, "unauthorized");
    const member = getTeamMemberByUserId(ctx.db, who.userId);
    if (!member) return { ok: true as const, changed: false };
    const profile = await ctx.services.identity.profileOf(who.userId);
    const changed = profile ? applyPersonalProfile(ctx, member, profile) : false;
    return { ok: true as const, changed };
  },
});

/** The request as the directory needs it for Better Auth calls. */
export function requestInfo(ctx: OpContext) {
  return {
    url: ctx.request.url,
    forwardedProto: ctx.request.forwardedProto,
    userAgent: ctx.request.userAgent,
    clientIp: ctx.request.clientIp,
    cookie: ctx.request.cookie,
    authorization: ctx.request.authorization,
  };
}

/** POST /api/auth/logout: revokes the session server-side and clears the cookie. */
export const logout = defineOp({
  access: "public",
  run: async (ctx) => {
    // Revoke whatever token was sent, even when its member has since been disabled.
    const raw = parseSessionTokenFromHeaders({
      authorization: ctx.request.authorization ?? undefined,
      cookie: ctx.request.cookie ?? undefined,
    });
    if (raw) await ctx.services.identity.logout(raw);
    ctx.clearSessionCookie();
    return { ok: true as const, authenticated: false };
  },
});

// ---------------------------------------------------------------------------
// Password reset (forgot password) and invite acceptance
// ---------------------------------------------------------------------------

export const ForgotPasswordInput = z.object({
  email: looseText,
  identifier: looseText,
  username: looseText,
});

/** POST /api/auth/forgot-password (and its alias /api/auth/magic-link). Never reveals whether an account exists. */
export const forgotPassword = defineOp({
  access: "public",
  input: ForgotPasswordInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.email, input.identifier, input.username);
    const generic = {
      ok: true as const,
      message: "If an account exists for that address, a reset link has been emailed.",
    };
    if (!identifier) throw new OpError(400, "Email is required");

    if (
      !durableRateLimit(sqlite, `forgot-ip:${ctx.request.clientIp}`, 5, FIFTEEN_MIN).allowed ||
      !durableRateLimit(sqlite, `forgot-id:${identifier.toLowerCase()}`, 3, 60 * 60 * 1000).allowed
    ) {
      return generic;
    }

    // Install-wide configuration problems are reported the same way for every address, so they
    // reveal nothing about which accounts exist.
    if (!isEmailConfigured(db)) throw new EmailNotConfiguredError(db);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Password reset requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(
        503,
        "Password reset links are not available: APP_URL is not set on the server.",
      );
    }

    const member = findLoginMember(db, identifier);
    if (!member || INACTIVE_STATUSES.has(member.status) || !member.email) return generic;

    // Always to the address the person signs in with, never one a business set for them.
    const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
    if (loginEmail?.endsWith("@users.invalid")) return generic;
    const toEmail = loginEmail ?? member.email;
    // Per address, install-wide: whatever business or identifier (email, username, any case) asks,
    // one inbox gets at most 3 reset emails an hour.
    if (
      !(await ctx.services.identity.rateLimit(
        `forgot-address:${toEmail.toLowerCase()}`,
        3,
        60 * 60 * 1000,
      ))
    )
      return generic;
    const { token } = await ctx.services.identity.createUserToken(member.userSourceId, "reset");
    const url = `${base}/login?reset=${encodeURIComponent(token)}${businessLinkParam(sqlite)}`;
    const businessName = getBusinessProfile(db).name;
    // Sent after the response, so a request for a real account answers as fast as one for an
    // unknown address (no timing difference to probe for accounts).
    const body = `Hi ${member.firstName || "there"},\n\nSomeone asked to reset the password for your ${APP_NAME} account${
      businessName ? ` at ${businessName}` : ""
    }. Use this link to choose a new password:\n\n${url}\n\nThe link works once and expires in 30 minutes. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`;
    runAfterResponse(ctx.services, "Password reset email", () =>
      sendEmail(db, {
        entityType: "auth_password_reset",
        entitySourceId: member.userSourceId,
        toEmail,
        subject: `Reset your ${APP_NAME} password`,
        body,
        attachPdf: false,
      }),
    );
    ctx.services.recordEvent("auth.password_reset_requested", "auth-api", {
      userSourceId: member.userSourceId,
    });
    return generic;
  },
});

export const CheckResetTokenInput = z.object({ token: z.string().max(512).default("") });

/** GET /api/auth/reset-password?token=: is this reset/invite link still valid, and for whom? */
export const checkResetToken = defineOp({
  access: "public",
  input: CheckResetTokenInput,
  run: async (ctx, { token }) => {
    const found = await ctx.services.identity.peekUserToken(token);
    if (!found) throw new OpError(400, INVALID_LINK, { valid: false });
    const member = getTeamMemberByUserId(ctx.db, found.userSourceId);
    return {
      ok: true as const,
      valid: true,
      purpose: found.purpose,
      email: member?.email ?? "",
      firstName: member?.firstName ?? "",
      /** The business the link is for (#749): the invite page names it. */
      business: member ? getBusinessProfile(ctx.db).name : "",
    };
  },
});

export const ResetPasswordInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
  password: z.unknown().optional(),
  newPassword: z.unknown().optional(),
});

/** POST /api/auth/reset-password (and its alias /api/auth/verify-token): set a password from a reset or invite link. */
export const resetPassword = defineOp({
  access: "public",
  input: ResetPasswordInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identity = ctx.services.identity;
    const limit = durableRateLimit(sqlite, `reset-ip:${ctx.request.clientIp}`, 20, FIFTEEN_MIN);
    if (!limit.allowed)
      throw new OpError(429, `Too many attempts. ${retryAfterText(limit.retryAfterMs)}`);
    const policy = validatePasswordPolicy(input.password ?? input.newPassword);
    if (!input.token) throw new OpError(400, "Token is required");
    if (!policy.ok) throw new OpError(400, policy.error);
    const peeked = await identity.peekUserToken(input.token);
    if (!peeked) throw new OpError(400, INVALID_LINK);
    // An invite link never sets the password of a login that already has one of its own.
    if (peeked.purpose === "invite" && (await identity.hasCredential(peeked.userSourceId)))
      throw new OpError(400, INVALID_LINK);
    // Checked before the link is used up (#749): a request that reached a business the person
    // isn't in (a link without its `&business=`) leaves the link working.
    const found = getTeamMemberByUserId(db, peeked.userSourceId);
    if (!found)
      throw new OpError(
        404,
        "This link is for another business. Open it again from the email, without changing it.",
      );
    if (INACTIVE_STATUSES.has(found.status)) throw new OpError(403, "This account is disabled.");
    const consumed = await identity.consumeUserToken(input.token);
    if (!consumed || consumed.userSourceId !== found.userSourceId)
      throw new OpError(400, INVALID_LINK);
    const member = found;
    await identity.setPassword(member.userSourceId, policy.password, { revokeSessions: true });
    markHasPassword(sqlite, member.userSourceId);
    if (consumed.purpose === "invite") activateInvitedMember(db, member.userSourceId);
    else await afterPasswordReset(ctx, member);
    // With two-factor authentication on, a reset link alone doesn't sign in: the member signs in
    // with the new password and their second factor.
    const payload = (await identity.hasTwoFactor(member.userSourceId))
      ? { ...(await buildSessionPayload(ctx.services, null)), ok: true as const }
      : await signedInPayload(ctx, member);
    ctx.services.recordEvent(
      consumed.purpose === "invite" ? "auth.invite_accepted" : "auth.password_reset",
      "auth-api",
      {
        userSourceId: member.userSourceId,
      },
    );
    return payload;
  },
});

/**
 * A reset signs out every session, but API tokens and connected apps keep working. When the member
 * has any, the app asks them once whether to revoke them all (src/server/ops/access-review.ts),
 * and the "password changed" email lists them, in case the reset wasn't theirs.
 */
async function afterPasswordReset(ctx: OpContext, member: TeamMemberRecord): Promise<void> {
  const { tokens, apps } = await accessItems(ctx, member.userSourceId);
  if (tokens.length || apps.length) markAccessReview(ctx.sqlite, member.userSourceId);
  if (!member.email || !isEmailConfigured(ctx.db)) return;
  const base = emailLinkBase(ctx.env, ctx.request, false);
  const access = [
    ...tokens.map((t) => `- API token "${t.name}" (${t.tokenPrefix}…)`),
    ...apps.map(
      (a) => `- Connected app "${a.clientName}"${a.redirectHost ? ` (${a.redirectHost})` : ""}`,
    ),
  ];
  const body = `Hi ${member.firstName || "there"},\n\nThe password for your ${APP_NAME} account was just reset, and every signed-in browser was signed out.\n\n${
    access.length
      ? `These still have access to your account:\n\n${access.join("\n")}\n\nIf you didn't reset your password, or you don't recognise one of them, revoke them under AI Assistants${base ? ` (${base}/settings/mcp)` : ""}.`
      : "No API tokens or connected apps have access to your account."
  }\n\nIf you didn't reset your password, reset it again now and tell the account owner.\n\n${APP_NAME}`;
  const toEmail = member.email;
  runAfterResponse(ctx.services, "Password changed email", () =>
    sendEmail(ctx.db, {
      entityType: "auth_password_changed",
      entitySourceId: member.userSourceId,
      toEmail,
      subject: `Your ${APP_NAME} password was changed`,
      body,
      attachPdf: false,
    }),
  );
}

// ---------------------------------------------------------------------------
// Signed-in user: change password, edit own profile
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Verifying the sign-in email (joining another business needs it)
// ---------------------------------------------------------------------------

/** POST /api/auth/verify-email/send: emails a link to the signed-in person's sign-in address. */
/** Shown when the sign-in email needs confirming but this install has no email provider set up. */
export const CANT_CONFIRM_EMAIL =
  "This install can't send email yet, so your address can't be confirmed — ask the owner to set up email.";

/**
 * Emails a link that confirms someone's sign-in email (from this business's email settings).
 * Without an email provider there's no way to prove the address: refuse with
 * {code: "email_not_configured"} rather than skip the check.
 */
export async function sendSignInEmailConfirmation(
  ctx: OpContext,
  userId: string,
  firstName: string,
): Promise<{ sentTo: string }> {
  if (!isEmailConfigured(ctx.db))
    throw new OpError(503, CANT_CONFIRM_EMAIL, { code: "email_not_configured" });
  if (!durableRateLimit(ctx.sqlite, `verify-email:${userId}`, 5, 60 * 60 * 1000).allowed)
    throw new OpError(429, "Too many verification emails. Try again later.");
  const base = emailLinkBase(ctx.env, ctx.request, true);
  const started = await ctx.services.identity.startEmailVerification(userId);
  if (!base || !started) throw new OpError(400, "There's no sign-in email to confirm.");
  await sendEmail(ctx.db, {
    entityType: "auth_email_verification",
    entitySourceId: userId,
    toEmail: started.email,
    subject: `Confirm your ${APP_NAME} email address`,
    body: `Hi ${firstName || "there"},\n\nConfirm that you sign in to ${APP_NAME} with this address:\n\n${base}/account?verify=${encodeURIComponent(started.token)}\n\nThe link works once and expires in an hour. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`,
    attachPdf: false,
  });
  return { sentTo: maskEmail(started.email) };
}

export const sendEmailVerification = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    if (await ctx.services.identity.isEmailVerified(auth.userSourceId))
      return { ok: true as const, verified: true };
    const { sentTo } = await sendSignInEmailConfirmation(
      ctx,
      auth.userSourceId,
      auth.member.firstName,
    );
    return { ok: true as const, verified: false, sentTo };
  },
});

export const ConfirmEmailInput = z.object({ token: z.string().trim().min(1).max(200) });

/** POST /api/auth/verify-email { token }: the link from that email. */
export const confirmEmailVerification = defineOp({
  access: "public",
  input: ConfirmEmailInput,
  run: async (ctx, { token }) => {
    const done = await ctx.services.identity.confirmEmailVerification(token);
    if (done) {
      ctx.services.recordEvent("auth.email_verified", "auth-api", { userSourceId: done.userId });
      return { ok: true as const, verified: true, emailChanged: false };
    }
    // A new sign-in email's link (My Account): the change happens now.
    const changed = await ctx.services.identity.confirmEmailChange(token);
    if (!changed) throw new OpError(400, INVALID_LINK);
    const member = getTeamMemberByUserId(ctx.db, changed.userId);
    const profile = member ? await ctx.services.identity.profileOf(changed.userId) : null;
    if (member && profile) applyPersonalProfile(ctx, member, profile);
    notifyEmailChanged(
      ctx,
      {
        userSourceId: changed.userId,
        firstName: member?.firstName ?? "",
        oldEmail: changed.oldEmail,
      },
      changed.newEmail,
      "changed",
    );
    ctx.services.recordEvent("auth.email_changed", "auth-api", { userSourceId: changed.userId });
    return { ok: true as const, verified: true, emailChanged: true, email: changed.newEmail };
  },
});

export const ChangePasswordInput = z.object({
  currentPassword: z.unknown().optional(),
  newPassword: z.unknown().optional(),
  password: z.unknown().optional(),
});

/** POST /api/auth/change-password { currentPassword, newPassword }. Signs out the user's other sessions. */
export const changePassword = defineOp({
  access: "session",
  input: ChangePasswordInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    const { sqlite } = ctx;
    const identity = ctx.services.identity;
    if (!durableRateLimit(sqlite, `change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN).allowed)
      throw new OpError(429, "Too many attempts. Try again later.");
    const current = typeof input.currentPassword === "string" ? input.currentPassword : "";
    if (
      (await identity.hasCredential(auth.userSourceId)) &&
      !(await identity.verifyPassword(auth.userSourceId, current))
    ) {
      throw new OpError(400, "Current password is incorrect");
    }
    const policy = validatePasswordPolicy(input.newPassword ?? input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    await identity.setPassword(auth.userSourceId, policy.password, {
      revokeSessions: true,
      keepToken: auth.token,
    });
    markHasPassword(sqlite, auth.userSourceId);
    ctx.services.recordEvent("auth.change_password", "auth-api", {
      userSourceId: auth.userSourceId,
    });
    return { ok: true as const };
  },
});

/** j***@example.com: enough for the owner of the old address to recognise it, not the whole address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** Emails the previous sign-in address when it changes, so a takeover doesn't go unnoticed. */
/**
 * Tells the previous sign-in address about a change: when it's asked for (`requested`, the new
 * address must still open its link) and when it's done.
 */
function notifyEmailChanged(
  ctx: OpContext,
  who: { userSourceId: string; firstName: string; oldEmail: string },
  newEmail: string,
  stage: "requested" | "changed",
): void {
  const toEmail = who.oldEmail;
  if (!toEmail || toEmail.endsWith("@users.invalid") || !isEmailConfigured(ctx.db)) return;
  const masked = maskEmail(newEmail);
  const what =
    stage === "requested"
      ? `Someone signed in to your ${APP_NAME} account asked to change its sign-in email to ${masked}. It changes only when the link sent to that address is opened; until then you keep signing in with this one.`
      : `The sign-in email for your ${APP_NAME} account was changed to ${masked}. You'll no longer get account emails at this address.`;
  const body = `Hi ${who.firstName || "there"},\n\n${what}\n\nIf you didn't make this change, change your password right away and tell the account owner.\n\n${APP_NAME}`;
  runAfterResponse(ctx.services, "Email changed notice", () =>
    sendEmail(ctx.db, {
      entityType: "auth_email_changed",
      entitySourceId: who.userSourceId,
      toEmail,
      subject:
        stage === "requested"
          ? `Change of your ${APP_NAME} sign-in email requested`
          : `Your ${APP_NAME} sign-in email was changed`,
      body,
      attachPdf: false,
    }),
  );
}

/**
 * Starts a sign-in email change (My Account): emails a link to the new address, and tells the old
 * one. Nothing changes until the link is opened (confirmEmailVerification).
 */
async function startEmailChange(ctx: OpContext, me: TeamMemberRecord, newEmail: string) {
  if (!isValidEmail(newEmail)) throw new OpError(400, "A valid email address is required");
  if (!isEmailConfigured(ctx.db))
    throw new OpError(
      503,
      "This install can't send email yet, so a new sign-in email can't be confirmed. Ask the owner to set up email.",
      { code: "email_not_configured" },
    );
  if (!durableRateLimit(ctx.sqlite, `email-change:${me.userSourceId}`, 5, 60 * 60 * 1000).allowed)
    throw new OpError(429, "Too many email changes. Try again later.");
  const base = emailLinkBase(ctx.env, ctx.request, true);
  const started = await ctx.services.identity.startEmailChange(me.userSourceId, newEmail);
  if (!started)
    throw new OpError(400, "That email is already used by another account on this site.");
  if (!base) throw new OpError(503, "APP_URL is not set, so no confirmation link can be emailed.");
  await sendEmail(ctx.db, {
    entityType: "auth_email_change",
    entitySourceId: me.userSourceId,
    toEmail: started.newEmail,
    subject: `Confirm your new ${APP_NAME} sign-in email`,
    body: `Hi ${me.firstName || "there"},\n\nTo sign in to ${APP_NAME} with this address from now on, open this link:\n\n${base}/account?verify=${encodeURIComponent(started.token)}\n\nThe link works once and expires in an hour. Until then you keep signing in with your current email. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`,
    attachPdf: false,
  });
  notifyEmailChanged(
    ctx,
    { userSourceId: me.userSourceId, firstName: me.firstName, oldEmail: started.oldEmail },
    started.newEmail,
    "requested",
  );
  return started.newEmail;
}

const optText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Fields a signed-in user may change on their own profile. Unknown keys are dropped. */
export const ProfileUpdateInput = z.object({
  firstName: optText(100),
  lastName: optText(100),
  phone: optText(40),
  timezone: optText(64),
  language: optText(35),
  username: optText(60),
  jobTitle: optText(100),
  email: optText(254),
  currentPassword: z.string().max(1024).nullable().optional(),
  newPassword: z.string().max(1024).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
});

const PROFILE_FIELDS = [
  "firstName",
  "lastName",
  "phone",
  "timezone",
  "language",
  "username",
  "jobTitle",
] as const;

/** POST/PUT /api/auth/profile. Changing the email or password needs the current password. */
export const updateProfile = defineOp({
  access: "session",
  input: ProfileUpdateInput,
  run: async (ctx, body) => {
    const auth = ctx.session!;
    const { db, sqlite } = ctx;
    const me = auth.member;
    const updates: Record<string, unknown> = {};
    for (const key of PROFILE_FIELDS) if (body[key] !== undefined) updates[key] = body[key];
    if (
      typeof updates.timezone === "string" &&
      updates.timezone &&
      !isValidTimezone(updates.timezone)
    ) {
      throw new OpError(400, "Unknown timezone");
    }

    const wantsEmailChange =
      Boolean(body.email?.trim()) && body.email!.trim().toLowerCase() !== me.email.toLowerCase();
    const newPassword = body.newPassword ?? body.password;
    const wantsPasswordChange = typeof newPassword === "string" && newPassword.length > 0;

    if (wantsEmailChange || wantsPasswordChange) {
      if (!durableRateLimit(sqlite, `change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN).allowed)
        throw new OpError(429, "Too many attempts. Try again later.");
      if (
        !(await ctx.services.identity.verifyPassword(auth.userSourceId, body.currentPassword ?? ""))
      ) {
        throw new OpError(400, "Enter your current password to change your email or password");
      }
    }
    // Check the new password before saving anything, so a rejected password doesn't half-apply the update.
    const policy = wantsPasswordChange ? validatePasswordPolicy(newPassword) : null;
    if (policy && !policy.ok) throw new OpError(400, policy.error);

    // The email is the sign-in for every business on the install: nobody else may have it.
    const newEmail = wantsEmailChange ? body.email!.trim().toLowerCase() : null;
    if (newEmail) {
      const holder = await ctx.services.identity.findUserByEmail(newEmail);
      if (holder && holder.userId !== auth.userSourceId)
        throw new OpError(400, "That email is already used by another account on this site.");
    }
    // The new address takes effect only once its emailed link is opened.
    const pendingEmail = newEmail ? await startEmailChange(ctx, me, newEmail) : null;

    let updated: TeamMemberRecord;
    try {
      updated = updateTeamMemberRecord(db, auth.userSourceId, updates);
    } catch (err) {
      // Validation (email taken) shows its message; anything else is logged and hidden.
      if (err instanceof TeamMemberError) throw new OpError(400, err.message);
      throw err;
    }
    if (policy?.ok) {
      await ctx.services.identity.setPassword(auth.userSourceId, policy.password, {
        revokeSessions: true,
        keepToken: auth.token,
      });
      markHasPassword(sqlite, auth.userSourceId);
    }
    // One profile across the person's businesses (#729): kept in the directory, and the route
    // brings it to their other businesses (syncProfile).
    const saved = await ctx.services.identity.updateProfile(auth.userSourceId, {
      firstName: updated.firstName,
      lastName: updated.lastName,
      email: updated.email,
      phone: updated.phone,
      timezone: toSessionUser(ctx.services, updated).timezone ?? "",
      // The language is the person's too; their job title stays a role in each business.
      language: toSessionUser(ctx.services, updated).language ?? "",
    });
    if (!saved.ok) console.warn("Profile not saved for the other businesses:", saved.error);
    ctx.services.recordEvent("auth.profile.update", "auth-api", {
      userSourceId: auth.userSourceId,
      fields: Object.keys(updates),
    });
    const user = toSessionUser(ctx.services, updated);
    return {
      ok: true as const,
      user,
      data: user,
      /** A new sign-in email waiting for its emailed link (until then the old one stays). */
      pendingEmail,
      otherBusinesses: await ctx.services.identity.otherBusinessesOf(auth.userSourceId),
    };
  },
});

// ---------------------------------------------------------------------------
// Admin: set a password with the ADMIN_SEED_TOKEN (locked-out owner, no email configured)
// ---------------------------------------------------------------------------

export const AdminSetPasswordInput = z.object({
  identifier: z.string().trim().toLowerCase().min(1).max(254),
  password: z.string().max(1024),
});

/**
 * POST /api/admin/set-password { identifier, password } with `Authorization: Bearer <ADMIN_SEED_TOKEN>`.
 * Sets the password, activates an invited member and signs the user out everywhere.
 * `pnpm run auth:set-password` (src/scripts/set-password.ts) calls this endpoint.
 */
export const adminSetPassword = defineOp({
  access: "admin",
  input: AdminSetPasswordInput,
  run: async (ctx, input) => {
    const member = findLoginMember(ctx.db, input.identifier);
    if (!member) throw new OpError(404, `No user found for "${input.identifier}".`);
    const policy = validatePasswordPolicy(input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    await ctx.services.identity.setPassword(member.userSourceId, policy.password, {
      revokeSessions: true,
    });
    markHasPassword(ctx.sqlite, member.userSourceId);
    if (member.status === "Invited") activateInvitedMember(ctx.db, member.userSourceId);
    ctx.services.recordEvent("auth.admin_set_password", "admin-api", {
      userSourceId: member.userSourceId,
    });
    return {
      ok: true as const,
      email: member.email,
      status: getTeamMemberByUserId(ctx.db, member.userSourceId)?.status ?? member.status,
    };
  },
});

// ---------------------------------------------------------------------------
// Personal access tokens (API / MCP bearer tokens)
// ---------------------------------------------------------------------------

/** GET /api/auth/tokens: lists the signed-in user's active personal access tokens (never raw secrets). */
export const listTokens = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    return {
      data: await ctx.services.identity.listApiTokens(auth.userSourceId),
      // The MCP server's address for AI Assistants: APP_URL when set, so the page shows the
      // install's real address even when it's opened through another one (a tunnel, localhost).
      // Another business has its own MCP endpoint (#290).
      mcpUrl: ctx.env.appUrl
        ? `${ctx.env.appUrl.replace(/\/$/, "")}/api/mcp${mcpSuffix(ctx)}`
        : null,
      mcpPath: `/api/mcp${mcpSuffix(ctx)}`,
    };
  },
});

export const CreateApiTokenInput = z.object({
  name: z.string().trim().min(1, "Token name is required").max(100),
  readOnly: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

/** POST /api/auth/tokens: mints a new personal access token for the signed-in user (secret shown once). */
export const createToken = defineOp({
  access: "session",
  input: CreateApiTokenInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be created from a signed-in session");
    const created = await ctx.services.identity.createApiToken(auth.userSourceId, {
      name: input.name,
      readOnly: input.readOnly ?? false,
      expiresInDays: input.expiresInDays ?? null,
    });
    ctx.setStatus(201);
    ctx.services.recordEvent("auth.token.create", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: created.record.id,
      readOnly: created.record.readOnly,
    });
    return { ok: true as const, token: created.token, data: created.record };
  },
});

export const RevokeApiTokenInput = z.object({
  id: z.string().trim().min(1).max(100),
});

/** DELETE /api/auth/tokens/:tokenId: revokes one of the signed-in user's personal access tokens. */
export const revokeToken = defineOp({
  access: "session",
  input: RevokeApiTokenInput,
  run: async (ctx, { id }) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be revoked from a signed-in session");
    const revoked = await ctx.services.identity.revokeApiToken(auth.userSourceId, id);
    if (!revoked) throw new OpError(404, "Token not found");
    ctx.services.recordEvent("auth.token.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: id,
    });
    return { ok: true as const };
  },
});
