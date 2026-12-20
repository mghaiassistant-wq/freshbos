/**
 * #834: a recurring template sent with `linesJson` (the field its GET returns) keeps those lines,
 * instead of saving an active 0.00 template. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = await t.request("POST", "/api/resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  return String(client.json.data.sourceId);
}

describe("recurring templates sent with linesJson (#834)", () => {
  it("takes linesJson as the lines, on create and update", async () => {
    const clientSourceId = await setup();
    const created = await t!.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId,
      frequency: "m",
      linesJson: [{ name: "Retainer", qty: 1, unitCost: 250 }],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = String(created.json.data.sourceId);
    expect(Number(created.json.data.amount)).toBe(250);

    // What GET returns can be sent back as it is.
    const got = await t!.request("GET", `/api/resources/recurringProfiles/${id}`);
    const linesJson = (got.json.data.linesJson as Array<Record<string, unknown>>).map((l) => ({
      ...l,
      qty: 2,
    }));
    const updated = await t!.request("PUT", `/api/resources/recurringProfiles/${id}`, {
      linesJson,
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);
    expect(Number(updated.json.data.amount)).toBe(500);
  });

  it("refuses linesJson that isn't a list", async () => {
    const clientSourceId = await setup();
    const res = await t!.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId,
      linesJson: "not lines",
    });
    expect(res.status).toBe(400);
  });
});

describe("pausing a template with an AutoPay retry still to run (#842)", () => {
  it("lists how many of its invoices have one", async () => {
    const clientSourceId = await setup();
    const created = await t!.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId,
      lines: [{ name: "Retainer", qty: 1, unitCost: 250 }],
    });
    const id = String(created.json.data.sourceId);
    const now = new Date().toISOString();
    t!.db
      .insert(schema.recurringRuns)
      .values({
        profileSourceId: id,
        issueDate: "2026-11-01",
        invoiceSourceId: "inv-r1",
        createdAt: now,
      })
      .run();
    const retry = (status: string, attempt: number) =>
      t!.db
        .insert(schema.autobillRetries)
        .values({
          invoiceSourceId: "inv-r1",
          attempt,
          dueAt: now,
          status,
          trigger: "schedule",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    const pending = async () =>
      (
        (await t!.request("GET", "/api/resources/recurringProfiles")).json.data as Array<{
          sourceId: string;
          pendingAutoPayRetries: number;
        }>
      ).find((r) => r.sourceId === id)?.pendingAutoPayRetries;
    expect(await pending()).toBe(0);
    retry("done", 2);
    expect(await pending()).toBe(0);
    retry("scheduled", 3);
    expect(await pending()).toBe(1);
  });
});
