// Keyboard shortcuts (`?` → Keyboard Shortcuts): `g` chords go to a page, `c` chords open a new
// record. Matches FreshBooks' list ("What are the keyboard shortcuts?") with two-key chords.
import { canRequest } from "./can";
import type { SessionPermissions } from "./session";

export type Shortcut = {
  keys: [string, string];
  label: string;
  to: string;
  /** The page's permission module (its route's staticData.module). */
  moduleKey: string;
  /** For `c` chords: the request that saves the new record. Hidden when the role can't make it. */
  create?: string;
};

export const SHORTCUTS_LIST: Shortcut[] = [
  { keys: ["g", "d"], label: "Go to Dashboard", to: "/", moduleKey: "dashboard" },
  { keys: ["g", "c"], label: "Go to Clients", to: "/clients", moduleKey: "clients" },
  { keys: ["g", "e"], label: "Go to Estimates", to: "/estimates", moduleKey: "estimates" },
  { keys: ["g", "i"], label: "Go to Invoices", to: "/invoices", moduleKey: "invoices" },
  { keys: ["g", "p"], label: "Go to Payments", to: "/payments", moduleKey: "payments" },
  {
    keys: ["g", "o"],
    label: "Go to Online Payments",
    to: "/online-payments",
    moduleKey: "payments",
  },
  { keys: ["g", "x"], label: "Go to Expenses", to: "/expenses", moduleKey: "expenses" },
  { keys: ["g", "j"], label: "Go to Projects", to: "/projects", moduleKey: "projects" },
  {
    keys: ["g", "t"],
    label: "Go to Time Tracking",
    to: "/time-tracking",
    moduleKey: "timeTracking",
  },
  { keys: ["g", "a"], label: "Go to Accounting", to: "/accounting", moduleKey: "accounting" },
  { keys: ["g", "r"], label: "Go to Reports", to: "/reports", moduleKey: "reports" },
  {
    keys: ["c", "i"],
    label: "Create New Invoice",
    to: "/invoices/new",
    moduleKey: "invoices",
    create: "/api/resources/invoices",
  },
  {
    keys: ["c", "e"],
    label: "Create New Estimate",
    to: "/estimates/new",
    moduleKey: "estimates",
    create: "/api/resources/estimates",
  },
  {
    keys: ["c", "c"],
    label: "Create New Client",
    to: "/clients/new",
    moduleKey: "clients",
    create: "/api/resources/clients",
  },
  {
    keys: ["c", "x"],
    label: "Create New Expense",
    to: "/expenses/new",
    moduleKey: "expenses",
    create: "/api/resources/expenses",
  },
  {
    keys: ["c", "j"],
    label: "Create New Project",
    to: "/projects/new",
    moduleKey: "projects",
    create: "/api/resources/projects",
  },
];

/** True when the member's role may open the shortcut's page and, for `c` chords, save the record. */
export function shortcutAllowed(permissions: SessionPermissions, shortcut: Shortcut): boolean {
  if (permissions.modules[shortcut.moduleKey] !== true) return false;
  return shortcut.create ? canRequest(permissions, "POST", shortcut.create) : true;
}

/** The shortcuts the member may use, in list order. */
export function availableShortcuts(permissions: SessionPermissions): Shortcut[] {
  return SHORTCUTS_LIST.filter((shortcut) => shortcutAllowed(permissions, shortcut));
}

/** The shortcut for a two-key chord, if the member may use it. */
export function shortcutForChord(
  permissions: SessionPermissions,
  prefix: string,
  key: string,
): Shortcut | undefined {
  return availableShortcuts(permissions).find((s) => s.keys[0] === prefix && s.keys[1] === key);
}
