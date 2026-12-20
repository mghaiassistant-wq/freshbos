import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { autobillRetries } from "../../db/schema";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { resolveMemberPermissions } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

/** POST /api/system/run-alarm (#471): development only, for end-to-end tests of AutoPay retries. */
async function owner(production: boolean, alarms: number[] = []) {
  const t = createTestApp({ production }, { scheduleAlarm: (at) => void alarms.push(at) });
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

/** Tomorrow, as a retry's time: the same for every retry in a test. */
const later = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

function scheduleRetry(t: Awaited<ReturnType<typeof owner>>, invoiceSourceId: string) {
  t.db
    .insert(autobillRetries)
    .values({
      invoiceSourceId,
      attempt: 2,
      dueAt: later,
      status: "scheduled",
      trigger: "schedule",
      createdAt: later,
      updatedAt: later,
    })
    .run();
}

const dueAt = (t: Awaited<ReturnType<typeof owner>>, id: string) =>
  t.db.select().from(autobillRetries).where(eq(autobillRetries.invoiceSourceId, id)).get()!.dueAt;

describe("run-alarm", () => {
  it("is refused in production, and changes nothing", async () => {
    const alarms: number[] = [];
    const t = await owner(true, alarms);
    scheduleRetry(t, "inv-1");
    const before = alarms.length;
    const res = await t.request("POST", "/api/system/run-alarm");
    expect(res.status).toBe(404);
    expect(dueAt(t, "inv-1")).toBe(later);
    expect(alarms.slice(before).some((at) => at <= Date.now())).toBe(false);
    t.close();
  });

  it("in development makes the invoice's scheduled retry due now and runs the alarm", async () => {
    const alarms: number[] = [];
    const t = await owner(false, alarms);
    scheduleRetry(t, "inv-1");
    scheduleRetry(t, "inv-2");
    const start = Date.now();
    const res = await t.request("POST", "/api/system/run-alarm?invoiceSourceId=inv-1");
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, retriesDue: 1 });
    expect(Date.parse(dueAt(t, "inv-1"))).toBeLessThanOrEqual(Date.now());
    // Another invoice's retry keeps its time.
    expect(dueAt(t, "inv-2")).toBe(later);
    expect(alarms.some((at) => at >= start && at <= Date.now())).toBe(true);
    t.close();
  });

  it("is for the owner only", () => {
    const allowed = (role: string) =>
      checkApiEndpointPermission("POST", "/api/system/run-alarm", resolveMemberPermissions(role))
        .allowed;
    expect(allowed("owner")).toBe(true);
    expect(allowed("admin")).toBe(false);
    expect(allowed("manager")).toBe(false);
  });
});
