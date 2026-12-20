import type { ModuleKey } from "../services/auth-service";

/**
 * The module a member needs to hear about an event: in their bell (src/server/ops/domain-activity.ts)
 * and by email and push (./notification-emails.ts). Events that map to no module go only to members
 * with Settings access.
 */
export function moduleForEvent(type: string, payload: Record<string, unknown>): ModuleKey | null {
  if (type.startsWith("invoice.") || type.startsWith("invoices.")) return "invoices";
  // Recurring templates and the invoices they issue (src/server/recurring).
  if (type.startsWith("recurring.")) return "invoices";
  if (type.startsWith("estimate.") || type.startsWith("estimates.")) return "estimates";
  // Agreements (#361) sit with Estimates (src/shared/api-permissions.ts).
  if (type.startsWith("agreements.") || type.startsWith("agreement_templates.")) return "estimates";
  if (type === "checkout_link.paid" || type.startsWith("payments.")) return "payments";
  if (type.startsWith("banking.")) return "banking";
  // Comments on a document go to whoever works with that kind of document (#353).
  if (type === "document.comment_added") {
    const entity = String(payload.entityType ?? "");
    if (entity === "invoice") return "invoices";
    if (entity === "estimate") return "estimates";
    if (entity === "project") return "projects";
    return null;
  }
  if (type.startsWith("project.")) return "projects";
  // Saved cards and bank accounts, and what the client paid with them in the portal: Payments (#696).
  if (
    type === "clients.card_saved" ||
    type === "clients.card_removed" ||
    type === "clients.card_setup_started" ||
    type === "clients.card_requested" ||
    type.startsWith("client_portal.saved_method_") ||
    type.startsWith("client_portal.checkout_")
  )
    return "payments";
  if (
    type === "client_portal.login" ||
    type === "clients.merged" ||
    type === "client_portal.team_invited" ||
    type === "client_portal.team_removed"
  )
    return "clients";
  if (type.startsWith("team_members.")) return "teamMembers";
  if (type === "emails.send") {
    const entity = String(payload.entityType ?? "");
    if (entity === "invoice") return "invoices";
    if (entity === "estimate" || entity === "proposal") return "estimates";
    if (entity === "statement" || entity === "client_statement") return "clients";
    if (entity === "team_invite" || entity === "auth_password_reset") return "teamMembers";
    return "settings";
  }
  return null;
}

/** Whether a member with these modules hears about the event (the bell's rule). */
export function moduleAllows(
  modules: Partial<Record<ModuleKey, boolean>>,
  type: string,
  payload: Record<string, unknown>,
): boolean {
  const module = moduleForEvent(type, payload);
  return module ? modules[module] === true : modules.settings === true;
}
