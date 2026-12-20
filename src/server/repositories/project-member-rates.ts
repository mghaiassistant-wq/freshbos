/**
 * Team member rates per project (#559) and per-project cost rates (#578), in
 * `project_member_rates` (migration 50).
 *
 * FreshBooks: a change to a member's profile billable rate applies "to new projects moving forward",
 * and a project has its own per-member rates ("The new rates will apply to the current project
 * only"). So:
 * - a member joining a project gets their current profile rates copied onto it;
 * - a profile rate change first freezes the old rate on every project the member is already on (or
 *   has logged time to), so their unbilled time there keeps its value, unless the editor explicitly
 *   chooses to apply the new rate to existing projects as well;
 * - the project's Team rates edit one project's rates, which re-prices only that project's unbilled
 *   time (time already on an invoice keeps its invoiced amount).
 * A null rate means "use the member's profile rate". A 0 rate means the member had no rate when it
 * was frozen: their time there keeps falling back to the project's other rates (#602 review), so
 * giving them a profile rate later doesn't re-price it.
 */
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients, projectMemberRates, projects, timeEntries } from "../../db/schema";
import { loadReportBusinessInfo } from "./business-info";
import { checkedHourlyRate } from "../../shared/money";
import { listTeamMembers } from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";

export type MemberRates = {
  billableRate: number | null;
  costRate: number | null;
  /**
   * The billable rate's currency (#756): the project's when set in Team Rates, null for a rate
   * copied from the profile (the business's base currency). Cost rates are in the base currency.
   */
  currencyCode: string | null;
};

/**
 * The currency time bills in: its own client's, else its project's client's, else the base currency
 * (the same rule as Time Entry Details and the unbilled-time summaries).
 */
export function entryCurrencyResolver(
  db: DatabaseClient,
): (te: { clientSourceId?: string | null; projectSourceId?: string | null }) => string {
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const projectClient = new Map(
    db
      .select({ sourceId: projects.sourceId, clientSourceId: projects.clientSourceId })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p.clientSourceId]),
  );
  const clientCurrency = new Map(
    db
      .select({ sourceId: clients.sourceId, currencyCode: clients.currencyCode })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, (c.currencyCode || "").toUpperCase()]),
  );
  return (te) => {
    const client =
      te.clientSourceId || (te.projectSourceId ? projectClient.get(te.projectSourceId) : null);
    return (client && clientCurrency.get(client)) || base;
  };
}

/** The currency a project bills in: its client's, else the base currency. */
export function projectCurrencyOf(db: DatabaseClient, projectSourceId: string): string {
  return entryCurrencyResolver(db)({ projectSourceId });
}

const key = (projectSourceId: string, userSourceId: string) =>
  `${projectSourceId}\u0000${userSourceId}`;

const nowIso = () => new Date().toISOString().slice(0, 19);

/**
 * A project rate typed in Team Rates: a positive rate, or null (blank: use the profile rate). The
 * rate already saved (`stored`) is accepted unchanged, even with 3 decimals from before v0.7.2 (#680).
 */
export function projectRateValue(
  value: unknown,
  label = "the rate",
  stored?: number | null,
): number | null {
  const checked = checkedHourlyRate(value, label, { allowZero: false, stored });
  if ("error" in checked) throw new ProjectRateError(checked.error);
  return checked.rate;
}

export class ProjectRateError extends Error {}

/** A stored rate: null (use the profile rate), 0 (frozen as no rate) or a positive rate. */
const storedRate = (v: number | null) => (v === null || !(v >= 0) ? null : v);

/** Every project rate, keyed by project and member user id. */
export function loadProjectMemberRates(db: DatabaseClient): Map<string, MemberRates> {
  const out = new Map<string, MemberRates>();
  try {
    for (const r of db.select().from(projectMemberRates).all()) {
      out.set(key(r.projectSourceId, r.userSourceId), {
        billableRate: storedRate(r.billableRate),
        costRate: storedRate(r.costRate),
        currencyCode: r.currencyCode ? r.currencyCode.toUpperCase() : null,
      });
    }
  } catch {
    // Not migrated yet: no project rates.
  }
  return out;
}

export type MemberRateBook = {
  /** The member's user id for any id time is logged under (user id or membership id). */
  userOf: (identity: string | null | undefined) => string | null;
  /**
   * The billable rate for a member's time on a project: the project's, else the profile rate. With
   * `currency` (what the time bills in), a rate kept in another currency is no rate (0): a USD rate
   * is never billed as yen (#756). Team Rates shows it, to be entered in the project's currency.
   */
  billableRate: (
    projectSourceId: string | null | undefined,
    identity: string | null | undefined,
    currency?: string | null,
  ) => number;
  /** The cost rate for a member's time on a project: the project's, else the profile cost rate. */
  costRate: (
    projectSourceId: string | null | undefined,
    identity: string | null | undefined,
  ) => number;
};

/** Loads members and project rates once; lookups are then in memory. */
export function memberRateBook(db: DatabaseClient): MemberRateBook {
  let members: TeamMemberRecord[] = [];
  try {
    members = listTeamMembers(db);
  } catch {
    // No team tables yet (fresh install).
  }
  const byId = new Map<string, TeamMemberRecord>();
  for (const m of members) {
    if (m.userSourceId) byId.set(m.userSourceId, m);
  }
  for (const m of members) {
    if (m.sourceId && !byId.has(m.sourceId)) byId.set(m.sourceId, m);
  }
  const rates = loadProjectMemberRates(db);
  let base = "";
  try {
    base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  } catch {
    // No business yet.
  }
  const lookup = (pid: string | null | undefined, identity: string | null | undefined) => {
    const m = identity ? byId.get(identity) : undefined;
    const row = pid && m ? rates.get(key(pid, m.userSourceId)) : undefined;
    return { m, row };
  };
  return {
    userOf: (identity) => (identity ? (byId.get(identity)?.userSourceId ?? null) : null),
    billableRate: (pid, identity, currency) => {
      const { m, row } = lookup(pid, identity);
      const want = currency ? currency.toUpperCase() : null;
      if (row && row.billableRate !== null) {
        if (want && (row.currencyCode ?? base) !== want) return 0;
        return row.billableRate;
      }
      if (!m || !(m.billableRate > 0)) return 0;
      // The profile rate is in the business's base currency.
      return want && base && want !== base ? 0 : m.billableRate;
    },
    costRate: (pid, identity) => {
      const { m, row } = lookup(pid, identity);
      return row?.costRate ?? (m && m.costRate > 0 ? m.costRate : 0);
    },
  };
}

/** Copies the member's profile rates onto projects they join (an existing project rate stays). */
export function snapshotMemberRates(
  db: DatabaseClient,
  member: Pick<TeamMemberRecord, "userSourceId" | "billableRate" | "costRate">,
  projectSourceIds: Iterable<string>,
): void {
  const billable = member.billableRate > 0 ? member.billableRate : null;
  const cost = member.costRate > 0 ? member.costRate : null;
  if (billable === null && cost === null) return;
  for (const pid of new Set(projectSourceIds)) {
    if (!pid) continue;
    db.insert(projectMemberRates)
      .values({
        projectSourceId: pid,
        userSourceId: member.userSourceId,
        billableRate: billable,
        costRate: cost,
        updatedAt: nowIso(),
      })
      .onConflictDoNothing()
      .run();
  }
}

/** The projects a member is on: assigned to, or with time logged by them. */
export function memberProjectIds(
  db: DatabaseClient,
  member: Pick<TeamMemberRecord, "userSourceId" | "sourceId" | "assignedProjectIds">,
): Set<string> {
  const ids = new Set(member.assignedProjectIds.filter(Boolean));
  const identities = [member.userSourceId, member.sourceId].filter(Boolean);
  if (identities.length === 0) return ids;
  for (const r of db
    .selectDistinct({ pid: timeEntries.projectSourceId })
    .from(timeEntries)
    .where(
      and(
        inArray(timeEntries.identitySourceId, identities),
        isNotNull(timeEntries.projectSourceId),
      ),
    )
    .all()) {
    if (r.pid) ids.add(r.pid);
  }
  return ids;
}

/**
 * Before a profile rate change: keeps the old rate on the projects the member is already on, where
 * the project has no rate of its own yet. Only the rates that are changing are frozen.
 */
export function freezeMemberRates(
  db: DatabaseClient,
  before: TeamMemberRecord,
  changing: { billable: boolean; cost: boolean },
  projectSourceIds: Iterable<string> = memberProjectIds(db, before),
): void {
  // A member without a rate is frozen at 0 ("no member rate"): their time there keeps the rate it
  // fell back to (the project's, a service's or the business default).
  const billable = changing.billable ? Math.max(0, before.billableRate) : null;
  const cost = changing.cost ? Math.max(0, before.costRate) : null;
  if (billable === null && cost === null) return;
  const existing = loadProjectMemberRates(db);
  for (const pid of new Set(projectSourceIds)) {
    if (!pid) continue;
    const row = existing.get(key(pid, before.userSourceId));
    if (!row) {
      db.insert(projectMemberRates)
        .values({
          projectSourceId: pid,
          userSourceId: before.userSourceId,
          billableRate: billable,
          costRate: cost,
          updatedAt: nowIso(),
        })
        .onConflictDoNothing()
        .run();
      continue;
    }
    const set: Partial<typeof projectMemberRates.$inferInsert> = {};
    if (billable !== null && row.billableRate === null) set.billableRate = billable;
    if (cost !== null && row.costRate === null) set.costRate = cost;
    if (Object.keys(set).length === 0) continue;
    db.update(projectMemberRates)
      .set({ ...set, updatedAt: nowIso() })
      .where(
        and(
          eq(projectMemberRates.projectSourceId, pid),
          eq(projectMemberRates.userSourceId, before.userSourceId),
        ),
      )
      .run();
  }
}

/**
 * The editor's explicit choice to apply a new profile rate to the member's existing projects too:
 * clears those projects' own rate for it, so they use the profile rate again.
 */
export function applyProfileRatesToProjects(
  db: DatabaseClient,
  userSourceId: string,
  which: { billable: boolean; cost: boolean },
): void {
  if (which.billable) {
    db.update(projectMemberRates)
      .set({ billableRate: null, updatedAt: nowIso() })
      .where(eq(projectMemberRates.userSourceId, userSourceId))
      .run();
  }
  if (which.cost) {
    db.update(projectMemberRates)
      .set({ costRate: null, updatedAt: nowIso() })
      .where(eq(projectMemberRates.userSourceId, userSourceId))
      .run();
  }
}

export type ProjectTeamRate = {
  userSourceId: string;
  name: string;
  status: string;
  assigned: boolean;
  /** The member's profile rates. */
  profileBillableRate: number;
  profileCostRate: number;
  /** This project's own rates (null: the profile rate applies). */
  billableRate: number | null;
  costRate: number | null;
  /** The currency of the billable rate that applies (the project's own, else the profile's). */
  billableCurrency: string;
  /**
   * The billable rate that applies is in another currency than the project bills in (#756): it
   * isn't used, and has to be entered in the project's currency.
   */
  billableCurrencyMismatch: boolean;
};

/**
 * The project's Team rates: its manager, the members assigned to it, and anyone who logged time to
 * it or has a rate on it, with their project and profile rates.
 */
export function projectTeamRates(db: DatabaseClient, projectSourceId: string): ProjectTeamRate[] {
  const project = db
    .select({ manager: projects.projectManagerId })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  const members = listTeamMembers(db);
  const rows = db
    .select()
    .from(projectMemberRates)
    .where(eq(projectMemberRates.projectSourceId, projectSourceId))
    .all();
  const rowByUser = new Map(rows.map((r) => [r.userSourceId, r]));
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const currency = projectCurrencyOf(db, projectSourceId);
  const loggers = new Set(
    db
      .selectDistinct({ id: timeEntries.identitySourceId })
      .from(timeEntries)
      .where(eq(timeEntries.projectSourceId, projectSourceId))
      .all()
      .map((r) => r.id ?? ""),
  );
  const out: ProjectTeamRate[] = [];
  for (const m of members) {
    // The project manager is on the team whether or not they're in its list (#684).
    const assigned =
      m.assignedProjectIds.includes(projectSourceId) ||
      Boolean(project?.manager && project.manager === m.userSourceId);
    const on =
      assigned ||
      (project?.manager && project.manager === m.userSourceId) ||
      loggers.has(m.userSourceId) ||
      loggers.has(m.sourceId) ||
      rowByUser.has(m.userSourceId);
    if (!on) continue;
    const row = rowByUser.get(m.userSourceId);
    const own = row ? storedRate(row.billableRate) : null;
    const billableCurrency = own !== null ? (row?.currencyCode || base).toUpperCase() : base;
    const applied = own !== null ? own : m.billableRate;
    out.push({
      userSourceId: m.userSourceId,
      name: m.fullName || m.email || "Team member",
      status: m.status,
      assigned,
      profileBillableRate: m.billableRate,
      profileCostRate: m.costRate,
      billableRate: row ? storedRate(row.billableRate) : null,
      costRate: row ? storedRate(row.costRate) : null,
      billableCurrency,
      billableCurrencyMismatch: applied > 0 && billableCurrency !== currency,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Sets one project's rates for the given members (null: back to the profile rate). */
export function setProjectMemberRates(
  db: DatabaseClient,
  projectSourceId: string,
  entries: Array<{ userSourceId: string; billableRate?: unknown; costRate?: unknown }>,
): void {
  const existingOf = (userSourceId: string) =>
    db
      .select()
      .from(projectMemberRates)
      .where(
        and(
          eq(projectMemberRates.projectSourceId, projectSourceId),
          eq(projectMemberRates.userSourceId, userSourceId),
        ),
      )
      .get();
  // Every rate is checked before any is saved, so a bad one saves nothing. A rate already saved
  // here or on the member's profile is accepted unchanged (#680: 3 decimals from before v0.7.2).
  const profile = new Map(
    listTeamMembers(db).map((m) => [
      m.userSourceId,
      { billable: m.billableRate, cost: m.costRate },
    ]),
  );
  // A billable rate typed here is in the project's currency (#756).
  const currency = projectCurrencyOf(db, projectSourceId);
  const checked = entries.map((e) => {
    const existing = existingOf(e.userSourceId);
    const known = (saved: number | null | undefined, fromProfile: number | undefined) =>
      saved !== null && saved !== undefined && saved > 0 ? saved : fromProfile;
    const p = profile.get(e.userSourceId);
    return {
      e,
      existing,
      billableRate:
        e.billableRate !== undefined
          ? projectRateValue(
              e.billableRate,
              "the billable rate",
              known(existing?.billableRate, p?.billable),
            )
          : (existing?.billableRate ?? null),
      costRate:
        e.costRate !== undefined
          ? projectRateValue(e.costRate, "the cost rate", known(existing?.costRate, p?.cost))
          : (existing?.costRate ?? null),
    };
  });
  for (const { e, existing, billableRate, costRate } of checked) {
    if (existing) {
      db.update(projectMemberRates)
        .set({
          billableRate,
          costRate,
          ...(e.billableRate !== undefined ? { currencyCode: currency } : {}),
          updatedAt: nowIso(),
        })
        .where(eq(projectMemberRates.id, existing.id))
        .run();
    } else {
      db.insert(projectMemberRates)
        .values({
          projectSourceId,
          userSourceId: e.userSourceId,
          billableRate,
          costRate,
          currencyCode: e.billableRate !== undefined ? currency : null,
          updatedAt: nowIso(),
        })
        .run();
    }
  }
}
