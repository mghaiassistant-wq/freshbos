/**
 * Optimistic concurrency for edit forms (src/shared/record-version.ts): a save that sends the
 * version it loaded is refused with 409 when the record changed since, instead of silently
 * overwriting the other change (the "two tabs" lost update).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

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
  const add = async (resource: string, body: Record<string, unknown>) => {
    const res = await t!.request("POST", `/api/resources/${resource}`, body);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data as Record<string, any>;
  };
  const client = await add("clients", { organization: "Acme Inc.", email: "jane@example.com" });
  return { t, add, client };
}

describe("edit conflicts", () => {
  it("refuses a stale tab's invoice save, and keeps the other tab's change", async () => {
    const { t, add, client } = await setup();
    const inv = await add("invoices", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const url = `/api/resources/invoices/${inv.sourceId}`;
    // Both tabs open the editor.
    const loaded = (await t.request("GET", url)).json.version as string;
    expect(loaded).toMatch(/^[0-9a-f]{16}$/);
    expect((await t.request("GET", url)).json.version).toBe(loaded);

    // Tab B saves notes.
    const b = await t.request("PUT", url, { notes: "From tab B", expectedVersion: loaded });
    expect(b.status, JSON.stringify(b.json)).toBe(200);
    expect(b.json.version).not.toBe(loaded);
    expect(b.json.version).toBe((await t.request("GET", url)).json.version);

    // Tab A, still on what it loaded, saves a PO number.
    const a = await t.request("PUT", url, { poNumber: "PO-STALE", expectedVersion: loaded });
    expect(a.status).toBe(409);
    expect(a.json).toMatchObject({ ok: false, conflict: true });
    expect(a.json.error).toMatch(/This invoice was changed somewhere else.*Reload/);
    const after = (await t.request("GET", url)).json.data;
    expect(after.notes).toBe("From tab B");
    expect(after.poNumber ?? null).not.toBe("PO-STALE");

    // Without a version (API clients, scripts) saves work as before.
    expect((await t.request("PUT", url, { poNumber: "PO-1" })).status).toBe(200);
  });

  it("covers every edit form's record type", async () => {
    const { t, add, client } = await setup();
    const vendor = await add("billVendors", { name: "Example Supplier", currencyCode: "USD" });
    const records: Array<[string, Record<string, any>, Record<string, unknown>]> = [
      [
        "estimates",
        await add("estimates", {
          clientSourceId: client.sourceId,
          lines: [{ name: "Work", qty: 1, unitCost: 50 }],
        }),
        { notes: "edited" },
      ],
      ["clients", client, { organization: "Acme Corp." }],
      [
        "expenses",
        await add("expenses", { vendor: "Example Paper", date: "2026-11-01", amount: 12 }),
        { notes: "edited" },
      ],
      [
        "bills",
        await add("bills", {
          vendorSourceId: vendor.sourceId,
          billNumber: "B-1",
          issueDate: "2026-11-01",
          dueDate: "2026-11-30",
          currencyCode: "USD",
          lines: [{ description: "Paper", amount: "40.00" }],
        }),
        { notes: "edited" },
      ],
      [
        "recurringProfiles",
        await add("recurringProfiles", {
          clientSourceId: client.sourceId,
          frequency: "m",
          amount: "100.00",
          nextDate: "2027-01-01",
        }),
        { status: "Paused" },
      ],
      [
        "creditNotes",
        await add("creditNotes", { clientSourceId: client.sourceId, amount: 25 }),
        {
          notes: "edited",
        },
      ],
    ];
    for (const [resource, row, change] of records) {
      const url = `/api/resources/${resource}/${row.sourceId}`;
      const loaded = (await t.request("GET", url)).json.version as string;
      const first = await t.request("PUT", url, { ...change, expectedVersion: loaded });
      expect(first.status, `${resource}: ${JSON.stringify(first.json)}`).toBe(200);
      const stale = await t.request("PUT", url, { ...change, expectedVersion: loaded });
      expect(stale.status, resource).toBe(409);
    }
  });

  it("refuses a stale Payments page save, and edits to a deleted payment (#360)", async () => {
    const { t, add, client } = await setup();
    const inv = await add("invoices", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 1000 }],
    });
    const payment = await add("payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: client.sourceId,
      date: "2026-11-01",
      type: "Check",
      amount: "400.00",
    });
    const url = `/api/resources/payments/${payment.sourceId}`;
    // Two people open the payment's edit form.
    const loaded = (await t.request("GET", url)).json.version as string;
    const first = await t.request("PUT", url, { amount: "450.00", expectedVersion: loaded });
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    // The second, still on $400, saves the whole form: refused, the $450 stays.
    const stale = await t.request("PUT", url, {
      invoiceSourceId: inv.sourceId,
      clientSourceId: client.sourceId,
      date: "2026-11-01",
      type: "Check",
      note: "",
      amount: "400.00",
      currencyCode: "USD",
      expectedVersion: loaded,
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatch(/This payment was changed somewhere else/);
    expect(Number((await t.request("GET", url)).json.data.amount)).toBe(450);

    // Someone deletes it; an edit from a form opened before is refused, with or without a version.
    const before = (await t.request("GET", url)).json.version as string;
    expect((await t.request("DELETE", url)).status).toBe(200);
    for (const body of [{ note: "late edit" }, { note: "late edit", expectedVersion: before }]) {
      const late = await t.request("PUT", url, body);
      expect(late.status, JSON.stringify(late.json)).toBe(409);
    }
    expect((await t.request("PUT", url, { note: "late edit" })).json.error).toMatch(
      /payment was deleted/,
    );
    expect((await t.request("GET", url)).json.data.note ?? "").not.toBe("late edit");
  });
});
