/**
 * Projects → project → Duplicate (#615): the copy keeps the project's settings and team, as in
 * FreshBooks. The create body carries `duplicateOf` (the source project's id). The source's default
 * expense markup and service hour budgets are copied unless the body sets them. For members who
 * manage the team (owners, admins), its team assignments and each member's project billable and
 * cost rates (project_member_rates) are copied too, so the copy bills the same rates; a rate frozen
 * at "no rate" (0) isn't: the copy uses that member's profile rate (#683).
 */
import { eq } from "drizzle-orm";
import { projectMemberRates, projects } from "../../db/schema";
import { projectExpenseMarkup, projectServiceBudgets } from "../../shared/project-settings";
import { listTeamMembers, updateTeamMemberRecord } from "../services/auth-service";
import { assertVisible } from "./record-scope";
import { OpError } from "./types";
import type { OpContext } from "./types";

const DUPLICATE_KEY = "duplicateOf";

/**
 * Takes `duplicateOf` out of a project create body and fills in the source's markup and service
 * budgets. Returns the source project id, or null for an ordinary create.
 */
export function takeDuplicateOf(ctx: OpContext, body: Record<string, unknown>): string | null {
  const raw = body[DUPLICATE_KEY];
  delete body[DUPLICATE_KEY];
  if (raw === undefined || raw === null || raw === "") return null;
  const sourceId = String(raw).trim().slice(0, 200);
  const source = ctx.db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
  if (!source) throw new OpError(404, "The project to duplicate was not found");
  assertVisible(ctx, "projects", source);
  if (body.expenseMarkupPercent === undefined && body.expense_markup_percent === undefined) {
    const markup = projectExpenseMarkup(source);
    if (markup > 0) body.expenseMarkupPercent = markup;
  }
  if (body.serviceBudgets === undefined && body.service_budgets === undefined) {
    const budgets = projectServiceBudgets(source);
    if (Object.keys(budgets).length) body.serviceBudgets = budgets;
  }
  return sourceId;
}

/** Copies the source project's team and per-project rates onto the copy (team editors only). */
export function copyProjectTeam(ctx: OpContext, fromId: string, toId: string): void {
  if (!ctx.session?.member.permissions.capabilities.canEditTeamRoles) return;
  for (const m of listTeamMembers(ctx.db)) {
    if (!m.assignedProjectIds.includes(fromId) || m.assignedProjectIds.includes(toId)) continue;
    updateTeamMemberRecord(ctx.db, m.userSourceId, {
      assignedProjectIds: [...m.assignedProjectIds, toId],
    });
  }
  const now = new Date().toISOString().slice(0, 19);
  for (const r of ctx.db
    .select()
    .from(projectMemberRates)
    .where(eq(projectMemberRates.projectSourceId, fromId))
    .all()) {
    // A rate frozen at 0 ("no rate") only keeps the source's unbilled time at its fallback rate
    // (#602 review). The copy is a new project, so that member takes their current profile rate
    // instead, as a profile rate change applies to new projects (#683).
    const billableRate = r.billableRate === 0 ? null : r.billableRate;
    const costRate = r.costRate === 0 ? null : r.costRate;
    if (billableRate === null && costRate === null) continue;
    ctx.db
      .insert(projectMemberRates)
      .values({
        projectSourceId: toId,
        userSourceId: r.userSourceId,
        billableRate,
        costRate,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
  }
}
