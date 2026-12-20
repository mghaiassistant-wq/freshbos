/**
 * #689: History and Comments → Add Comment saves an internal note on an invoice or estimate.
 * Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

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
  const call = opCaller(t, {});
  const client = await call("POST", "/api/resources/clients", "resources.create", {
    resource: "clients",
    body: { organization: "Acme Inc.", email: "jane@example.com" },
  });
  const clientSourceId = client.json.data.sourceId as string;
  const inv = await call("POST", "/api/resources/invoices", "resources.create", {
    resource: "invoices",
    body: { clientSourceId, lines: [{ name: "Design", qty: 1, unitCost: 100 }] },
  });
  const est = await call("POST", "/api/resources/estimates", "resources.create", {
    resource: "estimates",
    body: { clientSourceId, lines: [{ name: "Design", qty: 1, unitCost: 100 }] },
  });
  return {
    call,
    invoiceId: inv.json.data.sourceId as string,
    estimateId: est.json.data.sourceId as string,
  };
}

const comment = (body: Record<string, unknown>) => ({ resource: "auditLogs", body });

describe("internal comments on invoice and estimate history (#689)", () => {
  it("saves a comment and lists it with the document's history", async () => {
    const { call, invoiceId, estimateId } = await setup();
    const res = await call(
      "POST",
      "/api/resources/auditLogs",
      "resources.create",
      comment({
        category: "comment",
        description: "  Called the client about the deposit  ",
        entityType: "invoice",
        entitySourceId: invoiceId,
        actorName: "Someone Else",
        createdAt: "2001-01-01T00:00:00Z",
      }),
    );
    expect(res.json.error).toBeUndefined();
    expect(res.status).toBe(201);
    const est = await call(
      "POST",
      "/api/resources/auditLogs",
      "resources.create",
      comment({
        description: "Waiting on sign-off",
        entityType: "estimate",
        entitySourceId: estimateId,
      }),
    );
    expect(est.status).toBe(201);

    const list = await call("GET", "/api/resources/auditLogs", "resources.list", {
      resource: "auditLogs",
      entitySourceId: invoiceId,
    });
    expect(list.status).toBe(200);
    const notes = (list.json.data as { rawJson: Record<string, unknown> }[])
      .map((r) => r.rawJson)
      .filter((r) => r.entitySourceId === invoiceId && r.entityType === "invoice");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.description).toBe("Called the client about the deposit");
    expect(notes[0]!.entityType).toBe("invoice");
    // The server's clock and the signed-in member, not what the request says.
    expect(notes[0]!.actorName).not.toBe("Someone Else");
    expect(String(notes[0]!.createdAt)).not.toContain("2001");
  });

  it("refuses an empty comment or a missing document", async () => {
    const { call, invoiceId } = await setup();
    const empty = await call(
      "POST",
      "/api/resources/auditLogs",
      "resources.create",
      comment({ description: "   ", entityType: "invoice", entitySourceId: invoiceId }),
    );
    expect(empty.status).toBe(400);
    const missing = await call(
      "POST",
      "/api/resources/auditLogs",
      "resources.create",
      comment({ description: "Hello", entityType: "invoice", entitySourceId: "999999" }),
    );
    expect(missing.status).toBe(404);
    const noKind = await call(
      "POST",
      "/api/resources/auditLogs",
      "resources.create",
      comment({ description: "Hello" }),
    );
    expect(noKind.status).toBe(400);
  });
});
