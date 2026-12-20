// Small helpers shared by the operations pages (clients, expenses, payments, projects, time tracking).
// Never put real business or personal data here.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useResourceList } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { useBusinessProfile } from "../../lib/business";
import { useSession } from "../../lib/session";
import { entryIdentityId } from "./projects";
import { defaultCurrency, defaultLocale } from "../../lib/format";
import { parseLocalizedAmount } from "../../../shared/money";

/** Common ISO 4217 currencies offered in currency pickers. The business/client currency is always added. */
export const COMMON_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "CAD",
  "AUD",
  "NZD",
  "CHF",
  "JPY",
  "CNY",
  "HKD",
  "SGD",
  "INR",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "CZK",
  "MXN",
  "BRL",
  "ZAR",
] as const;

/** Currency options for a select: the given currencies (e.g. business/client currency) first, then common ones. */
export function currencyOptions(...preferred: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const c of [...preferred, ...COMMON_CURRENCIES]) {
    const code = String(c ?? "")
      .trim()
      .toUpperCase();
    if (code && /^[A-Z]{3}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

/** The business base currency from the business profile. */
export function useBaseCurrency(): string {
  return useBusinessProfile().currency || defaultCurrency();
}

/** Label for work not tied to a client. Uses the configured business name when there is one. */
export function useInternalLabel(): string {
  const { name } = useBusinessProfile();
  return name ? `Internal (${name})` : "Internal";
}

type SessionPayload = {
  authenticated?: boolean;
  user?: {
    sourceId?: string;
    id?: string | number;
    name?: string;
    firstName?: string;
    lastName?: string;
    email?: string;
  } | null;
};

/** Signed-in user's id and display name (from GET /api/auth/session). */
export function useCurrentUser(): { id: string; name: string } {
  const q = useQuery({
    queryKey: ["ops", "session-user"],
    queryFn: async (): Promise<SessionPayload> => {
      const res = await fetch("/api/auth/session", { credentials: "same-origin" });
      if (!res.ok) return {};
      return (await res.json()) as SessionPayload;
    },
    staleTime: 60_000,
  });
  const u = q.data?.user;
  const name =
    u?.name?.trim() ||
    [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() ||
    u?.email ||
    "";
  return { id: String(u?.sourceId ?? u?.id ?? ""), name };
}

/**
 * Map of user id -> display name, from GET /api/team-members (the users table is not exposed through
 * the generic resource API). Members without Team Members access get an empty map: names then fall
 * back to whatever the record stores.
 */
export function useUserNameMap(): Map<string, string> {
  const records = useTeamMemberRecords();
  return useMemo(() => {
    const m = new Map<string, string>();
    for (const u of records) {
      const name = teamMemberName(u);
      if (!name) continue;
      for (const id of [u.userSourceId, u.sourceId]) if (id) m.set(String(id), name);
    }
    return m;
  }, [records]);
}

/** GET /api/team-members, or [] for members without Team Members access. */
export function useTeamMemberRecords(): Array<Record<string, unknown>> {
  const q = useQuery({
    queryKey: ["team-members", "names"],
    queryFn: async () => {
      const res = await fetch("/api/team-members", { credentials: "same-origin" });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
      return json.data ?? [];
    },
    staleTime: 60_000,
    meta: { silentError: true },
  });
  return q.data ?? EMPTY_RECORDS;
}
const EMPTY_RECORDS: Array<Record<string, unknown>> = [];

export function teamMemberName(u: Record<string, unknown>): string {
  return (
    String(u.fullName ?? "").trim() ||
    [u.firstName, u.lastName].filter(Boolean).join(" ").trim() ||
    String(u.email ?? "")
  );
}

export type TimeLogMember = { id: string; name: string };

/**
 * Who a time entry can be logged for (FreshBooks: owners, admins and managers log time for their
 * team; https://support.freshbooks.com/hc/en-us/articles/360004025971). `canPick` is true for roles
 * that see everyone's time; everyone else only logs their own, and the server enforces that
 * (src/server/ops/record-scope.ts). `members` are the active and invited team members, by user id,
 * but not contractors, who log only their own time.
 */
export function useTimeLogMembers(): { canPick: boolean; members: TimeLogMember[] } {
  const caps = useSession().state?.permissions.capabilities ?? {};
  const allowed = caps.canViewAllTimeEntries === true || caps.canApproveTimeAndExpenses === true;
  const records = useTeamMemberRecords();
  const members = useMemo(
    () =>
      records
        // FreshBooks: contractors log (and edit) only their own time.
        .filter((u) => u.active !== false && u.userSourceId && u.role !== "contractor")
        .map((u) => ({ id: String(u.userSourceId), name: teamMemberName(u) || "Team member" }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [records],
  );
  return { canPick: allowed && members.length > 1, members };
}

/**
 * The name to show for the team member who owns a record (a time entry, a project's manager):
 * their name from the team list, else the name the server sent with the record (`serverName`: time
 * entries carry `memberName`, projects `projectManagerName`), else your own name when the record is
 * yours or has no owner, else "Team member". Members without Team Members access get no team list
 * (useUserNameMap), and their own name must not appear on records someone else logged.
 */
export function memberDisplayName(
  names: Map<string, string>,
  currentUser: { id: string; name: string },
  memberId: string | number | null | undefined,
  serverName?: unknown,
): string {
  const id = memberId === null || memberId === undefined ? "" : String(memberId);
  const known = id ? names.get(id) : undefined;
  if (known) return known;
  if (typeof serverName === "string" && serverName.trim()) return serverName.trim();
  if (!id || id === currentUser.id) return currentUser.name || "—";
  return "Team member";
}

/**
 * Whether the signed-in member may edit and delete a time entry, so the page only offers what the
 * server allows (src/shared/api-permissions.ts and assertMayDelete in src/server/ops/record-scope.ts):
 * deleting someone else's entry needs Delete Records, while everyone may delete their own (`own`),
 * as in FreshBooks. Time on an invoice (`locked`) is changed through the invoice.
 * The rows a member gets are already the ones they may see and change (record scope).
 */
export function timeEntryRights(
  can: (method: string, path: string) => boolean,
  locked: boolean,
  mayDelete: boolean = true,
): { canEdit: boolean; canDelete: boolean } {
  return {
    canEdit: !locked && can("PUT", "/api/resources/timeEntries/_"),
    canDelete: !locked && mayDelete && can("DELETE", "/api/resources/timeEntries/_"),
  };
}

/**
 * `(entry) => boolean`: the signed-in member may delete this time entry (Delete Records, or it's
 * their own). Billing locks are checked separately.
 */
export function useMayDeleteTimeEntry(): (entry: GenericRow) => boolean {
  const { state } = useSession();
  const any = state?.permissions.capabilities.canDeleteRecords === true;
  const me = state?.user?.id ?? "";
  return (entry) => any || (Boolean(me) && entryIdentityId(entry) === me);
}

/** Only allow http(s) URLs to be rendered into href attributes. */
export function safeExternalUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url, window.location.origin);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Await an async action and turn failures into an error message (or null on success). */
export async function attempt(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Parse a decimal money/number input. Returns null for blank or invalid input (never NaN). */
export function parseAmount(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  // As typed in the business locale: "1,250.50" (en-US) or "1.250,50" (de-DE). Ambiguous input is refused.
  const s = parseLocalizedAmount(value, defaultLocale());
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Accept list for receipt/document uploads: safe raster images and PDF only (no SVG/HTML). */
export const RECEIPT_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,application/pdf";

/**
 * Upload a file to /api/files/upload, optionally linking it to an entity (e.g. an expense).
 * Throws with the server's message when the upload fails.
 */
export async function uploadFile(
  file: File,
  link?: { entityType?: string; entitySourceId?: string | null; relation?: string },
): Promise<{ sourceId: string } & Record<string, unknown>> {
  const form = new FormData();
  form.append("file", file);
  if (link?.entityType) form.append("entityType", link.entityType);
  if (link?.entitySourceId) form.append("entitySourceId", link.entitySourceId);
  if (link?.relation) form.append("relation", link.relation);
  const res = await fetch("/api/files/upload", {
    method: "POST",
    body: form,
    credentials: "same-origin",
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON error body
  }
  if (!res.ok) {
    throw new Error(String(body.error ?? `Upload failed (${res.status})`));
  }
  const data = (body.data ?? {}) as Record<string, unknown>;
  return { ...data, sourceId: String(data.sourceId ?? data.source_id ?? "") };
}
