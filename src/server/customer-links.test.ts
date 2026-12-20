// Regression tests for #231. The first seven are the issue's reproduction, contributed by the issue
// reporter (GitHub: ApicVir): a payment could settle another client's invoice with that client's
// credit or with no credit at all, a receipt could land on a deleted invoice, and moving a receipt
// to another client's invoice kept the old client. The rest cover the same checks on edit and
// through the MCP tool, and the controls that must keep working (overpayments, on-account).
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
const day = "2026-11-20",
  end = "2026-11-30";
beforeEach(async () => {
  app = createTestApp(
    {},
    {
      fetch: async () => {
        throw Error("Offline");
      },
    },
  );
  await api("POST", "setup", {
    business: {
      name: "Example Trading",
      country: "CA",
      currency: "CAD",
      province: "British Columbia",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());
async function api(method: string, path: string, body?: unknown) {
  const res = await app.request(method, "/api/" + path, body);
  if (res.status < 200 || res.status >= 300)
    throw Error(path + " " + res.status + " " + res.json.error);
  return res.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const report = (id: string, method = "accrual") =>
  runReport(app.db, id, { currency: "CAD", start: "2026-11-01", end, asOf: end, method });
function cents(n: unknown) {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing report value");
  return Math.round(100 * Number(n)) || 0;
}
const card = (r: ReturnType<typeof report>, label: string) =>
  cents(r.summaryCards?.find((c) => c.label === label)?.value);
function balance(label: string) {
  return report("trial-balance")
    .rows.filter((r) => r.label.startsWith(label + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}
function check(actual: unknown, expected: unknown) {
  expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
}
const client = async (organization: string) =>
  (await add("clients", { organization, currencyCode: "CAD" })).sourceId;
const sale = (clientSourceId: string) =>
  add("invoices", {
    clientSourceId,
    currencyCode: "CAD",
    createDate: day,
    dueDate: end,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: 100 }],
  });
const credit = (clientSourceId: string) =>
  add("creditNotes", {
    clientSourceId,
    currencyCode: "CAD",
    date: day,
    description: "Adjustment",
    lines: [{ name: "Work", qty: 1, unitCost: 100 }],
  });
const paymentRow = (id: string) =>
  app.sqlite
    .prepare("select client_source_id c, invoice_source_id i from payments where source_id=?")
    .get(id) as { c: string; i: string };
const paymentCount = () =>
  (app.sqlite.prepare("select count(*) n from payments").get() as { n: number }).n;

for (const kind of ["own", "other-action", "other-payment", "missing"]) {
  it("credit settlement " + kind + " (#231, ApicVir)", async () => {
    const buyer = await client("Buyer");
    const inv = await sale(buyer);
    const cn =
      kind === "missing" ? null : await credit(kind === "own" ? buyer : await client("Other"));
    const path =
      kind === "other-action" ? "invoices/" + inv.sourceId + "/actions/apply_credit" : "payments";
    const res = await app.request("POST", "/api/resources/" + path, {
      invoiceSourceId: inv.sourceId,
      clientSourceId: buyer,
      creditNoteSourceId: cn?.sourceId,
      date: day,
      fromCredit: true,
      type: "Credit",
      amount: 100,
    });
    const tb = report("trial-balance");
    const actual = {
      accepted: res.status >= 200 && res.status < 300,
      ar: balance("Accounts Receivable"),
      credits: -balance("Client Credits") || 0,
      cash: balance("Cash"),
      aged: card(report("accounts-aging"), "Total Outstanding"),
      difference: card(tb, "Total Debits") - card(tb, "Total Credits"),
    };
    const due = kind === "own" ? 0 : 10000;
    check(actual, {
      accepted: kind === "own",
      ar: due,
      credits: cn ? due : 0,
      cash: 0,
      aged: due,
      difference: 0,
    });
    if (kind !== "own") expect(paymentCount()).toBe(0);
  });
}

for (const explicit of [false, true]) {
  it("reassign ordinary receipt, explicit client " + explicit + " (#231, ApicVir)", async () => {
    const a = await client("A"),
      b = await client("B");
    const i = await sale(a),
      j = await sale(b);
    const p = await add("payments", {
      invoiceSourceId: i.sourceId,
      date: day,
      type: "Check",
      amount: 100,
    });
    const res = await app.request("PUT", "/api/resources/payments/" + p.sourceId, {
      invoiceSourceId: j.sourceId,
      ...(explicit ? { clientSourceId: b } : {}),
    });
    expect(res.status).toBe(200);
    check(
      {
        ...paymentRow(p.sourceId),
        cash: balance("Cash"),
        ar: balance("Accounts Receivable"),
      },
      { c: b, i: j.sourceId, cash: 10000, ar: 10000 },
    );
    // The statement-facing balances follow: A owes its invoice again, B's is paid.
    const outstanding = (id: string) =>
      (
        app.sqlite.prepare("select outstanding o from invoices where source_id=?").get(id) as {
          o: string;
        }
      ).o;
    check([outstanding(i.sourceId), outstanding(j.sourceId)].map(cents), [10000, 0]);
  });
}

it("a deleted invoice cannot absorb a receipt (#231, ApicVir)", async () => {
  const inv = await sale(await client("Buyer"));
  await api("DELETE", "resources/invoices/" + inv.sourceId);
  const r = await app.request("POST", "/api/resources/payments", {
    invoiceSourceId: inv.sourceId,
    date: day,
    type: "Check",
    amount: 100,
  });
  check(
    {
      rejected: [400, 404, 409, 422].includes(r.status),
      ar: balance("Accounts Receivable"),
      cash: balance("Cash"),
    },
    { rejected: true, ar: 0, cash: 0 },
  );
});

it("an ordinary receipt naming another client than the invoice's is refused", async () => {
  const a = await client("A"),
    b = await client("B");
  const inv = await sale(a);
  const r = await app.request("POST", "/api/resources/payments", {
    invoiceSourceId: inv.sourceId,
    clientSourceId: b,
    date: day,
    type: "Check",
    amount: 100,
  });
  expect(r.status).toBe(409);
  expect(r.json.error).toMatch(/belongs to another client/);
  expect(paymentCount()).toBe(0);
});

it("moving a receipt to a mismatched client or a deleted invoice leaves it unchanged", async () => {
  const a = await client("A"),
    b = await client("B");
  const i = await sale(a),
    j = await sale(b),
    gone = await sale(b);
  await api("DELETE", "resources/invoices/" + gone.sourceId);
  const p = await add("payments", {
    invoiceSourceId: i.sourceId,
    date: day,
    type: "Check",
    amount: 100,
  });
  const put = (body: unknown) => app.request("PUT", "/api/resources/payments/" + p.sourceId, body);
  // B's invoice with A named as the client.
  expect((await put({ invoiceSourceId: j.sourceId, clientSourceId: a })).status).toBe(409);
  // Only the client changes, to one that doesn't own the invoice.
  expect((await put({ clientSourceId: b })).status).toBe(409);
  // A deleted invoice.
  expect((await put({ invoiceSourceId: gone.sourceId })).status).toBe(404);
  check(paymentRow(p.sourceId), { c: a, i: i.sourceId });
  check([balance("Accounts Receivable"), balance("Cash")], [10000, 10000]);
  // Other edits of the same payment still work.
  expect((await put({ note: "Cheque 123" })).status).toBe(200);
});

it("a credit payment can't be pointed at another client", async () => {
  const a = await client("A"),
    b = await client("B");
  const cn = await credit(a);
  const inv = await sale(a);
  const p = await add("payments", {
    invoiceSourceId: inv.sourceId,
    creditNoteSourceId: cn.sourceId,
    fromCredit: true,
    date: day,
    type: "Credit",
    amount: 40,
  });
  expect(paymentRow(p.sourceId).c).toBe(a);
  const r = await app.request("PUT", "/api/resources/payments/" + p.sourceId, {
    clientSourceId: b,
  });
  expect(r.status).toBe(409);
  check(paymentRow(p.sourceId), { c: a, i: inv.sourceId });
});

it("overpayments, on-account receipts and same-client credit still work", async () => {
  const a = await client("A");
  const inv = await sale(a);
  // Overpayment: the extra becomes A's credit, which A can then apply to their next invoice.
  await add("payments", { invoiceSourceId: inv.sourceId, date: day, type: "Check", amount: 130 });
  check([balance("Accounts Receivable"), -balance("Client Credits")], [0, 3000]);
  const next = await sale(a);
  const applied = await app.request(
    "POST",
    "/api/resources/invoices/" + next.sourceId + "/actions/apply_credit",
    {},
  );
  expect(applied.status).toBe(200);
  // The action dates the application today (after the report period): check the invoice instead.
  expect(cents(applied.json.data.outstanding)).toBe(7000);
  // Money received on account (no invoice) for an existing client.
  const onAccount = await app.request("POST", "/api/resources/payments", {
    clientSourceId: a,
    date: day,
    type: "Check",
    amount: 10,
  });
  expect(onAccount.status).toBe(201);
  // An unknown client is refused.
  const unknown = await app.request("POST", "/api/resources/payments", {
    clientSourceId: "999999",
    date: day,
    type: "Check",
    amount: 10,
  });
  expect(unknown.status).toBe(404);
});

it("the MCP create_payment tool goes through the same checks", async () => {
  const buyer = await client("Buyer");
  const inv = await sale(buyer);
  const cn = await credit(await client("Other"));
  const res = await app.request(
    "POST",
    "/api/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_payment",
        arguments: {
          data: {
            invoiceSourceId: inv.sourceId,
            creditNoteSourceId: cn.sourceId,
            fromCredit: true,
            date: day,
            type: "Credit",
            amount: 100,
          },
        },
      },
    },
    { Accept: "application/json, text/event-stream" },
  );
  const result = res.json.result as { isError?: boolean; content: Array<{ text: string }> };
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/another client/);
  expect(paymentCount()).toBe(0);
});
