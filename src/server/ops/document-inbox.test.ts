import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createTeamMemberRecord } from "../services/auth-service";
import { configureAiBinding } from "../ai/decider";
import { writeSettingsSection } from "../settings-store";
import { ingestReceiptEmail } from "../receipts/inbox";
import { opCaller } from "./domain-test-helpers";

let app: ReturnType<typeof createTestApp>;
const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const bill = { amount: "40.00", issueDate: "2026-06-01", status: "unpaid", currencyCode: "CAD" };

beforeEach(async () => {
  app = createTestApp();
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
});
afterEach(() => {
  configureAiBinding(null);
  app.close();
});

async function upload() {
  const res = await opCaller(app)("POST", "/api/files/upload", "files.upload", {
    filename: "purchase.png",
    bytes,
    entityType: "expense",
    entitySourceId: null,
    relation: "receipt",
  });
  expect(res.status).toBe(201);
  return { fileSourceId: res.json.data.sourceId as string };
}

const list = async (name: string) => (await app.request("GET", "/api/resources/" + name)).json.data;
const files = async () => (await opCaller(app)("GET", "/api/files", "files.list")).json.data;

it("files the original on an unpaid bill, then applies a separate receipt without a second expense", async () => {
  const invoice = await upload();
  const receipt = await upload();
  expect(await files()).toHaveLength(2);
  expect(await list("bills")).toHaveLength(0);
  const created = await app.request("POST", "/api/resources/bills", {
    ...bill,
    inboxDocument: invoice,
  });
  expect(created.status).toBe(201);
  const billSourceId = created.json.data.sourceId;
  const payment = {
    billSourceId,
    amount: "40.00",
    date: "2026-06-04",
    currencyCode: "CAD",
    type: "Cash",
    inboxDocument: receipt,
  };
  const paid = await app.request("POST", "/api/resources/billPayments", payment);
  expect(paid.status).toBe(201);
  expect(await list("expenses")).toHaveLength(0);
  expect(await list("billPayments")).toHaveLength(1);
  expect((await list("bills"))[0].status).toBe("paid");
  for (const doc of [invoice, receipt]) {
    expect(await files()).toContainEqual(
      expect.objectContaining({
        source_id: doc.fileSourceId,
        entity_source_id: billSourceId,
        entity_type: "bill",
        relation: "attachment",
      }),
    );
  }
  expect(await files()).toHaveLength(2);
  // A stale tab must not turn the payment evidence into another purchase.
  const retry = await app.request("POST", "/api/resources/expenses", {
    vendor: "Acme",
    amount: "40",
    inboxDocument: receipt,
  });
  expect(retry.status).toBe(409);
  expect(await list("expenses")).toHaveLength(0);
});

it("leaves the upload available on a locked date and lets only one review use it", async () => {
  const inboxDocument = await upload();
  await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-06-01" });
  expect(
    (await app.request("POST", "/api/resources/bills", { ...bill, inboxDocument })).status,
  ).toBe(409);
  expect(await list("bills")).toHaveLength(0);
  expect((await files())[0].entity_source_id).toBeNull();
  const body = { vendor: "Acme", amount: "40.00", date: "2026-06-02", inboxDocument };
  const results = await Promise.all(
    [1, 2].map(() => app.request("POST", "/api/resources/expenses", body)),
  );
  expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
  expect(await list("expenses")).toHaveLength(1);
  expect((await files())[0].entity_type).toBe("expense");
});

it("rejects missing files and rolls a payment back if its attachment fails", async () => {
  const create = (id: string) =>
    app.request("POST", "/api/resources/bills", { ...bill, inboxDocument: { fileSourceId: id } });
  expect((await create("gone")).status).toBe(404);
  expect(await list("bills")).toHaveLength(0);
  const created = await app.request("POST", "/api/resources/bills", bill);
  const inboxDocument = await upload();
  app.sqlite
    .prepare(
      "CREATE TRIGGER fail_link BEFORE INSERT ON file_links BEGIN SELECT RAISE(ABORT,'attachment failed'); END;",
    )
    .run();
  const failed = await app.request("POST", "/api/resources/billPayments", {
    billSourceId: created.json.data.sourceId,
    amount: "20",
    currencyCode: "CAD",
    date: "2026-06-02",
    type: "Cash",
    inboxDocument,
  });
  expect(failed.status).toBeGreaterThanOrEqual(400);
  expect(await list("billPayments")).toHaveLength(0);
  expect((await list("bills"))[0].status).toBe("unpaid");
  expect((await files())[0].entity_source_id).toBeNull();
});

it("requires both permissions to scan or post an inbox upload as a bill", async () => {
  const inboxDocument = await upload();
  const scan = () => opCaller(app)("POST", "/api/bills/scan", "bills.scan", inboxDocument);
  expect((await scan()).status).toBe(200);
  const member = createTeamMemberRecord(
    app.db,
    {
      email: "bills@example.com",
      firstName: "Sam",
      role: "manager",
      customPermissions: { modules: { bills: true, expenses: false, invoices: false } },
    },
    { status: "Active" },
  );
  app.setCookie(app.sessionCookie(member.userSourceId));
  expect((await scan()).status).toBe(404);
  expect(
    (await app.request("POST", "/api/resources/bills", { ...bill, inboxDocument })).status,
  ).toBe(404);
  expect(await list("bills")).toHaveLength(0);
});

it("routes an emailed draft once, protects the sender and keeps it pending until the bill saves", async () => {
  const owner = app.getCookie();
  for (const email of ["sender@example.com", "other@example.com"]) {
    const member = createTeamMemberRecord(
      app.db,
      { email, firstName: "Test", role: "employee" },
      { status: "Active" },
    );
    app.setCookie(app.sessionCookie(member.userSourceId));
  }
  configureAiBinding({
    async run(_model, inputs) {
      if (inputs.questions)
        return {
          answers: { category: { choice: "none", probabilities: { none: 1 }, confidence: 1 } },
        };
      return { response: { vendor: "Acme", total: 40, currency: "CAD", date: bill.issueDate } };
    },
  });
  writeSettingsSection(app.db, "ai", { provider: "cloudflare", receiptScanning: true });
  const result = await ingestReceiptEmail(app.services, {
    from: "sender@example.com",
    messageId: "invoice@example.com",
    subject: "Invoice",
    attachments: [{ filename: "invoice.png", bytes }],
  });
  expect(result.ok).toBe(true);
  const drafts = async () => (await app.request("GET", "/api/expenses/drafts")).json.data;
  expect(await drafts()).toHaveLength(0);
  expect(await files()).toHaveLength(0);
  app.setCookie(owner);
  const [draft] = await drafts();
  const inboxDocument = { fileSourceId: draft.fileSourceId, draftSourceId: draft.sourceId };
  const save = () => app.request("POST", "/api/resources/bills", { ...bill, inboxDocument });
  expect(
    (
      await app.request("POST", "/api/resources/bills", {
        ...bill,
        inboxDocument: { ...inboxDocument, draftSourceId: "stale" },
      })
    ).status,
  ).toBe(409);
  expect(await drafts()).toHaveLength(1);
  expect((await save()).status).toBe(201);
  expect(await drafts()).toHaveLength(0);
  expect((await app.request("POST", "/api/expenses/drafts/" + draft.sourceId, {})).status).toBe(
    404,
  );
  expect(await list("expenses")).toHaveLength(0);
  expect(await list("bills")).toHaveLength(1);
});

it("keeps a receipt for retry after an overpayment or wrong currency and supports partial payment", async () => {
  const created = await app.request("POST", "/api/resources/bills", bill);
  const inboxDocument = await upload();
  const pay = (amount: string, currencyCode: string) =>
    app.request("POST", "/api/resources/billPayments", {
      billSourceId: created.json.data.sourceId,
      amount,
      currencyCode,
      date: "2026-06-02",
      type: "Cash",
      inboxDocument,
    });
  expect((await pay("40.01", "CAD")).status).toBe(409);
  expect((await pay("20", "USD")).status).toBe(400);
  expect(await list("billPayments")).toHaveLength(0);
  expect((await files())[0].inbox_origin).toBe("upload");
  expect((await pay("20", "CAD")).status).toBe(201);
  expect((await files())[0].inbox_origin).toBeNull();
  expect(await list("billPayments")).toHaveLength(1);
  expect(Number((await list("bills"))[0].outstandingAmount)).toBe(20);
});

it("keeps unfiled receipts private between employees, including when a file ID is known", async () => {
  const { fileSourceId } = await upload();
  const user = createTeamMemberRecord(
    app.db,
    { email: "clerk@example.com", firstName: "Clerk", role: "employee" },
    { status: "Active" },
  );
  app.setCookie(app.sessionCookie(user.userSourceId));
  const own = await upload();
  expect((await files()).map((f: { source_id: string }) => f.source_id)).toEqual([
    own.fileSourceId,
  ]);
  expect(
    (
      await opCaller(app)("GET", "/api/files/" + fileSourceId + "/content", "files.content", {
        sourceId: fileSourceId,
      })
    ).status,
  ).toBe(404);
  const create = (id: string) =>
    app.request("POST", "/api/resources/expenses", {
      vendor: "Paper Co",
      amount: "20",
      date: "2026-06-02",
      inboxDocument: { fileSourceId: id },
    });
  expect((await create(fileSourceId)).status).toBe(404);
  expect((await create(own.fileSourceId)).status).toBe(201);
});
