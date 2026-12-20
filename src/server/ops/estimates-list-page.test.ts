/**
 * GET /api/estimates/list: the Estimates and Proposals list filtered, sorted and paged on the
 * server (src/shared/estimate-list.ts), each page row whole (as /api/resources/estimates sends it).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Estimates list on the server", () => {
  it("pages, searches, filters and sorts estimates and proposals", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const globex = (
      await app.request("POST", "/api/resources/clients", { organization: "Globex Ltd." })
    ).json.data;
    const made: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await app.request("POST", "/api/resources/estimates", {
        clientSourceId: i < 4 ? acme.sourceId : globex.sourceId,
        createDate: `2025-04-0${i + 1}`,
        status: i % 2 ? "sent" : "draft",
        description: i === 2 ? "Garden redesign" : `Work ${i}`,
        lines: [{ name: "Work", qty: 1, unitCost: 100 + i * 10 }],
        ...(i === 5
          ? {
              documentType: "proposal",
              proposalSections: [{ id: "s1", title: "Overview", content: "The plan." }],
            }
          : {}),
      });
      expect(res.status).toBeLessThan(300);
      made.push(res.json.data.sourceId);
    }
    await app.request("DELETE", `/api/resources/estimates/${made[0]}`);

    const list = async (qs: string) =>
      (await app.request("GET", `/api/estimates/list?${qs}`)).json.data;
    const page = await list("limit=3");
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(3);
    // Whole rows, newest first.
    expect(page.rows[0]).toMatchObject({ sourceId: made[5], lines: expect.any(Array) });
    expect(page.rows.map((r: { createDate: string }) => r.createDate)).toEqual([
      "2025-04-06",
      "2025-04-05",
      "2025-04-04",
    ]);
    expect(page.recent).toHaveLength(4);
    expect((await list("q=garden")).total).toBe(1);
    expect((await list("q=globex")).total).toBe(2);
    expect((await list(`client=${acme.sourceId}`)).total).toBe(3);
    expect((await list("status=Sent")).total).toBe(3);
    expect((await list("docType=proposal")).total).toBe(1);
    expect((await list("docType=estimate")).total).toBe(4);
    expect((await list("currency=EUR")).total).toBe(0);
    expect((await list("view=deleted")).rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([
      made[0],
    ]);
    const byAmount = await list("sort=amount&dir=asc&limit=2");
    expect(byAmount.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([made[1], made[2]]);
    const byClient = await list("sort=client&dir=desc&limit=1");
    expect(byClient.rows[0].clientSourceId).toBe(globex.sourceId);
    const every = await list("all=1");
    expect(every.rows).toHaveLength(5);
    expect(every.rows[0]).toMatchObject({ clientName: expect.any(String), status: "Sent" });
  });
});
