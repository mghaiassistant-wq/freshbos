/**
 * GET/PUT /api/dashboard/layout: the signed-in member's dashboard layout (the widgets' order and the
 * ones they hid), kept on the server so it follows them to every device and browser, as FreshBooks
 * remembers "your dashboard customization" (#567). Stored in the member's user row (raw_json), next to
 * their other per-user settings. Widget ids are the client's (src/client/pages/reporting/dashboard-layout.ts).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { users } from "../../db/schema";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const widgetId = z
  .string()
  .trim()
  .max(40)
  .regex(/^[a-z][a-z0-9-]*$/);

export const DashboardLayoutInput = z.object({
  /** Widget ids in the order the member put them (unknown ones are ignored by the page). */
  order: z.array(widgetId).max(40),
  /** Widget ids the member hid. */
  hidden: z.array(widgetId).max(40),
});

export type DashboardLayout = z.infer<typeof DashboardLayoutInput>;

const KEY = "dashboardLayout";

function userRow(ctx: OpContext) {
  return ctx.db
    .select({ rawJson: users.rawJson })
    .from(users)
    .where(eq(users.sourceId, ctx.session!.userSourceId))
    .get();
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The saved layout, or null when the member never saved one (the page shows the default). */
export const getDashboardLayout = defineOp({
  access: "session",
  run: (ctx) => {
    const raw = userRow(ctx)?.rawJson;
    const saved = isRecord(raw) ? DashboardLayoutInput.safeParse(raw[KEY]) : null;
    return { data: saved?.success ? saved.data : null };
  },
});

/** Saves the member's layout. `null`-like reset is a PUT of the default (or DELETE). */
export const saveDashboardLayout = defineOp({
  access: "session",
  input: DashboardLayoutInput,
  run: (ctx, input) => {
    const row = userRow(ctx);
    if (!row) return { data: null };
    const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
    // Each id once, in order.
    const layout: DashboardLayout = {
      order: Array.from(new Set(input.order)),
      hidden: Array.from(new Set(input.hidden)),
    };
    raw[KEY] = layout;
    ctx.db
      .update(users)
      .set({ rawJson: raw })
      .where(eq(users.sourceId, ctx.session!.userSourceId))
      .run();
    return { data: layout };
  },
});

/** Reset to Default: forgets the saved layout. */
export const resetDashboardLayout = defineOp({
  access: "session",
  run: (ctx) => {
    const row = userRow(ctx);
    if (row && isRecord(row.rawJson) && KEY in row.rawJson) {
      const raw = { ...row.rawJson };
      delete raw[KEY];
      ctx.db
        .update(users)
        .set({ rawJson: raw })
        .where(eq(users.sourceId, ctx.session!.userSourceId))
        .run();
    }
    return { data: null };
  },
});
