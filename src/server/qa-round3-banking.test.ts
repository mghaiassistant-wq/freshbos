/**
 * Banking fixes from the third accounting QA round (v0.5.2): Reconcile can match a refund paid to
 * a client from their credit; bill payments and payments are named (vendor and bill, client and
 * invoice) in Reconcile, the Bank Reconciliation Summary and the General Ledger; and the bills API
 * takes line taxes in the same camelCase shape as invoices.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { loadLedgerLines } from "./repositories/ledger";
import { runReport } from "./repositories/reports";
import { createTypedResource, executeResourceAction } from "./repositories/resources";
import {
  creditRefundMatchId,
  findMatchCandidates,
  matchBankTransaction,
  transactionMatch,
} from "./services/reconciliation-service";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
/** The ledger lines of everything but invoices and their payments (not needed here). */
const ledger = () =>
  loadLedgerLines(app.db, { baseCurrency: "USD", invoices: [], invoiceLines: [], payments: [] });
const anyRec = (v: unknown) => v as Record<string, any>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "USD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5", recoverable: true });
  app.db
    .insert(schema.bankConnections)
    .values({
      sourceId: "bank-1",
      institutionName: "Example Bank",
      accountName: "Operating",
      currencyCode: "USD",
      status: "manual",
      rawJson: {},
    })
    .run();
});
afterEach(() => app.close());

/** Money out is positive, money in negative, as bank feeds send them. */
function bankLine(sourceId: string, date: string, amount: string, merchant = "Bank line") {
  app.db
    .insert(schema.bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId: "bank-1",
      date,
      merchant,
      amount,
      currencyCode: "USD",
      status: "unmatched",
      rawJson: {},
    })
    .run();
}

function summaryStatus(merchant: string) {
  const r = runReport(app.db, "bank-reconciliation-summary", {
    currency: "USD",
    start: "2022-06-01",
    end: "2022-06-30",
  });
  return r.rows.find((x) => x.cells[0] === merchant)?.cells[1];
}

describe("Reconcile matches a client credit refund (bug 2)", () => {
  async function refundScenario() {
    const client = anyRec(
      createTypedResource(app.db, "clients", { organization: "Delta Co.", currencyCode: "USD" }),
    );
    const cn = anyRec(
      createTypedResource(app.db, "creditNotes", {
        clientSourceId: client.sourceId,
        date: "2022-06-10",
        currencyCode: "USD",
        lines: [{ name: "Credit", qty: 1, unitCost: 100, taxName1: "GST", taxPercent1: 5 }],
      }),
    );
    const res = anyRec(
      await executeResourceAction(app.db, "creditNotes", cn.sourceId, "refund_credit", {
        amount: "50.00",
        date: "2022-06-20",
      }),
    );
    return { client, cn, refundId: String(res.refund.id) };
  }

  it("offers the refund for money out of the same amount, names the client, and posts nothing more", async () => {
    const { cn, refundId } = await refundScenario();
    bankLine("tx-refund", "2022-06-20", "50.00", "CHEQUE 0042");
    const id = creditRefundMatchId(cn.sourceId, refundId);
    const { candidates } = findMatchCandidates(app.db, "tx-refund");
    expect(candidates).toEqual([
      expect.objectContaining({ type: "credit_refund", sourceId: id, amount: "50.00" }),
    ]);
    expect(candidates[0].label).toContain("Delta Co.");

    const ledgerBefore = ledger().length;
    matchBankTransaction(app.db, "tx-refund", { type: "credit_refund", sourceId: id });
    expect(ledger().length).toBe(ledgerBefore);
    expect(summaryStatus("CHEQUE 0042")).toMatch(/^Matched \(credit refund: Delta Co\., Credit #/);

    // It stands for one bank line only.
    bankLine("tx-refund-2", "2022-06-21", "50.00");
    expect(findMatchCandidates(app.db, "tx-refund-2").candidates).toEqual([]);
  });

  it("unmatches the bank line when the refund is deleted", async () => {
    const { cn, refundId } = await refundScenario();
    bankLine("tx-refund", "2022-06-20", "50.00");
    matchBankTransaction(app.db, "tx-refund", {
      type: "credit_refund",
      sourceId: creditRefundMatchId(cn.sourceId, refundId),
    });
    await executeResourceAction(app.db, "creditNotes", cn.sourceId, "delete_refund", {
      refundId,
    });
    const tx = app.db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.sourceId, "tx-refund"))
      .get()!;
    expect(tx.status).toBe("unmatched");
    expect(transactionMatch(app.db, tx)).toBeNull();
  });
});

describe("bill payments and payments are named (bug 11)", () => {
  it("shows the vendor and bill in Reconcile, the summary and the General Ledger", async () => {
    const v = anyRec(
      await api("POST", "resources/billVendors", { name: "Example Landlord", currencyCode: "USD" }),
    );
    const bill = anyRec(
      await api("POST", "resources/bills", {
        vendorSourceId: v.sourceId,
        bill_number: "RENT-Q2",
        issue_date: "2022-06-01",
        due_date: "2022-06-30",
        currencyCode: "USD",
        lines: [{ category: "Rent", amount: "1000.00" }],
      }),
    );
    const bp = anyRec(
      await api("POST", "resources/billPayments", {
        billSourceId: bill.sourceId,
        vendorSourceId: v.sourceId,
        date: "2022-06-05",
        amount: "400.00",
        currencyCode: "USD",
        type: "Bank Transfer",
      }),
    );
    bankLine("tx-rent", "2022-06-05", "400.00", "ONLINE PAYMENT");
    const [c] = findMatchCandidates(app.db, "tx-rent").candidates;
    expect(c.label).toBe("Bill payment — Example Landlord, Bill #RENT-Q2");
    matchBankTransaction(app.db, "tx-rent", { type: "bill_payment", sourceId: bp.sourceId });
    expect(summaryStatus("ONLINE PAYMENT")).toBe(
      "Matched (bill payment: Example Landlord, Bill #RENT-Q2)",
    );
    const gl = ledger().filter((l) => l.entryId === `billpay-${bp.sourceId}`);
    expect(gl.length).toBeGreaterThan(0);
    for (const l of gl)
      expect(l.description).toBe("Bill payment — Example Landlord, Bill #RENT-Q2");
  });

  it("shows the client of a payment in the summary", async () => {
    const client = anyRec(
      createTypedResource(app.db, "clients", { organization: "Echo Co.", currencyCode: "USD" }),
    );
    const inv = anyRec(
      createTypedResource(app.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2022-06-01",
        dueDate: "2022-06-01",
        currencyCode: "USD",
        lines: [{ name: "Work", qty: 1, unitCost: 300 }],
      }),
    );
    const pay = anyRec(
      createTypedResource(app.db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: 300,
        date: "2022-06-03",
        type: "Check",
      }),
    );
    bankLine("tx-dep", "2022-06-03", "-300.00", "DEPOSIT");
    matchBankTransaction(app.db, "tx-dep", { type: "payment", sourceId: pay.sourceId });
    expect(summaryStatus("DEPOSIT")).toBe(
      `Matched (payment: Echo Co., Invoice #${inv.invoiceNumber})`,
    );
  });
});

describe("bills API line taxes (bug 10)", () => {
  async function vendorId() {
    return anyRec(
      await api("POST", "resources/billVendors", { name: "Example Media", currencyCode: "USD" }),
    ).sourceId as string;
  }

  it("takes taxName1 / taxPercent1 as invoices do", async () => {
    const bill = anyRec(
      await api("POST", "resources/bills", {
        vendorSourceId: await vendorId(),
        bill_number: "ADS-1",
        issue_date: "2022-06-01",
        due_date: "2022-06-30",
        currencyCode: "USD",
        lines: [{ category: "Advertising", amount: "300.00", taxName1: "GST", taxPercent1: 5 }],
      }),
    );
    expect(Number(bill.amount?.amount ?? bill.amount)).toBe(315);
  });

  it("keeps a second tax on a line instead of dropping it (#310)", async () => {
    const { status, json } = await app.request("POST", "/api/resources/bills", {
      vendorSourceId: await vendorId(),
      bill_number: "ADS-2",
      issue_date: "2022-06-01",
      due_date: "2022-06-30",
      currencyCode: "USD",
      lines: [
        {
          category: "Advertising",
          amount: "300.00",
          taxName1: "GST",
          taxPercent1: 5,
          taxName2: "PST",
          taxPercent2: 7,
        },
      ],
    });
    expect(status).toBe(201);
    // $300 + GST 5% ($15) + PST 7% ($21).
    expect(Number(json.data.amount?.amount ?? json.data.amount)).toBe(336);
  });
});
