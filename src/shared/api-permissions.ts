/**
 * Which API endpoints a role may call: the server enforces it on every request
 * (src/server/ops/execute.ts), and the UI uses the same function to skip requests the signed-in
 * member's role can't make (src/client/lib/can.ts). Plain code, safe for client and server.
 */
import { ROLE_DEFINITIONS, seesAllClients, seesAllProjects } from "./roles";
import type { CapabilityKey, ModuleKey } from "./roles";

/** The parts of a member's resolved permissions the check reads. */
export type EndpointPermissions = {
  role: string;
  level: number;
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
};

export type PermissionCheck = {
  allowed: boolean;
  requiredModule?: ModuleKey;
  requiredCapability?: CapabilityKey;
  reason?: string;
  /**
   * Set when no rule named the path and the deny-by-default fallback decided (admins and owners
   * pass, everyone else is refused). src/shared/api-route-coverage.test.ts fails for any route file
   * that ends up here, so every endpoint gets an explicit rule.
   */
  fallback?: true;
};

function denyModule(perms: EndpointPermissions, mod: ModuleKey, label: string): PermissionCheck {
  return {
    allowed: false,
    requiredModule: mod,
    reason: `Role '${perms.role}' does not have access to ${label}`,
  };
}

/** Deleting one time entry or expense: allowed past the Delete Records check for its owner. */
export const OWN_WORK_DELETE =
  /^\/api\/(?:resources\/(?:timeentries|expenses)|expenses)\/(?!drafts$|mileage$|recurring$)[^/]+$/;

/** Resource names that must never be exposed through the generic /api/resources surface. */
export const BLOCKED_GENERIC_RESOURCES = new Set([
  "users",
  "memberships",
  "businessMemberships",
  "accounts",
  "businessSettings",
  "businesses",
]);

/**
 * Each area's module. `alt` is a second module that also opens the area, for reading: invoices
 * show their client's name, items and payments, the time tracker lists projects. When a member
 * reaches the area only through `alt`, a change also needs `altWrites` (no `altWrites`: read-only).
 * So an accountant (Clients off, invoices read-only) can't add or edit clients through Invoices,
 * while a manager with Clients turned off can still add a client from the invoice editor.
 */
const canWriteInvoices = (perms: EndpointPermissions) => perms.capabilities.canCreateInvoices;

const RESOURCE_MODULES: Array<{
  prefixes: string[];
  module: ModuleKey;
  alt?: ModuleKey;
  altWrites?: (perms: EndpointPermissions) => boolean;
  label: string;
}> = [
  {
    prefixes: [
      "/api/resources/expenses",
      "/api/resources/expensecategories",
      "/api/resources/expensetaxes",
      "/api/resources/expenseattachments",
      "/api/expenses",
    ],
    module: "expenses",
    label: "Expenses",
  },
  {
    prefixes: ["/api/resources/estimates", "/api/resources/estimatelines", "/api/estimates"],
    module: "estimates",
    label: "Estimates",
  },
  {
    prefixes: [
      "/api/resources/payments",
      "/api/resources/onlinepaymentorders",
      "/api/resources/checkoutlinks",
      "/api/resources/otherincomes",
      "/api/resources/otherincome",
      "/api/resources/creditnotes",
      "/api/resources/creditnotelines",
      "/api/checkout-links",
      "/api/payments/list",
      "/api/online-payments/list",
      "/api/credit-notes/list",
      "/api/other-income/list",
    ],
    module: "payments",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Payments",
  },
  {
    prefixes: ["/api/resources/clients", "/api/resources/clientcontacts", "/api/clients"],
    module: "clients",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Clients",
  },
  {
    prefixes: [
      "/api/resources/timeentries",
      "/api/time-entries/list",
      "/api/resources/services",
      "/api/resources/servicerates",
      "/api/resources/tasks",
    ],
    module: "timeTracking",
    alt: "projects",
    label: "Time Tracking",
  },
  {
    // /api/projects/:id/comments and /files: the project's discussion and files.
    prefixes: ["/api/resources/projects", "/api/resources/projectservices", "/api/projects"],
    module: "projects",
    alt: "timeTracking",
    label: "Projects",
  },
  {
    prefixes: [
      "/api/resources/bills",
      "/api/resources/billlines",
      "/api/resources/billpayments",
      "/api/bills",
    ],
    module: "bills",
    label: "Bills",
  },
  // The bill editor adds vendors inline.
  {
    prefixes: ["/api/resources/billvendors"],
    module: "vendors",
    alt: "bills",
    altWrites: () => true,
    label: "Vendors",
  },
  {
    prefixes: ["/api/resources/items", "/api/resources/taxes"],
    module: "itemsAndServices",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Items & Services",
  },
  { prefixes: ["/api/dashboard"], module: "dashboard", label: "the Dashboard" },
  { prefixes: ["/api/apps"], module: "apps", label: "Apps" },
  {
    prefixes: ["/api/emails", "/api/resources/sentemails"],
    module: "invoices",
    alt: "estimates",
    altWrites: () => true,
    label: "Email",
  },
  // The activity history shown on invoice and estimate pages.
  {
    prefixes: ["/api/resources/auditlogs"],
    module: "invoices",
    alt: "estimates",
    label: "Activity",
  },
  {
    prefixes: ["/api/files"],
    module: "expenses",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Files",
  },
];

const BLOCKED_GENERIC_RESOURCES_LOWER = new Set(
  [...BLOCKED_GENERIC_RESOURCES].map((name) => name.toLowerCase()),
);

/**
 * The path the rules below compare against. The router matches routes case-insensitively and
 * ignores a trailing slash (`/api/clients/x/MERGE/` reaches the merge route), so the rules must see
 * the same path the router does: lowercased, repeated slashes collapsed, no trailing slash. Every
 * literal path in this file is lowercase for that reason.
 */
export function normalizeApiPath(pathname: string): string {
  const path = pathname
    .split(/[?#]/, 1)[0]
    .replaceAll(/\/{2,}/g, "/")
    .toLowerCase();
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Checks if a request to an API path/method is permitted for the given user's resolved permissions.
 * Deny by default: any path that is not explicitly listed is only available to owners and admins.
 * Authentication (a valid session) is enforced separately by the API middleware.
 */
export function checkApiEndpointPermission(
  method: string,
  pathname: string,
  perms: EndpointPermissions,
): PermissionCheck {
  pathname = normalizeApiPath(pathname);
  method = method.toUpperCase();
  const isMutation =
    method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
  const isDelete = method === "DELETE";

  // Generic access to identity/credential tables is never allowed, for any role.
  const resourceMatch = pathname.match(/^\/api\/resources\/([^/]+)/);
  if (resourceMatch && BLOCKED_GENERIC_RESOURCES_LOWER.has(resourceMatch[1])) {
    return { allowed: false, reason: "This resource is not available through the generic API" };
  }

  if (perms.role === "owner") return { allowed: true };

  // Personal endpoints every signed-in user may use.
  if (
    pathname === "/api/auth/session" ||
    pathname === "/api/auth/logout" ||
    pathname === "/api/auth/change-password" ||
    pathname === "/api/auth/profile" ||
    // Confirming your own sign-in email (joining another business needs it).
    pathname === "/api/auth/verify-email/send" ||
    pathname === "/api/auth/tokens" ||
    pathname.startsWith("/api/auth/tokens/") ||
    pathname === "/api/auth/push" ||
    pathname.startsWith("/api/auth/push/") ||
    pathname === "/api/auth/connected-apps" ||
    pathname === "/api/auth/access-review" ||
    pathname.startsWith("/api/auth/connected-apps/") ||
    pathname === "/api/oauth/authorize" ||
    pathname === "/api/mcp" ||
    // Another business's MCP endpoint (#290); the Worker only routes real business ids here.
    /^\/api\/mcp\/[^/]+$/.test(pathname) ||
    pathname === "/api/notifications" ||
    pathname === "/api/notifications/mark-read" ||
    pathname === "/api/notifications/seen" ||
    pathname === "/api/notifications/preferences" ||
    // Each member's own dashboard layout (widget order and hidden widgets, #567).
    pathname === "/api/dashboard/layout" ||
    pathname === "/api/team-members/roles" ||
    (pathname === "/api/business-profile" && method === "GET") ||
    // Anyone may start a business of their own (#755); it changes nothing in this one.
    (pathname === "/api/businesses" && (method === "GET" || method === "POST")) ||
    // Your own invitations and memberships (#290): accept, decline, leave.
    /^\/api\/businesses\/[^/]+\/(?:accept|decline|leave)$/.test(pathname)
  ) {
    return { allowed: true };
  }

  // Admin tooling and Settings → Backups (the whole database) are owner-only.
  // The error tracking test (Settings) and the development-only alarm trigger are owner-only too.
  if (
    pathname.startsWith("/api/admin/") ||
    pathname.startsWith("/api/backups") ||
    pathname === "/api/system/error-tracking-test" ||
    pathname === "/api/system/run-alarm"
  ) {
    return { allowed: false, reason: "Only the account owner can use this endpoint" };
  }

  // Importing data (Settings → Import from FreshBooks) is for owners and admins.
  if (pathname.startsWith("/api/import/")) {
    if (perms.level < ROLE_DEFINITIONS.admin.level) {
      return {
        allowed: false,
        requiredModule: "settings",
        reason: "Only owners and admins can import data",
      };
    }
    return { allowed: true };
  }

  // Discarding an emailed receipt waiting for review isn't deleting a record (a draft never reached
  // the books), so it doesn't need Delete Records. The op lets a member without it discard only their
  // own drafts (src/server/ops/domain-expense-drafts.ts); the Expenses module check below still applies.
  const isDraftDiscard = isDelete && /^\/api\/expenses\/drafts\/[^/]+$/.test(pathname);

  // A member's own unbilled time entries and expenses are theirs to delete, as in FreshBooks (an
  // Employee manages "only their own time entries" and "only their own expenses"). The ops check
  // it's their own and not on an invoice (assertMayDelete in src/server/ops/record-scope.ts);
  // anything else still needs Delete Records.
  const isOwnWorkDelete = isDelete && OWN_WORK_DELETE.test(pathname);

  if (isDelete && !isDraftDiscard && !isOwnWorkDelete && !perms.capabilities.canDeleteRecords) {
    return {
      allowed: false,
      requiredCapability: "canDeleteRecords",
      reason: `Role '${perms.role}' does not have permission to delete records`,
    };
  }

  if (pathname.startsWith("/api/team-members")) {
    if (!perms.modules.teamMembers) return denyModule(perms, "teamMembers", "Team Members");
    if (
      isMutation &&
      !perms.capabilities.canInviteTeamMembers &&
      !perms.capabilities.canEditTeamRoles
    ) {
      return {
        allowed: false,
        requiredModule: "teamMembers",
        requiredCapability: "canEditTeamRoles",
        reason: `Role '${perms.role}' cannot create or modify team members`,
      };
    }
    return { allowed: true };
  }

  // Bank connections, statement imports, matching and reconciliation (/api/banking/reconciliations,
  // /api/banking/transactions/:id/match): the Banking module to read, Manage Bank Connections to change.
  if (
    pathname.startsWith("/api/banking") ||
    pathname.startsWith("/api/resources/bankconnections") ||
    pathname.startsWith("/api/resources/banktransactions")
  ) {
    if (!perms.modules.banking) return denyModule(perms, "banking", "Bank Connections");
    if (isMutation && !perms.capabilities.canManageBankConnections) {
      return {
        allowed: false,
        requiredCapability: "canManageBankConnections",
        reason: `Role '${perms.role}' cannot modify Bank Connections`,
      };
    }
    return { allowed: true };
  }

  // The reminder and late-fee defaults the invoice editor shows ("Default settings: …"): anyone who
  // creates invoices may read them (FreshBooks shows them on every new invoice). Changing them stays
  // with Settings below.
  if (
    method === "GET" &&
    pathname === "/api/settings/reminders" &&
    perms.modules.invoices &&
    perms.capabilities.canCreateInvoices
  ) {
    return { allowed: true };
  }

  // How many processing-fee expenses saving Payment Options adds (#785): for those who can save it.
  if (pathname === "/api/settings/payment-options/fee-expenses-preview") {
    if (!perms.modules.settings) return denyModule(perms, "settings", "Business Settings");
    if (perms.level < ROLE_DEFINITIONS.admin.level)
      return {
        allowed: false,
        requiredModule: "settings",
        reason: "Only owners and admins can change settings",
      };
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/settings") ||
    pathname.startsWith("/api/business-profile") ||
    pathname.startsWith("/api/businesses")
  ) {
    if (!perms.modules.settings) return denyModule(perms, "settings", "Business Settings");
    if (isMutation && perms.level < ROLE_DEFINITIONS.admin.level) {
      return {
        allowed: false,
        requiredModule: "settings",
        reason: "Only owners and admins can change settings",
      };
    }
    return { allowed: true };
  }

  // Charging a client's saved card or bank account again (Retry payment), or charging a card entered
  // by staff (virtual terminal): owners and admins only.
  if (
    isMutation &&
    /^\/api\/invoices\/[^/]+\/(autopay|charge)(\/|$)/.test(pathname) &&
    perms.level < ROLE_DEFINITIONS.admin.level
  ) {
    return {
      allowed: false,
      requiredModule: "invoices",
      reason: "Only owners and admins can charge a client's payment method",
    };
  }

  if (pathname.startsWith("/api/reports")) {
    if (!perms.modules.reports) return denyModule(perms, "reports", "Financial Reports");
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/invoices") ||
    pathname.startsWith("/api/resources/invoices") ||
    pathname.startsWith("/api/resources/invoicelines") ||
    pathname.startsWith("/api/resources/invoicepaymentoptions") ||
    pathname.startsWith("/api/resources/paymentoptions") ||
    pathname.startsWith("/api/resources/recurringprofiles") ||
    pathname.startsWith("/api/resources/invoiceprofiles") ||
    pathname.startsWith("/api/resources/retainers")
  ) {
    if (!perms.modules.invoices) return denyModule(perms, "invoices", "Invoices");
    if (isMutation && !perms.capabilities.canCreateInvoices) {
      return {
        allowed: false,
        requiredCapability: "canCreateInvoices",
        reason: `Role '${perms.role}' has read-only access to Invoices`,
      };
    }
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/resources/journalentryaccounts") ||
    pathname.startsWith("/api/resources/journalentrysubaccounts") ||
    pathname.startsWith("/api/resources/journalentrydetails") ||
    pathname.startsWith("/api/resources/manualjournalentries") ||
    // Sales tax payments post journal entries against Sales Taxes Payable.
    pathname === "/api/tax-payments" ||
    pathname.startsWith("/api/tax-payments/")
  ) {
    if (!perms.modules.accounting)
      return denyModule(perms, "accounting", "Accounting & Journal Entries");
    if (isMutation && !perms.capabilities.canPostJournalEntries) {
      return {
        allowed: false,
        requiredCapability: "canPostJournalEntries",
        reason: `Role '${perms.role}' cannot post Journal Entries`,
      };
    }
    return { allowed: true };
  }

  // Mileage rates (Expenses → Mileage → Rates) apply to everyone's trips: owners and admins change them.
  if (pathname === "/api/expenses/mileage/rates" && isMutation) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "expenses",
      reason: "Only owners and admins can change mileage rates",
    };
  }

  // "Send a thank you" for a payment (#629): whoever works with payments, or creates invoices.
  if (/^\/api\/payments\/[^/]+\/thank-you$/.test(pathname)) {
    if (perms.modules.payments || (perms.modules.invoices && perms.capabilities.canCreateInvoices))
      return { allowed: true };
    return denyModule(perms, "payments", "Payments");
  }

  // Refunding an online payment sends money back to the client: owners and admins only, as in
  // FreshBooks.
  if (pathname.startsWith("/api/payments/") && pathname.endsWith("/refund")) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "payments",
      reason: "Only owners and admins can refund payments",
    };
  }

  // Employees see the clients they work with, read-only (src/server/services/record-scope.ts).
  if (
    isMutation &&
    /^\/api\/resources\/(clients|clientcontacts)(\/|$)/.test(pathname) &&
    (perms.modules.clients || perms.modules.invoices) &&
    !seesAllClients(perms)
  ) {
    return {
      allowed: false,
      requiredModule: "clients",
      reason: `Role '${perms.role}' can view the clients they work with but not change them`,
    };
  }

  // Employees and contractors work on the projects they're assigned to; adding projects is for roles
  // that see them all (src/server/services/record-scope.ts).
  if (method === "POST" && pathname === "/api/resources/projects" && !seesAllProjects(perms)) {
    return {
      allowed: false,
      requiredModule: "projects",
      reason: `Role '${perms.role}' works on assigned projects but can't add new ones`,
    };
  }

  // Merging two clients moves every record of one onto the other and deletes it; taking away a
  // client team member's portal access: owners and admins only.
  if (/^\/api\/clients\/[^/]+\/merge$/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can merge clients",
    };
  }
  if (isMutation && /^\/api\/clients\/[^/]+\/portal-team(\/|$)/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can remove portal team members",
    };
  }

  // Inviting a client to their client account emails them a sign-in link: owners and admins only.
  if (/^\/api\/clients\/[^/]+\/portal-invite$/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can send portal invites",
    };
  }

  // Requesting a client's card details emails them a sign-in link too: owners and admins only.
  if (/^\/api\/clients\/[^/]+\/card-request$/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can request card details",
    };
  }

  // Sending an email (an invoice, estimate or statement) is a change, not a read: members with
  // read-only Invoices (Accountants, as in FreshBooks) can read the email history but not send.
  if (
    isMutation &&
    (pathname === "/api/emails" || pathname.startsWith("/api/emails/")) &&
    !perms.capabilities.canCreateInvoices &&
    !perms.modules.estimates
  ) {
    return {
      allowed: false,
      requiredCapability: "canCreateInvoices",
      reason: `Role '${perms.role}' has read-only access to Invoices and can't send emails`,
    };
  }

  // Agreements (#361) sit with Estimates: reading needs the Estimates module, creating, sending and
  // voiding need Create Invoices (FreshBooks' "create and send estimates"), and countersigning for
  // the business is for owners and admins.
  if (pathname === "/api/agreements" || pathname.startsWith("/api/agreements/")) {
    if (!perms.modules.estimates) return denyModule(perms, "estimates", "Agreements");
    if (isMutation && /^\/api\/agreements\/[^/]+\/countersign$/.test(pathname)) {
      if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
      return {
        allowed: false,
        requiredModule: "estimates",
        reason: "Only owners and admins can countersign agreements",
      };
    }
    if (isMutation && !perms.capabilities.canCreateInvoices) {
      return {
        allowed: false,
        requiredCapability: "canCreateInvoices",
        reason: `Role '${perms.role}' has read-only access to Agreements`,
      };
    }
    return { allowed: true };
  }

  for (const rule of RESOURCE_MODULES) {
    if (
      rule.prefixes.some(
        (p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(`${p}?`),
      )
    ) {
      if (perms.modules[rule.module]) return { allowed: true };
      if (rule.alt && perms.modules[rule.alt]) {
        if (!isMutation || rule.altWrites?.(perms)) return { allowed: true };
        return {
          allowed: false,
          requiredModule: rule.module,
          reason: `Role '${perms.role}' has read-only access to ${rule.label}`,
        };
      }
      return denyModule(perms, rule.module, rule.label);
    }
  }

  // Owner/admin areas with no module of their own: outbound webhooks (Settings → Webhooks), the
  // update check, and generic resources no rule above names.
  if (
    pathname.startsWith("/api/integrations/") ||
    pathname === "/api/system/update" ||
    pathname.startsWith("/api/resources/")
  ) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return { allowed: false, reason: "Only owners and admins can use this endpoint" };
  }

  // Deny by default. Admins (who hold every module) may use the remaining endpoints.
  if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true, fallback: true };
  return {
    allowed: false,
    fallback: true,
    reason: `Role '${perms.role}' does not have access to this endpoint`,
  };
}
