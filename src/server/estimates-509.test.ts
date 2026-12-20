// Estimate status and numbering rules from #509, matched to FreshBooks ("How do I create an
// estimate?" and its FAQ), through the real API routes. Fictional data only.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { incrementDocumentNumber } from "./repositories/document-numbers";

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
  expect(client.status).toBe(201);
  return { t, clientSourceId: String(client.json.data.sourceId) };
}

const LINES = [{ name: "Design", qty: 10, unitCost: 100 }];

async function newEstimate(body: Record<string, unknown> = {}) {
  const res = await t!.request("POST", "/api/resources/estimates", {
    lines: LINES,
    status: "sent",
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as Record<string, any>;
}
const getEstimate = async (id: string) =>
  (await t!.request("GET", `/api/resources/estimates/${id}`)).json.data as Record<string, any>;
const action = (id: string, name: string, body: unknown = {}) =>
  t!.request("POST", `/api/resources/estimates/${id}/actions/${name}`, body);
async function shareToken(id: string) {
  const share = await t!.request("GET", `/api/estimates/${id}/share-link`);
  expect(share.status).toBe(200);
  return String(share.json.token);
}

describe("estimate numbers (#509)", () => {
  it("increments the trailing digits of the last number, keeping prefix and padding", () => {
    expect(incrementDocumentNumber("EST-100")).toBe("EST-101");
    expect(incrementDocumentNumber("2026-001")).toBe("2026-002");
    expect(incrementDocumentNumber("0000009")).toBe("0000010");
    expect(incrementDocumentNumber("Q-099a")).toBe("Q-100a");
    expect(incrementDocumentNumber("999")).toBe("1000");
  });

  it("numbers the next estimate and invoice after the last one set", async () => {
    const { clientSourceId } = await setup();
    await newEstimate({ clientSourceId, estimateNumber: "EST-100" });
    expect((await newEstimate({ clientSourceId })).estimateNumber).toBe("EST-101");
    await newEstimate({ clientSourceId, estimateNumber: "2026-001" });
    expect((await newEstimate({ clientSourceId })).estimateNumber).toBe("2026-002");

    const inv = (body: Record<string, unknown>) =>
      t!.request("POST", "/api/resources/invoices", { clientSourceId, lines: LINES, ...body });
    expect((await inv({ invoiceNumber: "INV-0099" })).status).toBe(201);
    expect((await inv({})).json.data.invoiceNumber).toBe("INV-0100");
  });

  it("refuses a number already used, including deleted estimates, on create and edit", async () => {
    const { clientSourceId } = await setup();
    const a = await newEstimate({ clientSourceId, estimateNumber: "EST-100" });
    const again = await t!.request("POST", "/api/resources/estimates", {
      clientSourceId,
      estimateNumber: "EST-100",
      lines: LINES,
    });
    expect(again.status).toBe(409);

    const b = await newEstimate({ clientSourceId, estimateNumber: "EST-200" });
    expect((await t!.request("DELETE", `/api/resources/estimates/${b.sourceId}`)).status).toBe(200);
    const reused = await t!.request("POST", "/api/resources/estimates", {
      clientSourceId,
      estimateNumber: "EST-200",
      lines: LINES,
    });
    expect(reused.status).toBe(409);

    const c = await newEstimate({ clientSourceId, estimateNumber: "EST-300" });
    const renumber = await t!.request("PUT", `/api/resources/estimates/${c.sourceId}`, {
      estimateNumber: "EST-100",
    });
    expect(renumber.status).toBe(409);
    // Saving with its own number is fine.
    const same = await t!.request("PUT", `/api/resources/estimates/${a.sourceId}`, {
      estimateNumber: "EST-100",
      notes: "Thanks",
    });
    expect(same.status).toBe(200);
  });

  it("refuses an invoice number already used", async () => {
    const { clientSourceId } = await setup();
    const inv = (body: Record<string, unknown>) =>
      t!.request("POST", "/api/resources/invoices", { clientSourceId, lines: LINES, ...body });
    const first = await inv({ invoiceNumber: "INV-100" });
    expect(first.status).toBe(201);
    expect((await inv({ invoiceNumber: "INV-100" })).status).toBe(409);
    const second = await inv({ invoiceNumber: "INV-200" });
    const renumber = await t!.request(
      "PUT",
      `/api/resources/invoices/${second.json.data.sourceId}`,
      { invoiceNumber: "INV-100" },
    );
    expect(renumber.status).toBe(409);
  });
});

describe("estimate Valid Until (#509)", () => {
  it("saves the date on create and edit, and clears it", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId, dueDate: "2027-01-31" });
    expect((await getEstimate(est.sourceId)).rawJson.dueDate).toBe("2027-01-31");
    await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, { dueDate: "2027-02-28" });
    expect((await getEstimate(est.sourceId)).rawJson.dueDate).toBe("2027-02-28");
    // An edit that doesn't send it keeps it.
    await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, { notes: "Thanks" });
    expect((await getEstimate(est.sourceId)).rawJson.dueDate).toBe("2027-02-28");
    await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, { dueDate: "" });
    expect((await getEstimate(est.sourceId)).rawJson.dueDate).toBeUndefined();
    const bad = await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, {
      dueDate: "2027-02-31",
    });
    expect(bad.status).toBe(400);
  });
});

describe("accepted and converted estimates keep their status (#509)", () => {
  it("refuses Mark as Sent and Declined once accepted, on the action and the update", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId });
    expect((await action(est.sourceId, "accept", { onBehalfOfClient: true })).status).toBe(200);

    expect((await action(est.sourceId, "mark_sent")).status).toBe(409);
    expect((await action(est.sourceId, "decline")).status).toBe(409);
    const put = await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, {
      status: "sent",
      uiStatus: "sent",
    });
    expect(put.status).toBe(409);
    const after = await getEstimate(est.sourceId);
    expect([after.accepted, after.uiStatus]).toEqual([true, "accepted"]);
  });

  it("refuses them on a converted estimate, and a client opening it doesn't make it Viewed", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId });
    const token = await shareToken(est.sourceId);
    expect((await action(est.sourceId, "convert_to_invoice")).status).toBe(200);

    expect((await action(est.sourceId, "mark_sent")).status).toBe(409);
    expect((await action(est.sourceId, "decline")).status).toBe(409);
    expect(
      (
        await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, {
          uiStatus: "declined",
        })
      ).status,
    ).toBe(409);

    const owner = t!.getCookie();
    t!.setCookie("");
    expect((await t!.request("POST", `/api/public/estimates/${token}/viewed`)).status).toBe(200);
    t!.setCookie(owner);
    const after = await getEstimate(est.sourceId);
    expect([after.invoiced, after.uiStatus, after.displayStatus]).toEqual([
      true,
      "invoiced",
      "invoiced",
    ]);
  });

  it("still marks a sent estimate as sent or declined", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId, status: "draft" });
    expect((await action(est.sourceId, "mark_sent")).status).toBe(200);
    expect((await action(est.sourceId, "decline")).status).toBe(200);
  });
});

describe("deleting the converted invoice (#509)", () => {
  it("returns the estimate to its status so it can be converted again; restoring relinks it", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId });
    await action(est.sourceId, "accept", { onBehalfOfClient: true });
    const conv = await action(est.sourceId, "convert_to_invoice");
    const invoiceId = String(conv.json.invoiceSourceId);
    expect((await getEstimate(est.sourceId)).invoiced).toBe(true);

    expect((await t!.request("DELETE", `/api/resources/invoices/${invoiceId}`)).status).toBe(200);
    const reset = await getEstimate(est.sourceId);
    expect([reset.invoiced, reset.accepted, reset.uiStatus]).toEqual([false, true, "accepted"]);
    expect(reset.rawJson.invoices).toEqual([]);

    // Restoring the deleted invoice converts the estimate again.
    expect(
      (await t!.request("POST", `/api/resources/invoices/${invoiceId}/actions/undelete`)).status,
    ).toBe(200);
    expect((await getEstimate(est.sourceId)).uiStatus).toBe("invoiced");

    // Delete it again and re-convert: the old invoice can't be restored next to the new one.
    await t!.request("DELETE", `/api/resources/invoices/${invoiceId}`);
    const again = await action(est.sourceId, "convert_to_invoice");
    expect(again.status).toBe(200);
    expect(again.json.invoiceSourceId).not.toBe(invoiceId);
    expect(
      (await t!.request("POST", `/api/resources/invoices/${invoiceId}/actions/undelete`)).status,
    ).toBe(409);
  });

  it("puts a sent estimate back to Sent", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId });
    const conv = await action(est.sourceId, "convert_to_invoice");
    await t!.request("DELETE", `/api/resources/invoices/${conv.json.invoiceSourceId}`);
    const reset = await getEstimate(est.sourceId);
    expect([reset.invoiced, reset.accepted, reset.uiStatus]).toEqual([false, false, "sent"]);
  });
});

describe("editing an accepted estimate (#509)", () => {
  it("returns it to Sent when its lines or total change, and keeps it accepted otherwise", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId, depositPercent: 50 });
    const token = await shareToken(est.sourceId);
    const owner = t!.getCookie();
    t!.setCookie("");
    const accepted = await t!.request("POST", `/api/public/estimates/${token}/accept`, {
      signerName: "Jane Doe",
    });
    expect(accepted.status).toBe(200);
    t!.setCookie(owner);

    // Notes only: still accepted.
    await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, { notes: "Thanks" });
    expect((await getEstimate(est.sourceId)).accepted).toBe(true);
    // The same lines sent back by the editor: still accepted.
    await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, { lines: LINES });
    expect((await getEstimate(est.sourceId)).accepted).toBe(true);

    const edited = await t!.request("PUT", `/api/resources/estimates/${est.sourceId}`, {
      lines: [{ name: "Design", qty: 30, unitCost: 100 }],
    });
    expect(edited.status).toBe(200);
    const after = await getEstimate(est.sourceId);
    expect([after.accepted, after.uiStatus, after.amount]).toEqual([false, "sent", "3000.00"]);
    expect(after.rawJson.signature).toBeUndefined();
    expect(after.rawJson.previousAcceptance.signature.name).toBe("Jane Doe");

    // The client accepts the new total afresh.
    t!.setCookie("");
    const page = await t!.request("GET", `/api/public/estimates/${token}`);
    expect(page.json.data.estimate.accepted).toBe(false);
    expect(
      (
        await t!.request("POST", `/api/public/estimates/${token}/accept`, {
          signerName: "Jane Doe",
        })
      ).status,
    ).toBe(200);
  });
});

describe("converted estimates (#690)", () => {
  it("makes a net-30 invoice, stores one Invoiced status, and refuses Accept", async () => {
    const { clientSourceId } = await setup();
    const est = await newEstimate({ clientSourceId });
    const res = await action(est.sourceId, "convert_to_invoice");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const invoiceId = String(res.json.invoiceSourceId);
    const inv = (await t!.request("GET", `/api/resources/invoices/${invoiceId}`)).json.data;
    const issued = String(inv.createDate).slice(0, 10);
    const due = String(inv.dueDate).slice(0, 10);
    const days = (Date.parse(due) - Date.parse(issued)) / 86_400_000;
    expect(days).toBe(30);

    const after = await getEstimate(est.sourceId);
    expect(after.status).toBe("invoiced");
    expect(after.uiStatus).toBe("invoiced");
    expect(after.displayStatus).toBe("invoiced");
    const drafts = await t!.request("GET", "/api/resources/estimates?status=draft");
    expect(drafts.json.data.map((e: { sourceId: string }) => e.sourceId)).not.toContain(
      est.sourceId,
    );
    const invoiced = await t!.request("GET", "/api/resources/estimates?status=invoiced");
    expect(invoiced.json.data.map((e: { sourceId: string }) => e.sourceId)).toContain(est.sourceId);

    const accept = await action(est.sourceId, "accept", { onBehalfOfClient: true });
    expect(accept.status).toBe(409);
    expect((await getEstimate(est.sourceId)).uiStatus).toBe("invoiced");
  });
});
