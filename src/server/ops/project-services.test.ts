// A project's services (#575): picked on New/Edit Project, defaults from Settings → Time Tracking,
// and the project's own Time Entry Details / Project Profitability reports (#577).
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

let ip = 0;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "CF-Connecting-IP": `10.89.0.${++ip}` },
  );
  expect(res.status).toBe(200);
  t.db
    .insert(schema.clients)
    .values({ sourceId: "c-acme", organization: "Acme Inc.", currencyCode: "USD", rawJson: {} })
    .run();
  t.db
    .insert(schema.services)
    .values([
      { sourceId: "svc-design", name: "Design", billable: true, rawJson: {} },
      { sourceId: "svc-dev", name: "Development", billable: true, rawJson: {} },
      { sourceId: "svc-old", name: "Old", billable: true, visibilityState: 1, rawJson: {} },
    ])
    .run();
  return t;
}

const ids = (project: { services?: Array<{ serviceSourceId: string }> }) =>
  (project.services ?? []).map((s) => s.serviceSourceId).sort();

describe("project services", () => {
  it("sets, replaces and clears a project's services", async () => {
    const t = await setup();
    const created = await t.request("POST", "/api/resources/projects", {
      title: "Website",
      clientSourceId: "c-acme",
      serviceIds: ["svc-design"],
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    expect(ids(created.json.data)).toEqual(["svc-design"]);
    expect(created.json.data.rawJson.services.map((s: { id: string }) => s.id)).toEqual([
      "svc-design",
    ]);

    const swapped = await t.request("PUT", `/api/resources/projects/${id}`, {
      serviceIds: ["svc-dev"],
    });
    expect(swapped.status).toBe(200);
    expect(ids(swapped.json.data)).toEqual(["svc-dev"]);
    expect(swapped.json.data.rawJson.services.map((s: { id: string }) => s.id)).toEqual([
      "svc-dev",
    ]);

    // An edit without serviceIds keeps them.
    const renamed = await t.request("PUT", `/api/resources/projects/${id}`, { title: "Site" });
    expect(ids(renamed.json.data)).toEqual(["svc-dev"]);

    const cleared = await t.request("PUT", `/api/resources/projects/${id}`, { serviceIds: [] });
    expect(ids(cleared.json.data)).toEqual([]);
    expect(cleared.json.data.rawJson.services).toEqual([]);
  });

  it("refuses services that don't exist or were deleted", async () => {
    const t = await setup();
    for (const serviceIds of [["svc-missing"], ["svc-old"], "svc-design"]) {
      const res = await t.request("POST", "/api/resources/projects", {
        title: "Website",
        serviceIds,
      });
      expect(res.status).toBe(400);
    }
  });

  it("starts new projects with Settings → Time Tracking's default services", async () => {
    const t = await setup();
    const saved = await t.request("PUT", "/api/settings/time-tracking", {
      defaultProjectServiceIds: ["svc-dev", "svc-old", "svc-dev"],
    });
    expect(saved.status).toBe(200);
    const profile = await t.request("GET", "/api/business-profile");
    expect(
      profile.json.data?.defaultProjectServiceIds ?? profile.json.defaultProjectServiceIds,
    ).toEqual(["svc-dev", "svc-old"]);

    const plain = await t.request("POST", "/api/resources/projects", { title: "Retainer work" });
    // The deleted default is skipped.
    expect(ids(plain.json.data)).toEqual(["svc-dev"]);

    const own = await t.request("POST", "/api/resources/projects", {
      title: "Design only",
      serviceIds: ["svc-design"],
    });
    expect(ids(own.json.data)).toEqual(["svc-design"]);

    expect(
      (await t.request("PUT", "/api/settings/time-tracking", { defaultProjectServiceIds: "x" }))
        .status,
    ).toBe(400);
  });
});

describe("a project's own reports", () => {
  it("narrows Time Entry Details and Project Profitability to one project", async () => {
    const t = await setup();
    const make = async (title: string) =>
      (
        await t.request("POST", "/api/resources/projects", {
          title,
          clientSourceId: "c-acme",
        })
      ).json.data.sourceId as string;
    const a = await make("Website");
    const b = await make("Mobile App");
    t.db
      .insert(schema.timeEntries)
      .values(
        [a, b].map((projectSourceId, i) => ({
          sourceId: `te-${i}`,
          projectSourceId,
          clientSourceId: "c-acme",
          duration: 3600 * (i + 1),
          startedAt: "2026-06-01T10:00:00",
          isLogged: true,
          billable: true,
          rawJson: {},
        })),
      )
      .run();
    const q = "start=2026-01-01&end=2026-12-31";
    const all = await t.request("GET", `/api/reports/time-entry-details?${q}`);
    const one = await t.request("GET", `/api/reports/time-entry-details?${q}&project=${a}`);
    const lines = (r: { json: { rows: Array<{ kind: string }> } }) =>
      r.json.rows.filter((row) => row.kind === "line").length;
    expect(lines(all)).toBe(2);
    expect(lines(one)).toBe(1);
    expect(one.json.subtitle).toContain("Website");

    const prof = await t.request("GET", `/api/reports/project-profitability?${q}&project=${b}`);
    expect(prof.status).toBe(200);
    const labels = prof.json.rows.map((r: { label: string }) => r.label);
    expect(labels).toContain("Mobile App");
    expect(labels).not.toContain("Website");
  });
});

describe("Services & Rates amounts (#609)", () => {
  it("values each service's unbilled time and what its billed time was invoiced for", async () => {
    const t = await setup();
    const project = (
      await t.request("POST", "/api/resources/projects", {
        title: "Website",
        clientSourceId: "c-acme",
        projectType: "hourly_rate",
        billingMethod: "project_rate",
        rateAmount: 100,
        serviceIds: ["svc-design", "svc-dev"],
      })
    ).json.data;
    const id = project.sourceId as string;
    const entry = (sourceId: string, serviceSourceId: string | null, duration: number) =>
      t.db
        .insert(schema.timeEntries)
        .values({
          sourceId,
          projectSourceId: id,
          clientSourceId: "c-acme",
          serviceSourceId,
          duration,
          startedAt: "2026-06-01T10:00:00",
          isLogged: true,
          billable: true,
          rawJson: {},
        })
        .run();
    entry("te-a", "svc-design", 3600);
    entry("te-b", "svc-dev", 1800);
    const before = (await t.request("GET", `/api/resources/projects/${id}`)).json.data;
    expect(before.serviceAmounts["svc-design"]).toMatchObject({
      unbilledAmount: 100,
      billedAmount: 0,
    });
    expect(before.serviceAmounts["svc-dev"].unbilledAmount).toBe(50);

    const inv = await t.request(
      "POST",
      `/api/resources/projects/${id}/actions/generate_invoice`,
      {},
    );
    expect(inv.status).toBeLessThan(300);
    const after = (await t.request("GET", `/api/resources/projects/${id}`)).json.data;
    expect(after.serviceAmounts["svc-design"]).toMatchObject({
      unbilledAmount: 0,
      billedAmount: 100,
    });
    expect(after.serviceAmounts["svc-dev"].billedAmount).toBe(50);
  });

  it("doesn't value time on a flat-rate project by the hour", async () => {
    const t = await setup();
    const id = (
      await t.request("POST", "/api/resources/projects", {
        title: "Logo",
        clientSourceId: "c-acme",
        projectType: "fixed_price",
        fixedPriceAmount: 900,
      })
    ).json.data.sourceId as string;
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId: "te-f",
        projectSourceId: id,
        clientSourceId: "c-acme",
        serviceSourceId: "svc-design",
        duration: 3600,
        startedAt: "2026-06-01T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();
    const data = (await t.request("GET", `/api/resources/projects/${id}`)).json.data;
    expect(data.serviceAmounts["svc-design"]?.unbilledAmount ?? 0).toBe(0);
  });
});
