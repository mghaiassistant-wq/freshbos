/**
 * The project invitation email (#554). FreshBooks emails the client an invitation, with a button
 * that opens the project, when a project is shared with them. Here: when a project's Client Access
 * goes from off to on (on create or on an edit) and the save asks for it ("Email the client an
 * invitation", on by default in the project form), the client gets the `project_invite` template
 * (Settings → Email) with a one-time sign-in link that opens the project in their client account.
 *
 * The invite is sent after the save and never fails it: the result says whether it was sent, so the
 * form can tell the team when the client has no email address or email isn't set up.
 */
import { eq } from "drizzle-orm";
import { clients } from "../../db/schema";
import { emailClientSignInLink, normalizeEmail } from "./client-portal";
import { isRecord } from "./domain-shared";
import type { OpContext } from "./types";

/** The body key the project form sends: `true` to email the client when Client Access turns on. */
export const SEND_CLIENT_INVITE_KEY = "sendClientInvite";

export type ProjectInviteResult =
  | { sent: true; email: string }
  | { sent: false; reason: "no_email" | "failed"; message: string };

/** Takes the "email the client" flag out of a project body (it isn't a project field). */
export function takeSendClientInvite(body: Record<string, unknown>): boolean {
  const value = body[SEND_CLIENT_INVITE_KEY] ?? body.send_client_invite;
  delete body[SEND_CLIENT_INVITE_KEY];
  delete body.send_client_invite;
  return value === true || value === "true";
}

type ProjectLike = {
  sourceId?: unknown;
  title?: unknown;
  clientSourceId?: unknown;
  clientAccess?: unknown;
  internal?: unknown;
};

/** Client Access went from off (or no project) to on, for a client project. */
export function clientAccessTurnedOn(before: unknown, after: unknown): boolean {
  if (!isRecord(after)) return false;
  const now = after as ProjectLike;
  if (!now.clientAccess || now.internal || !now.clientSourceId) return false;
  const was = isRecord(before) ? (before as ProjectLike) : null;
  return !(was?.clientAccess && was.clientSourceId === now.clientSourceId);
}

/**
 * Emails the project's client the invitation. Returns null when there's nothing to send (Client
 * Access is off, the project is internal, or the client is gone).
 */
export async function sendProjectInvite(
  ctx: OpContext,
  project: ProjectLike,
): Promise<ProjectInviteResult | null> {
  const projectSourceId = typeof project.sourceId === "string" ? project.sourceId : "";
  const clientSourceId = typeof project.clientSourceId === "string" ? project.clientSourceId : "";
  if (!projectSourceId || !clientSourceId || !project.clientAccess || project.internal) return null;
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client || Number(client.visibilityState ?? 0) === 1) return null;
  if (!normalizeEmail(client.email))
    return {
      sent: false,
      reason: "no_email",
      message: "The client has no email address, so no invitation was sent.",
    };
  try {
    const { email } = await emailClientSignInLink(ctx, client, {
      templateId: "project_invite",
      entityType: "client_project_invite",
      entitySourceId: projectSourceId,
      what: "a project invitation",
      query: `?project=${encodeURIComponent(projectSourceId)}`,
      projectTitle: typeof project.title === "string" ? project.title : "",
    });
    ctx.services.recordEvent("project.client_invite_sent", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      projectSourceId,
      clientSourceId,
    });
    return { sent: true, email };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { sent: false, reason: "failed", message };
  }
}
