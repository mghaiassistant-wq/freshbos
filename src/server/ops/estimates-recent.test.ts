/**
 * GET /api/estimates/recent: the estimates created most recently, for New Estimate's Create from
 * Recent… and the Terms a new estimate remembers from the last one (FreshBooks parity, #515, #516).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Recent estimates", () => {
  it("lists the newest created first, leaves deleted ones out, and carries their terms", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const made: string[] = [];
    // Created in this order, though the later ones are dated earlier.
    for (let i = 0; i < 4; i += 1) {
      const res = await app.request("POST", "/api/resources/estimates", {
        clientSourceId: acme.sourceId,
        createDate: `2025-04-0${9 - i}`,
        terms: `Terms ${i}`,
        lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      });
      expect(res.status).toBeLessThan(300);
      made.push(res.json.data.sourceId);
    }

    const recent = async (qs = "") =>
      (await app.request("GET", `/api/estimates/recent${qs}`)).json.data as Array<{
        sourceId: string;
        terms: string | null;
      }>;
    expect((await recent()).map((e) => e.sourceId)).toEqual([...made].reverse());
    const [last] = await recent("?limit=1");
    expect(last.sourceId).toBe(made[3]);
    expect(last.terms).toBe("Terms 3");

    await app.request("DELETE", `/api/resources/estimates/${made[3]}`);
    expect((await recent("?limit=1"))[0].terms).toBe("Terms 2");
    expect(await recent()).toHaveLength(3);
  });
});
