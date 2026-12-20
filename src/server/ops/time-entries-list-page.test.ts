/** GET /api/time-entries/list: Time Tracking's entries filtered, sorted and paged on the server. */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Time entries list on the server", () => {
  it("pages and filters the All list, reads a calendar's days, and finds the latest day", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const project = (
      await app.request("POST", "/api/resources/projects", {
        title: "Website",
        clientSourceId: client.sourceId,
      })
    ).json.data;
    for (let i = 0; i < 9; i += 1)
      await app.request("POST", "/api/resources/timeEntries", {
        clientSourceId: client.sourceId,
        projectSourceId: i % 3 ? project.sourceId : undefined,
        note: i === 4 ? "Kickoff call" : `Work ${i}`,
        duration: 1800 * (i + 1),
        billable: i !== 8,
        isLogged: true,
        startedAt: `2025-0${(i % 3) + 4}-1${i}T10:00:00`,
      });

    const list = async (qs: string) =>
      (await app.request("GET", `/api/time-entries/list?${qs}`)).json.data;
    const page = await list("limit=4");
    expect(page.total).toBe(9);
    expect(page.rows).toHaveLength(4);
    expect(page.latestDate).toBe("2025-06-18");
    expect(page.hasEntries).toBe(true);
    expect((await list("q=kickoff")).total).toBe(1);
    expect((await list(`project=${project.sourceId}`)).total).toBe(6);
    expect((await list("status=Non-Billable")).total).toBe(1);
    expect((await list("latestBefore=2025-06-01&limit=1")).latestBefore).toBe("2025-05-17");
    const byDuration = await list("sort=durationStatus&dir=asc&limit=2");
    expect(byDuration.rows.map((r: { duration: number }) => r.duration)).toEqual([1800, 3600]);
    const april = await list("window=1&from=2025-04-01&to=2025-04-30");
    expect(april.rows).toHaveLength(3);
    expect(april.rows[0]).toMatchObject({ clientName: "Acme Inc." });
    const all = await list("all=1");
    expect(all.rows).toHaveLength(9);
    const noProject = all.rows.find((r: { projectSourceId: string | null }) => !r.projectSourceId);
    expect(noProject).toMatchObject({ projectName: "No project", serviceName: "No service" });
  });
});
