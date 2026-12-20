/**
 * The client details on invoices and estimates (src/server/repositories/document-client.ts): a sent
 * document keeps what it was issued with, a draft follows its client, and a document moved to
 * another client takes that client's details.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
});
afterEach(() => t.close());

const lines = [{ name: "Design", quantity: 1, unitCost: 100 }];
async function create(resource: string, body: Record<string, unknown>) {
  const res = await t.request("POST", `/api/resources/${resource}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId as string;
}
const get = async (resource: string, id: string) =>
  (await t.request("GET", `/api/resources/${resource}/${id}`)).json.data;
describe("client details on documents", () => {
  it("keeps a sent invoice's details when the client is renamed, and updates drafts", async () => {
    const client = await create("clients", { organization: "Acme Inc.", city: "Springfield" });
    const sent = await create("invoices", { clientSourceId: client, lines });
    expect(
      (await t.request("POST", `/api/resources/invoices/${sent}/actions/mark_sent`, {})).status,
    ).toBe(200);
    const draft = await create("invoices", { clientSourceId: client, lines });
    const draftEstimate = await create("estimates", { clientSourceId: client, lines });

    expect(
      (
        await t.request("PUT", `/api/resources/clients/${client}`, {
          organization: "Acme Holdings Inc.",
        })
      ).status,
    ).toBe(200);

    expect((await get("invoices", sent)).organization).toBe("Acme Inc.");
    expect((await get("invoices", draft)).organization).toBe("Acme Holdings Inc.");
    expect((await get("estimates", draftEstimate)).organization).toBe("Acme Holdings Inc.");
  });

  it("gives an invoice or estimate moved to another client that client's details", async () => {
    const first = await create("clients", { organization: "Acme Inc." });
    const second = await create("clients", { organization: "Globex Ltd.", firstName: "Jane" });
    const invoice = await create("invoices", { clientSourceId: first, lines });
    expect(
      (await t.request("POST", `/api/resources/invoices/${invoice}/actions/mark_sent`, {})).status,
    ).toBe(200);
    const estimate = await create("estimates", { clientSourceId: first, lines });

    await t.request("PUT", `/api/resources/invoices/${invoice}`, { clientSourceId: second });
    await t.request("PUT", `/api/resources/estimates/${estimate}`, { clientSourceId: second });

    const inv = await get("invoices", invoice);
    expect(inv).toMatchObject({ clientSourceId: second, organization: "Globex Ltd." });
    expect(inv.rawJson).toMatchObject({ organization: "Globex Ltd.", fname: "Jane" });
    expect((await get("estimates", estimate)).organization).toBe("Globex Ltd.");
  });
});
