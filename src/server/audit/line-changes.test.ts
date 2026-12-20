/**
 * The audit trail sees a change on any line of a record (#278): a bill line's category, a line's
 * amount, tax or description, wherever the line is, with its before and after. A save that changes
 * nothing still has no changes.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { NO_TRACKED_CHANGES } from "../../shared/audit-changes";
import { billAuditLines } from "../repositories/bill-tax";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_OWNER } from "../test-utils";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/resources/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data ?? json;
}

type Change = { field: string; from: unknown; to: unknown };
type HistoryEntry = { action: string; summary: string; changes: Change[] };

const history = async (resource: string, id: unknown) =>
  (await api("GET", `${resource}/${id}/history`)) as HistoryEntry[];
const updates = async (resource: string, id: unknown) =>
  (await history(resource, id)).filter((h) => h.action === "update");

beforeEach(async () => {
  app = createTestApp();
  const setup = await app.request("POST", "/api/setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
  expect(setup.status).toBeLessThan(300);
});
afterEach(() => app.close());

const OFFICE = "Office overhead";
const MATERIALS = "Direct materials";

describe("bills", () => {
  for (const index of [0, 1]) {
    it(`records a category change on bill line ${index + 1} and its reversal`, async () => {
      await api("POST", "expenseCategories", { category: OFFICE, isCogs: false });
      await api("POST", "expenseCategories", { category: MATERIALS, isCogs: true });
      const vendor = await api("POST", "billVendors", { name: "Example vendor" });
      const lines = (category: string) =>
        [0, 1].map((i) =>
          i === index
            ? { description: "Supplies", amount: "100.00", category }
            : { description: "Service", amount: "50.00", category: OFFICE },
        );
      const bill = await api("POST", "bills", {
        vendorSourceId: vendor.sourceId,
        billNumber: "A-1",
        currencyCode: "CAD",
        issueDate: "2026-05-15",
        dueDate: "2026-05-31",
        status: "unpaid",
        lines: lines(OFFICE),
      });
      const costs: number[][] = [];
      for (const category of [OFFICE, MATERIALS, OFFICE]) {
        await api("PUT", `bills/${bill.sourceId}`, { lines: lines(category) });
        const pl = runReport(app.db, "profit-loss", {
          start: "2026-05-01",
          end: "2026-05-31",
          asOf: "2026-05-31",
          currency: "CAD",
          method: "accrual",
        });
        const card = (name: string) =>
          Number(pl.summaryCards?.find((c) => c.label === name)?.value);
        costs.push([card("Cost of Goods Sold"), card("Total Expenses")]);
      }
      // The ledger moves $100 to cost of goods sold and back...
      expect(costs).toEqual([
        [0, 150],
        [100, 50],
        [0, 150],
      ]);
      // ...and the history says which line moved, from what to what.
      const [same, edit, undo] = await updates("bills", bill.sourceId);
      const field = `lines.${index + 1}.category`;
      expect(same!.changes).toEqual([]);
      expect(same!.summary).toBe(NO_TRACKED_CHANGES);
      expect(edit!.changes).toContainEqual({ field, from: OFFICE, to: MATERIALS });
      expect(undo!.changes).toContainEqual({ field, from: MATERIALS, to: OFFICE });
      expect(edit!.summary).toContain(`Line ${index + 1} · Category: ${OFFICE} → ${MATERIALS}`);
    });

    it(`records amount, tax and description changes on bill line ${index + 1}`, async () => {
      const vendor = await api("POST", "billVendors", { name: "Example vendor" });
      const line = (over: Record<string, unknown> = {}) =>
        [0, 1].map((i) =>
          i === index
            ? { description: "Supplies", amount: "100.00", ...over }
            : { description: "Service", amount: "50.00" },
        );
      const bill = await api("POST", "bills", {
        vendorSourceId: vendor.sourceId,
        billNumber: "A-2",
        currencyCode: "CAD",
        issueDate: "2026-05-15",
        dueDate: "2026-05-31",
        status: "unpaid",
        lines: line(),
      });
      await api("PUT", `bills/${bill.sourceId}`, {
        lines: line({ description: "Lumber", amount: "120.00", taxName: "GST", taxAmount: "6.00" }),
      });
      const [edit] = await updates("bills", bill.sourceId);
      const n = index + 1;
      expect(edit!.changes).toEqual(
        expect.arrayContaining([
          { field: `lines.${n}.description`, from: "Supplies", to: "Lumber" },
          { field: `lines.${n}.amount`, from: "100.00", to: "120.00" },
          { field: `lines.${n}.taxName1`, from: null, to: "GST" },
          { field: `lines.${n}.taxAmount1`, from: null, to: "6.00" },
        ]),
      );
      // The other line didn't change.
      expect(edit!.changes.some((c) => c.field.startsWith(`lines.${2 - index}.`))).toBe(false);
    });
  }

  it("records a removed line and a reordering", async () => {
    const vendor = await api("POST", "billVendors", { name: "Example vendor" });
    const a = { description: "Service", amount: "50.00", category: OFFICE };
    const b = { description: "Supplies", amount: "100.00", category: MATERIALS };
    const bill = await api("POST", "bills", {
      vendorSourceId: vendor.sourceId,
      billNumber: "A-3",
      currencyCode: "CAD",
      issueDate: "2026-05-15",
      dueDate: "2026-05-31",
      status: "unpaid",
      lines: [a, b],
    });
    await api("PUT", `bills/${bill.sourceId}`, { lines: [b, a] });
    await api("PUT", `bills/${bill.sourceId}`, { lines: [b] });
    const [reordered, removed] = await updates("bills", bill.sourceId);
    expect(reordered!.changes).toEqual(
      expect.arrayContaining([
        { field: "lines.1.category", from: OFFICE, to: MATERIALS },
        { field: "lines.2.category", from: MATERIALS, to: OFFICE },
      ]),
    );
    expect(removed!.changes).toEqual(
      expect.arrayContaining([
        { field: "lines.2.category", from: OFFICE, to: null },
        { field: "lines.2.amount", from: "50.00", to: null },
      ]),
    );
  });

  it("names an imported category object, else its ID", () => {
    const lines = billAuditLines({
      lines: [
        {
          category: { category: "Office overhead", categoryid: 7 },
          amount: { amount: "10.00", code: "CAD" },
        },
        { category: { categoryid: 8 }, amount: "5.00" },
        { categoryid: 9, amount: "1.00" },
      ],
    });
    expect(lines.map((l) => [l.category, l.amount])).toEqual([
      ["Office overhead", "10.00"],
      ["8", "5.00"],
      ["9", "1.00"],
    ]);
  });
});

describe("documents with lines", () => {
  const docLines = (index: number, over: Record<string, unknown> = {}) =>
    [0, 1].map((i) =>
      i === index
        ? { name: "Design", description: "Logo", qty: 1, unitCost: 100, ...over }
        : { name: "Hosting", qty: 1, unitCost: 50 },
    );
  const change = (index: number) =>
    docLines(index, { description: "Logo and icons", unitCost: 120, taxName1: "GST", taxRate1: 5 });

  for (const index of [0, 1]) {
    const n = index + 1;
    const expected = [
      { field: `lines.${n}.description`, from: "Logo", to: "Logo and icons" },
      { field: `lines.${n}.amount`, from: "100.00", to: "120.00" },
      { field: `lines.${n}.taxName1`, from: null, to: "GST" },
    ];

    it(`invoice and estimate: line ${n}`, async () => {
      const client = await api("POST", "clients", { organization: "Acme Inc." });
      for (const resource of ["invoices", "estimates"]) {
        const doc = await api("POST", resource, {
          clientSourceId: client.sourceId,
          createDate: "2026-11-01",
          currencyCode: "CAD",
          lines: docLines(index),
        });
        await api("PUT", `${resource}/${doc.sourceId}`, { lines: docLines(index) });
        await api("PUT", `${resource}/${doc.sourceId}`, { lines: change(index) });
        const [same, edit] = await updates(resource, doc.sourceId);
        expect(same!.changes).toEqual([]);
        expect(edit!.changes).toEqual(expect.arrayContaining(expected));
        expect(edit!.changes.some((c) => c.field.startsWith(`lines.${2 - index}.`))).toBe(false);
      }
    });

    it(`credit note: line ${n}`, async () => {
      const client = await api("POST", "clients", { organization: "Acme Inc." });
      const credit = await api("POST", "creditNotes", {
        clientSourceId: client.sourceId,
        date: "2026-11-01",
        currencyCode: "CAD",
        lines: docLines(index),
      });
      await api("PUT", `creditNotes/${credit.sourceId}`, { lines: docLines(index) });
      await api("PUT", `creditNotes/${credit.sourceId}`, { lines: change(index) });
      const [same, edit] = await updates("creditNotes", credit.sourceId);
      expect(same!.changes).toEqual([]);
      expect(edit!.changes).toEqual(
        expect.arrayContaining([
          { field: `lines.${n}.description`, from: "Logo", to: "Logo and icons" },
          { field: `lines.${n}.amount`, from: "100.00", to: "120.00" },
        ]),
      );
    });

    it(`recurring template: line ${n}`, async () => {
      const client = await api("POST", "clients", { organization: "Acme Inc." });
      const profile = await api("POST", "recurringProfiles", {
        clientSourceId: client.sourceId,
        createDate: "2026-11-01",
        nextDate: "2999-01-01",
        frequency: "m",
        currencyCode: "CAD",
        lines: docLines(index),
      });
      await api("PUT", `recurringProfiles/${profile.sourceId}`, { lines: docLines(index) });
      await api("PUT", `recurringProfiles/${profile.sourceId}`, { lines: change(index) });
      const all = await history("recurringProfiles", profile.sourceId);
      expect(all[0]!.action).toBe("create");
      const [same, edit] = all.filter((h) => h.action === "update");
      expect(same!.changes).toEqual([]);
      expect(edit!.changes).toEqual(
        expect.arrayContaining([
          { field: `lines.${n}.description`, from: "Logo", to: "Logo and icons" },
          { field: `lines.${n}.amount`, from: 100, to: 120 },
          { field: `lines.${n}.taxName1`, from: null, to: "GST" },
        ]),
      );
      expect(edit!.summary).toContain(`Line ${n} · Description: Logo → Logo and icons`);
    });
  }
});
