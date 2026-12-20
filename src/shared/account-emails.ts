/**
 * Account emails: team invites, password resets and client sign-in links. They carry one-time
 * links that sign someone in, so:
 * - the copy kept in Sent Emails never holds the link (it's replaced with LINK_REMOVED when the
 *   email is stored, and migration 33 cleaned the rows stored before that);
 * - only owners see them in Sent Emails (/api/emails, /api/resources/sentEmails, MCP).
 */

/** The `entity_type` of every email that carries a sign-in, invite or reset link. */
export const ACCOUNT_EMAIL_TYPES: ReadonlySet<string> = new Set([
  "team_invite",
  "auth_password_reset",
  "auth_email_verification",
  "auth_email_change",
  "auth_magic_link",
  "auth_two_factor",
  "client_portal_invite",
  "client_portal_team_invite",
  "client_card_request",
  "client_project_invite",
]);

/** What a one-time link is replaced with in the stored copy. */
export const LINK_REMOVED = "[link removed]";

/** True for invite, reset and sign-in emails (see ACCOUNT_EMAIL_TYPES), including future `auth_*` types. */
export function isAccountEmailType(entityType: string | null | undefined): boolean {
  if (!entityType) return false;
  return ACCOUNT_EMAIL_TYPES.has(entityType) || entityType.startsWith("auth_");
}

/**
 * A URL carrying a one-time secret: `?reset=`/`&reset=` (team invites, password resets),
 * `#token=`/`?token=` (client sign-in links), and `code=`/`otp=`/`magic=`/`verify=` style
 * parameters. Matches the whole URL (or bare path) up to the next whitespace.
 */
const SECRET_LINK =
  /(?:https?:\/\/\S+|\/\S*)?[?&#](?:reset|token|code|otp|magic|magic_link|verify|verification_token|access_token)=[^\s<>"')\]]+/gi;

/** Sign-in links of this app: `/login?reset=…` and `/portal#token=…`. */
const SIGN_IN_LINK = /(?:https?:\/\/\S+)?\/(?:login\?\S*reset=|portal#\S*token=)[^\s<>"')\]]+/gi;

/** The body with every one-time link replaced by LINK_REMOVED (for account emails). */
export function redactSecretLinks(body: string): string {
  return body.replaceAll(SECRET_LINK, LINK_REMOVED);
}

/**
 * The copy of an email to keep in Sent Emails. Account emails lose every one-time link; any other
 * email loses only this app's sign-in links (`/login?reset=`, `/portal#token=`), so document links
 * in invoice and estimate emails stay as sent.
 */
export function storedEmailBody(entityType: string | null | undefined, body: string): string {
  return isAccountEmailType(entityType)
    ? redactSecretLinks(body)
    : body.replaceAll(SIGN_IN_LINK, LINK_REMOVED);
}

type ModuleFlags = Partial<Record<string, boolean>>;

/**
 * Whether a member with these modules may see a sent email of this type in Sent Emails: the module
 * of the document it belongs to (estimates and agreements: Estimates; payments: Payments or
 * Invoices; bills: Bills; everything else a client is sent, such as invoices, credit notes,
 * statements and reminders: Invoices). Account emails are for owners only (see canSeeSentEmail).
 */
export function sentEmailModuleAllows(
  entityType: string | null | undefined,
  modules: ModuleFlags,
): boolean {
  const type = (entityType ?? "").toLowerCase();
  if (type === "estimate" || type === "agreement") return modules.estimates === true;
  if (type === "payment" || type === "refund" || type === "receipt")
    return modules.payments === true || modules.invoices === true;
  if (type === "bill") return modules.bills === true;
  return modules.invoices === true;
}

/**
 * Links that open a client document without signing in, with the module needed to see that
 * document: `/view/invoice/…` and `/checkout/…` (Invoices), `/view/estimate/…`, `/sign/…` and
 * `/portal/agreements/…` (Estimates).
 */
const DOCUMENT_LINKS: Array<[RegExp, string]> = [
  [/(?:https?:\/\/[^\s<>"')\]]+?)?\/(?:view\/invoice|checkout)\/[^\s<>"')\]]+/gi, "invoices"],
  [
    /(?:https?:\/\/[^\s<>"')\]]+?)?\/(?:view\/estimate|sign|portal\/agreements)\/[^\s<>"')\]]+/gi,
    "estimates",
  ],
  // Any other public document view.
  [
    /(?:https?:\/\/[^\s<>"')\]]+?)?\/view\/(?!invoice\/|estimate\/)[a-z_-]+\/[^\s<>"')\]]+/gi,
    "invoices",
  ],
];

/**
 * A sent email's body as a member with these modules may read it: links that open a document they
 * can't see without signing in are replaced by LINK_REMOVED.
 */
export function redactDocumentLinks(body: string, modules: ModuleFlags): string {
  let out = body;
  for (const [pattern, module] of DOCUMENT_LINKS)
    if (modules[module] !== true) out = out.replaceAll(pattern, LINK_REMOVED);
  return out;
}
