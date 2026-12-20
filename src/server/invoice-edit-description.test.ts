/**
 * The invoice and estimate editors have no description field: saving an edit (say, a new rate)
 * keeps the description the document was saved with, rather than renaming it after its first line.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { mapRawLinesToPaperLines, paperDocToUpdateBody } from "../client/pages/forms";
import { computeDocumentTotals } from "../client/pages/documents/totals";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Rec = Record<string, any>;
type Doc = Parameters<typeof paperDocToUpdateBody>[0];

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  return { app: t, client };
}

/** What the editor saves after changing the first line's rate. */
function editedBody(saved: Rec, rate: number): Rec {
  const raw = (saved.rawJson ?? {}) as Rec;
  const lines = mapRawLinesToPaperLines(raw);
  const edited = lines.map((l, i) => (i === 0 ? { ...l, rate } : l));
  const totals = computeDocumentTotals(edited, {});
  const doc = {
    type: "invoice",
    documentNumber: saved.invoiceNumber,
    issueDate: saved.createDate,
    dueDate: saved.dueDate,
    currencyCode: saved.currencyCode,
    client: { id: saved.clientSourceId, organization: "Acme Inc." },
    lines: edited,
    subtotal: totals.subtotal,
    total: totals.total,
  } as unknown as Doc;
  return paperDocToUpdateBody(doc, { description: raw.description, lines });
}

describe("Editing an invoice keeps its description", () => {
  it("keeps a description of its own when only the rate changes", async () => {
    const { app, client } = await setup();
    const made = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        description: "Website redesign",
        lines: [{ name: "Design work", qty: 1, unitCost: 100 }],
      })
    ).json.data;
    const saved = (await app.request("GET", `/api/resources/invoices/${made.sourceId}`)).json.data;
    const body = editedBody(saved, 1234.56);
    expect(body).not.toHaveProperty("description");
    expect(
      (await app.request("PUT", `/api/resources/invoices/${made.sourceId}`, body)).status,
    ).toBe(200);
    const after = (await app.request("GET", `/api/resources/invoices/${made.sourceId}`)).json.data;
    expect(Number(after.amount)).toBe(1234.56);
    expect(after.rawJson.description).toBe("Website redesign");
    const listed = (await app.request("GET", "/api/invoices/list?all=1")).json.data.rows;
    expect(listed[0].description).toBe("Website redesign");
  });

  it("still follows the first line when the description was only ever that line's", async () => {
    const { app, client } = await setup();
    const made = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        lines: [{ name: "Design work", qty: 1, unitCost: 100 }],
      })
    ).json.data;
    const saved = (await app.request("GET", `/api/resources/invoices/${made.sourceId}`)).json.data;
    expect(saved.rawJson.description).toBe("Design work");
    const body = editedBody(saved, 200);
    expect(body.description).toBe("Design work");
  });
});
