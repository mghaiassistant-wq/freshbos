/**
 * Saving a recurring template from the Edit Recurring Template form must not change what it bills
 * (#244): the form's body, sent back unchanged, leaves the next invoice identical.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { dueProfiles, parseFrequency } from "./recurring";
import { paperDocToApiBody, templateEditorData } from "../../client/pages/forms";
import type { RecurringTemplateRow } from "../../client/pages/forms";
import { computeDocumentTotals } from "../../client/pages/documents/totals";
import {
  templateBody,
  templateSettingsFrom,
} from "../../client/pages/documents/recurring-template";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

type Rec = Record<string, any>;

async function owner() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  return { t: t!, client };
}

async function create(app: NonNullable<typeof t>, body: Rec): Promise<Rec> {
  const res = await app.request("POST", "/api/resources/recurringProfiles", {
    nextDate: "2999-01-01",
    status: "Paused",
    ...body,
  });
  expect(res.status).toBe(201);
  return res.json.data;
}

async function get(app: NonNullable<typeof t>, id: string): Promise<Rec> {
  return (await app.request("GET", `/api/resources/recurringProfiles/${id}`)).json.data;
}

const templateDescription = (tpl: Rec): string => tpl.description ?? "";

/**
 * What Edit Recurring Template sends when it is saved unchanged: the template as the editor loads it
 * (templateEditorData, templateSettingsFrom), turned back into a body (paperDocToApiBody,
 * templateBody).
 */
function editorBody(tpl: Rec): Rec {
  const data = templateEditorData(tpl as RecurringTemplateRow, undefined);
  const lines = data.lines ?? [];
  const totals = computeDocumentTotals(lines, { discountPercent: data.discountPercent });
  const doc = {
    ...data,
    lines,
    subtotal: totals.subtotal,
    total: data.discountPercent ? totals.total : totals.total - (data.discountAmount ?? 0),
  } as Parameters<typeof paperDocToApiBody>[0];
  return templateBody(paperDocToApiBody(doc), templateSettingsFrom(tpl, "2027-01-01"), {
    createDate: tpl.createDate,
    occurrences: Number(tpl.occurrences ?? 0),
    isNew: false,
    description: tpl.description,
  });
}

/**
 * The body the old Edit Recurring Template form sent, with the amount and description only when
 * they changed (as an API caller changing just those would).
 */
function formBody(tpl: Rec, form: { amount?: string; description?: string; status?: string } = {}) {
  return {
    clientSourceId: tpl.clientSourceId,
    organization: "Acme Inc.",
    frequency: tpl.frequency,
    ...(form.amount !== undefined ? { amount: form.amount } : {}),
    ...(form.description !== undefined ? { description: form.description } : {}),
    currencyCode: tpl.currencyCode,
    createDate: tpl.createDate,
    nextDate: tpl.nextDate,
    status: form.status ?? tpl.status,
    sendEmail: tpl.sendEmail,
    includePdf: tpl.includePdf,
    autoBill: tpl.autoBill,
    totalOccurrences: tpl.totalOccurrences,
    dueOffsetDays: 30,
    sourceNumber: tpl.profileNumber,
  };
}

/** The body the old form sent on every save: always the total and the description. */
function oldFormBody(tpl: Rec, status: string) {
  return {
    ...formBody(tpl, { status }),
    amount: Number(tpl.amount).toFixed(2),
    description: templateDescription(tpl),
  };
}

async function save(app: NonNullable<typeof t>, id: string, body: Rec) {
  return app.request("PUT", `/api/resources/recurringProfiles/${id}`, body);
}

/** Generates an invoice now and returns its total, tax and lines. */
async function nextInvoice(app: NonNullable<typeof t>, id: string) {
  // One invoice per template per day: forget today's so each call issues a fresh one.
  app.sqlite.prepare("DELETE FROM recurring_runs WHERE profile_source_id = ?").run(id);
  const res = await app.request(
    "POST",
    `/api/resources/recurringProfiles/${id}/actions/generate_now`,
    {},
  );
  expect(res.status).toBe(200);
  const inv = (await app.request("GET", `/api/resources/invoices/${res.json.invoiceSourceId}`)).json
    .data;
  return {
    amount: Number(inv.amount),
    tax: (inv.lines as Rec[]).reduce(
      (s, l) => s + Number(l.taxAmount1 ?? 0) + Number(l.taxAmount2 ?? 0),
      0,
    ),
    discount: Number(inv.discountTotal ?? 0),
    lines: (inv.lines as Rec[]).map((l) => ({
      name: l.name,
      qty: Number(l.quantity ?? l.qty),
      unitCost: Number(l.unitCostAmount ?? l.unitCost),
      taxName1: l.taxName1 ?? null,
    })),
  };
}

const TEMPLATES: Array<[string, Rec]> = [
  [
    "a one-line template with a 10% discount",
    { lines: [{ name: "Retainer", qty: 1, unitCost: 1000 }], discountValue: 10 },
  ],
  [
    "a one-line template with a fixed discount",
    { lines: [{ name: "Retainer", qty: 1, unitCost: 1000 }], discountTotal: 100 },
  ],
  [
    "a taxed one-line template",
    {
      description: "Hosting for ::month::",
      lines: [{ name: "Hosting", qty: 10, unitCost: 100, taxName1: "GST", taxRate1: 5 }],
    },
  ],
  [
    "a two-line template",
    {
      lines: [
        { name: "Design", qty: 1, unitCost: 100 },
        { name: "Hosting", qty: 2, unitCost: 100 },
      ],
    },
  ],
  ["a template made in the form", { amount: "250.00", description: "Hosting for ::month::" }],
];

describe("saving a recurring template from the edit form (#244)", () => {
  for (const [label, body] of TEMPLATES) {
    it(`leaves the next invoice identical for ${label}`, async () => {
      const { t, client } = await owner();
      const tpl = await create(t, { clientSourceId: client.sourceId, ...body });
      const before = await nextInvoice(t, tpl.sourceId);

      // Activate it from the form, then pause it again with the body older forms sent.
      expect((await save(t, tpl.sourceId, formBody(tpl, { status: "Active" }))).status).toBe(200);
      const saved = await get(t, tpl.sourceId);
      expect(await nextInvoice(t, tpl.sourceId)).toEqual(before);
      expect((await save(t, tpl.sourceId, oldFormBody(saved, "Paused"))).status).toBe(200);
      const after = await get(t, tpl.sourceId);
      expect(await nextInvoice(t, tpl.sourceId)).toEqual(before);
      expect(after.amount).toBe(tpl.amount);
      expect(after.linesJson).toEqual(tpl.linesJson);
    });
  }

  it("leaves the next invoice identical when the invoice editor saves the template unchanged", async () => {
    const { t, client } = await owner();
    for (const [, body] of TEMPLATES) {
      const tpl = await create(t, { clientSourceId: client.sourceId, ...body });
      const before = await nextInvoice(t, tpl.sourceId);
      const res = await save(t, tpl.sourceId, editorBody(await get(t, tpl.sourceId)));
      expect(res.status).toBe(200);
      expect(await nextInvoice(t, tpl.sourceId)).toEqual(before);
      expect((await get(t, tpl.sourceId)).amount).toBe(tpl.amount);
    }
  });

  // The editor's own code (forms.tsx, recurring-template.ts), not a hand-built body (#313).
  it("keeps the frequency, the count and the description after an unchanged editor save", async () => {
    const { t, client } = await owner();
    for (const frequency of ["biweekly", "daily", "semi-annually", "2 w", "Quarterly", "10d"]) {
      const tpl = await create(t, { clientSourceId: client.sourceId, frequency, amount: "100" });
      expect((await save(t, tpl.sourceId, editorBody(await get(t, tpl.sourceId)))).status).toBe(
        200,
      );
      const saved = await get(t, tpl.sourceId);
      expect(parseFrequency(saved.frequency), frequency).toEqual(parseFrequency(frequency));
    }

    // A 2-invoice template that sent both stays at 2 (it isn't given a third).
    const done = await create(t, {
      clientSourceId: client.sourceId,
      amount: "100",
      totalOccurrences: 2,
      occurrences: 2,
      status: "Completed",
    });
    expect((await save(t, done.sourceId, editorBody(await get(t, done.sourceId)))).status).toBe(
      200,
    );
    expect((await get(t, done.sourceId)).totalOccurrences).toBe(2);

    const described = await create(t, {
      clientSourceId: client.sourceId,
      description: "Hosting for ::month::",
      lines: [{ name: "Hosting", description: "Managed hosting, ::month::", qty: 1, unitCost: 50 }],
    });
    expect(
      (await save(t, described.sourceId, editorBody(await get(t, described.sourceId)))).status,
    ).toBe(200);
    expect((await get(t, described.sourceId)).description).toBe("Hosting for ::month::");
  });

  it("keeps a discount after a status-only save, so it isn't applied twice", async () => {
    const { t, client } = await owner();
    const tpl = await create(t, { clientSourceId: client.sourceId, ...TEMPLATES[0][1] });
    expect(tpl.amount).toBe("900.00");
    await save(t, tpl.sourceId, oldFormBody(tpl, "Active"));
    const inv = await nextInvoice(t, tpl.sourceId);
    expect(inv.amount).toBe(900);
    expect(inv.lines).toEqual([{ name: "Retainer", qty: 1, unitCost: 1000, taxName1: null }]);
  });

  it("keeps a taxed line's quantity, tax and name after a status-only save", async () => {
    const { t, client } = await owner();
    const tpl = await create(t, { clientSourceId: client.sourceId, ...TEMPLATES[2][1] });
    expect(tpl.amount).toBe("1050.00");
    await save(t, tpl.sourceId, oldFormBody(tpl, "Active"));
    const inv = await nextInvoice(t, tpl.sourceId);
    expect(inv.amount).toBe(1050);
    expect(inv.tax).toBe(50);
    expect(inv.lines).toEqual([{ name: "Hosting", qty: 10, unitCost: 100, taxName1: "GST" }]);
  });

  it("refuses a new amount for a template with several lines, a tax or a discount", async () => {
    const { t, client } = await owner();
    for (const body of [TEMPLATES[0][1], TEMPLATES[1][1], TEMPLATES[2][1], TEMPLATES[3][1]]) {
      const tpl = await create(t, { clientSourceId: client.sourceId, ...body });
      const res = await save(t, tpl.sourceId, formBody(tpl, { amount: "450" }));
      expect(res.status).toBe(400);
      expect(String(res.json.error ?? res.json.message)).toMatch(/lines/);
      expect((await get(t, tpl.sourceId)).amount).toBe(tpl.amount);
    }
  });

  it("re-prices a simple template's line, keeping its quantity when the amount divides", async () => {
    const { t, client } = await owner();
    const tpl = await create(t, {
      clientSourceId: client.sourceId,
      lines: [{ name: "Support hours", description: "Monthly block", qty: 4, unitCost: 50 }],
    });
    await save(t, tpl.sourceId, formBody(tpl, { amount: "300" }));
    expect((await get(t, tpl.sourceId)).amount).toBe("300.00");
    expect((await nextInvoice(t, tpl.sourceId)).lines).toEqual([
      { name: "Support hours", qty: 4, unitCost: 75, taxName1: null },
    ]);
    const saved = await get(t, tpl.sourceId);
    await save(t, saved.sourceId, formBody(saved, { amount: "301.01" }));
    const inv = await nextInvoice(t, tpl.sourceId);
    expect(inv.amount).toBe(301.01);
    expect(inv.lines).toEqual([
      { name: "Support hours", qty: 1, unitCost: 301.01, taxName1: null },
    ]);
  });

  it("renames the line when the description changes, keeping its price and tax", async () => {
    const { t, client } = await owner();
    const simple = await create(t, {
      clientSourceId: client.sourceId,
      amount: "250.00",
      description: "Hosting for ::month::",
    });
    await save(
      t,
      simple.sourceId,
      formBody(simple, { description: "Web hosting and support for ::month::" }),
    );
    const inv = await nextInvoice(t, simple.sourceId);
    expect(inv.lines[0].name).toMatch(/^Web hosting and support for [A-Z][a-z]+$/);
    expect(inv.amount).toBe(250);

    const taxed = await create(t, { clientSourceId: client.sourceId, ...TEMPLATES[2][1] });
    const res = await save(t, taxed.sourceId, formBody(taxed, { description: "Managed hosting" }));
    expect(res.status).toBe(200);
    const taxedInv = await nextInvoice(t, taxed.sourceId);
    expect(taxedInv.lines).toEqual([
      { name: "Managed hosting", qty: 10, unitCost: 100, taxName1: "GST" },
    ]);
    expect(taxedInv.amount).toBe(1050);
  });

  it("pausing sends only the status and changes nothing else", async () => {
    const { t, client } = await owner();
    const tpl = await create(t, { clientSourceId: client.sourceId, ...TEMPLATES[2][1] });
    await save(t, tpl.sourceId, { status: "Active" });
    await save(t, tpl.sourceId, { status: "Paused" });
    const after = await get(t, tpl.sourceId);
    expect(after.status).toBe("Paused");
    expect(after.amount).toBe(tpl.amount);
    expect(after.linesJson).toEqual(tpl.linesJson);
  });
});

describe("recurring template options (#244)", () => {
  it("turns online payments off per template, and back on", async () => {
    const { t, client } = await owner();
    const tpl = await create(t, { clientSourceId: client.sourceId, amount: "100" });
    await save(t, tpl.sourceId, { onlinePaymentsEnabled: false });
    expect((await get(t, tpl.sourceId)).rawJson.onlinePaymentsEnabled).toBe(false);
    const issue = async () => {
      t.sqlite.prepare("DELETE FROM recurring_runs WHERE profile_source_id = ?").run(tpl.sourceId);
      const res = await t.request(
        "POST",
        `/api/resources/recurringProfiles/${tpl.sourceId}/actions/generate_now`,
        {},
      );
      return (await t.request("GET", `/api/resources/invoices/${res.json.invoiceSourceId}`)).json
        .data;
    };
    expect((await issue()).rawJson.onlinePaymentsEnabled).toBe(false);
    await save(t, tpl.sourceId, { onlinePaymentsEnabled: true });
    expect((await get(t, tpl.sourceId)).rawJson.onlinePaymentsEnabled).toBe(true);
    expect((await issue()).rawJson.onlinePaymentsEnabled).not.toBe(false);
    // A save that doesn't mention it keeps it.
    await save(t, tpl.sourceId, { onlinePaymentsEnabled: false });
    await save(t, tpl.sourceId, { status: "Active" });
    expect((await get(t, tpl.sourceId)).rawJson.onlinePaymentsEnabled).toBe(false);
  });

  it("lists archived templates and still issues them when Active, as FreshBooks does", async () => {
    const { t, client } = await owner();
    const tpl = await create(t, {
      clientSourceId: client.sourceId,
      amount: "100",
      // In the future: a template resumed with a past date picks up from today (#325).
      nextDate: "2999-01-01",
    });
    t.sqlite
      .prepare("UPDATE recurring_profiles SET visibility_state = 2 WHERE source_id = ?")
      .run(tpl.sourceId);
    const listed = (await t.request("GET", "/api/resources/recurringProfiles?includeArchived=true"))
      .json.data as Rec[];
    expect(listed.map((r) => r.sourceId)).toContain(tpl.sourceId);

    const due = () => dueProfiles(t.db, "2999-01-02").map((p) => p.sourceId);
    expect(due()).not.toContain(tpl.sourceId); // Paused
    await save(t, tpl.sourceId, { status: "Active" });
    expect(due()).toContain(tpl.sourceId);
    // Deleted templates never run.
    t.sqlite
      .prepare("UPDATE recurring_profiles SET visibility_state = 1 WHERE source_id = ?")
      .run(tpl.sourceId);
    expect(due()).not.toContain(tpl.sourceId);
  });
});
