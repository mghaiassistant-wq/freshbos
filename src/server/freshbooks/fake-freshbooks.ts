/**
 * A fake FreshBooks API with a rich, fictional business, shaped like the real API
 * (https://www.freshbooks.com/api): `response.result.<key>` envelopes with page/pages for the
 * accounting resources, top-level `{ <key>: [...], meta }` for projects, services and time entries,
 * the real collection keys (`bill_payments`, `bill_vendors`, `other_income`), `{ amount, code }`
 * money, vis_state 0/1/2, both taxes, compound tax, discounts, deposits, partial payments, credits,
 * Stripe and PayPal gateway payments, bills, other income, projects, time and multi-currency.
 *
 * Used by the importer's end-to-end test (import-e2e.test.ts) and by `scripts/mock-freshbooks.mjs`
 * (`node scripts/mock-freshbooks.mjs`), so the same data can be imported by hand in development.
 * Self-contained on purpose (no imports) so Node can load it directly.
 *
 * Failure injection (all optional): rate-limit (429) or fail (503) chosen requests once, expire the
 * access token when the import reaches a resource, and a small page size so every list pages.
 */

export type FakeCall = {
  method: string;
  url: URL;
  auth: string | null;
  body: Record<string, unknown> | null;
};

export type FakeFreshBooksOptions = {
  clientId?: string;
  clientSecret?: string;
  /** Records per page for every list (FreshBooks caps it at 100). Default 3, so lists page. */
  perPage?: number;
  /** `<resource>:<page>` keys answered once with 429 + Retry-After. */
  rateLimitOnce?: string[];
  /** `<resource>:<page>` keys answered with 503 this many times in a row. */
  failTimes?: Record<string, number>;
  /** The first access token stops working when the import first lists this resource. */
  expireTokenOn?: string | null;
  /** Retry-After (seconds) for the 429s. */
  retryAfterSeconds?: number;
  /**
   * Also list deleted records (vis_state 1), as FreshBooks does when asked for them
   * (search[vis_state]=1) and as older snapshots contain them. They must not reach the books.
   */
  includeDeleted?: boolean;
};

export const FAKE_ACCOUNT_ID = "AcmeAcct1";
export const FAKE_BUSINESS_ID = 9001;
export const FAKE_BUSINESS_UUID = "uuid-acme-9001";
const enc = new TextEncoder();
export const FAKE_PDF = enc.encode("%PDF-1.4\n% fictional receipt\n1 0 obj << >> endobj\n%%EOF\n");
export const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function b64url(value: unknown): string {
  const bytes = enc.encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export const RECEIPT_JWT = `h.${b64url({ original_filename: "receipt.pdf", media_type: "application/pdf" })}.s`;
export const RECEIPT2_JWT = `h.${b64url({ original_filename: "airfare.pdf", media_type: "application/pdf" })}.s`;
export const LOGO_JWT = `h.${b64url({ original_filename: "logo.png", media_type: "image/png" })}.s`;

// ---------------------------------------------------------------------------
// Money helpers (minor units, so the fixtures add up exactly)
// ---------------------------------------------------------------------------

const toMinor = (s: string) => Math.round(Number(s) * 100);
const fmt = (minor: number) => (minor / 100).toFixed(2);
const m = (minor: number, code = "USD") => ({ amount: fmt(minor), code });

type LineSpec = {
  name: string;
  qty?: string;
  unit: string;
  description?: string | null;
  tax1?: [string, string];
  tax2?: [string, string];
  compound?: boolean;
  type?: number;
  timeEntries?: number[];
  expenseid?: number;
};

type Totals = { lines: Record<string, unknown>[]; amountMinor: number; discountMinor: number };

/** Lines and the document total like FreshBooks works them out: per-line tax on the discounted base. */
function buildLines(specs: LineSpec[], code: string, discountPercent = 0): Totals {
  const bases = specs.map((s) => Math.round(Number(s.qty ?? "1") * toMinor(s.unit)));
  const subtotal = bases.reduce((a, b) => a + b, 0);
  const discountMinor = Math.round((subtotal * discountPercent) / 100);
  // Spread the discount like FreshBooks/Freshbos (largest remainder): fixtures only use even splits.
  const shares = bases.map((b) => (subtotal ? Math.round((b * discountMinor) / subtotal) : 0));
  let taxes = 0;
  const lines = specs.map((s, i) => {
    const base = bases[i] - shares[i];
    const t1 = s.tax1 ? Math.round((base * Number(s.tax1[1])) / 100) : 0;
    const t2base = s.compound ? base + t1 : base;
    const t2 = s.tax2 ? Math.round((t2base * Number(s.tax2[1])) / 100) : 0;
    taxes += t1 + t2;
    return {
      lineid: i + 1,
      type: s.type ?? 0,
      name: s.name,
      description: s.description === undefined ? `${s.name} (fictional)` : s.description,
      qty: s.qty ?? "1",
      unit_cost: m(toMinor(s.unit), code),
      amount: m(bases[i], code),
      taxName1: s.tax1?.[0] ?? "",
      taxAmount1: s.tax1?.[1] ?? "0",
      taxName2: s.tax2?.[0] ?? "",
      taxAmount2: s.tax2?.[1] ?? "0",
      compounded_tax: Boolean(s.compound),
      expenseid: s.expenseid ?? 0,
      modern_time_entries: s.timeEntries ?? [],
      updated: "2025-01-01 00:00:00",
    };
  });
  return { lines, amountMinor: subtotal - discountMinor + taxes, discountMinor };
}

const CLIENT_NAMES: Record<number, { org: string; fname: string; lname: string; email: string }> = {
  6101: { org: "Globex Corp", fname: "Sam", lname: "Example", email: "ap@example.com" },
  6102: { org: "Initech LLC", fname: "Alex", lname: "Sample", email: "billing@example.org" },
  6103: { org: "Umbrella Ltd", fname: "Robin", lname: "Test", email: "accounts@example.com" },
  6104: { org: "Vandelay Imports", fname: "Casey", lname: "Demo", email: "eu@example.net" },
  6105: { org: "Hooli Inc.", fname: "Jordan", lname: "Placeholder", email: "ap@example.org" },
};

type InvoiceSpec = {
  id: number;
  number: string;
  client: number;
  date: string;
  due: string;
  code?: string;
  lines: LineSpec[];
  discountPercent?: number;
  /** Amount paid by money (and credits) in FreshBooks. */
  paid?: number;
  v3: string;
  status: number;
  display?: string;
  paymentStatus?: string;
  vis?: number;
  deposit?: { amount?: number; percentage?: string; status: string };
  extra?: Record<string, unknown>;
};

function invoice(spec: InvoiceSpec) {
  const code = spec.code ?? "USD";
  const totals = buildLines(spec.lines, code, spec.discountPercent ?? 0);
  const paid = spec.paid ?? 0;
  const who = CLIENT_NAMES[spec.client];
  return {
    id: spec.id,
    invoiceid: spec.id,
    accountid: FAKE_ACCOUNT_ID,
    accounting_systemid: FAKE_ACCOUNT_ID,
    invoice_number: spec.number,
    customerid: spec.client,
    create_date: spec.date,
    generation_date: null,
    due_date: spec.due,
    due_offset_days: 30,
    date_paid: paid >= totals.amountMinor && paid > 0 ? spec.due : null,
    currency_code: code,
    language: "en",
    amount: m(totals.amountMinor, code),
    paid: m(paid, code),
    outstanding: m(Math.max(0, totals.amountMinor - paid), code),
    net_paid_amount: m(paid, code),
    discount_value: String(spec.discountPercent ?? 0),
    discount_total: m(-totals.discountMinor, code),
    deposit_amount: spec.deposit?.amount !== undefined ? m(spec.deposit.amount, code) : null,
    deposit_percentage: spec.deposit?.percentage ?? null,
    deposit_status: spec.deposit?.status ?? "none",
    status: spec.status,
    v3_status: spec.v3,
    display_status: spec.display ?? (spec.status === 1 ? "draft" : "sent"),
    payment_status:
      spec.paymentStatus ??
      (paid === 0 ? "unpaid" : paid >= totals.amountMinor ? "paid" : "partial"),
    autobill_status: null,
    auto_bill: false,
    last_order_status: null,
    dispute_status: null,
    organization: who?.org ?? "",
    fname: who?.fname ?? "",
    lname: who?.lname ?? "",
    street: "1 Example Street",
    street2: "",
    city: "Springfield",
    province: "Ontario",
    code: "A1A 1A1",
    country: "Canada",
    vat_name: null,
    vat_number: null,
    notes: "Thank you for your business.",
    terms: "Net 30",
    po_number: null,
    description: "",
    estimateid: 0,
    parent: 0,
    sentid: 4242,
    ownerid: 1,
    template: "clean-grouped",
    ext_archive: 0,
    vis_state: spec.vis ?? 0,
    created_at: `${spec.date} 10:00:00`,
    updated: `${spec.date} 10:00:00`,
    lines: totals.lines,
    contacts: who
      ? [
          {
            contactid: -1,
            email: who.email,
            fname: who.fname,
            lname: who.lname,
            userid: spec.client,
          },
        ]
      : [],
    presentation: {
      theme_font_name: "modern",
      theme_layout: "simple",
      theme_primary_color: "#345beb",
      image_logo_src: `/service/uploads/images/${LOGO_JWT}`,
      image_banner_src: null,
      date_format: "mm/dd/yyyy",
    },
    late_fee: null,
    late_reminders: [],
    ...spec.extra,
  };
}

function client(id: number, extra: Record<string, unknown> = {}) {
  const who = CLIENT_NAMES[id];
  return {
    id,
    userid: id,
    accounting_systemid: FAKE_ACCOUNT_ID,
    organization: who?.org ?? `Example Client ${id}`,
    fname: who?.fname ?? "Pat",
    lname: who?.lname ?? `Client${id}`,
    email: who?.email ?? `client${id}@example.com`,
    bus_phone: "555-0100",
    mob_phone: "",
    home_phone: null,
    fax: "",
    p_street: "1 Example Street",
    p_street2: "",
    p_city: "Springfield",
    p_province: "Ontario",
    p_code: "A1A 1A1",
    p_country: "Canada",
    s_street: "",
    s_street2: "",
    s_city: "",
    s_province: "",
    s_code: "",
    s_country: "",
    currency_code: "USD",
    language: "en",
    note: null,
    vat_name: null,
    vat_number: null,
    pref_email: true,
    pref_gmail: false,
    signup_date: "2024-11-01 09:00:00",
    updated: "2025-01-01 09:00:00",
    vis_state: 0,
    allow_late_fees: false,
    allow_late_notifications: true,
    outstanding_balance: [],
    credit_balance: [],
    draft_balance: [],
    overdue_balance: [],
    grand_total_balance: [],
    late_fee: null,
    late_reminders: [],
    ...extra,
  };
}

/** The whole fictional FreshBooks business, keyed by the list it is served from. */
export function freshBooksFixtures() {
  const taxes = [
    { id: 101, taxid: 101, name: "GST", amount: "5", compound: false, number: "RT0001" },
    { id: 102, taxid: 102, name: "PST", amount: "7", compound: false, number: null },
    { id: 103, taxid: 103, name: "QST", amount: "9.975", compound: true, number: null },
  ].map((t) => ({ ...t, accounting_systemid: FAKE_ACCOUNT_ID, updated: "2024-12-01 00:00:00" }));

  const items = [
    { id: 301, name: "Consulting hour", unit: "150.00", tax1: 101, tax2: 0, inv: null, vis: 0 },
    { id: 302, name: "Widget", unit: "40.00", tax1: 101, tax2: 102, inv: "25", vis: 0 },
    { id: 303, name: "Old service (archived)", unit: "75.00", tax1: 0, tax2: 0, inv: null, vis: 2 },
  ].map((i) => ({
    id: i.id,
    itemid: i.id,
    accounting_systemid: FAKE_ACCOUNT_ID,
    name: i.name,
    description: `${i.name} (fictional)`,
    qty: "1",
    inventory: i.inv,
    sku: null,
    unit_cost: m(toMinor(i.unit)),
    tax1: i.tax1,
    tax2: i.tax2,
    vis_state: i.vis,
    updated: "2024-12-01 00:00:00",
  }));

  const clients = [
    client(6101),
    client(6102, {
      late_fee: { enabled: true, repeat: false, days: 7, compounded_taxes: false, first_tax: null },
      late_reminders: [{ enabled: true, days: 3, body: "A friendly reminder." }],
      allow_late_fees: true,
    }),
    client(6103, { language: "fr" }),
    client(6104, {
      currency_code: "EUR",
      p_country: "Germany",
      vat_name: "VAT",
      vat_number: "DE000",
    }),
    client(6105, { vis_state: 2 }), // archived: still owes an invoice
    // Edge shapes: nulls and empty strings everywhere.
    client(6106, {
      organization: "",
      fname: null,
      lname: null,
      email: null,
      bus_phone: null,
      p_country: null,
      currency_code: null,
      language: null,
      signup_date: null,
      updated: null,
    }),
    ...[6107, 6108, 6109, 6110, 6111].map((id) => client(id)),
  ];

  const GST: [string, string] = ["GST", "5"];
  const PST: [string, string] = ["PST", "7"];
  const QST: [string, string] = ["QST", "9.975"];
  const invoices = [
    // Paid in full by cheque.
    invoice({
      id: 73001,
      number: "FB-0001",
      client: 6101,
      date: "2025-01-05",
      due: "2025-02-04",
      lines: [{ name: "Consulting", qty: "8", unit: "150.00" }],
      paid: 120000,
      v3: "paid",
      status: 4,
    }),
    // Sent, one tax, unpaid.
    invoice({
      id: 73002,
      number: "FB-0002",
      client: 6102,
      date: "2025-01-12",
      due: "2025-02-11",
      lines: [{ name: "Design work", unit: "450.00", tax1: GST }],
      v3: "sent",
      status: 2,
    }),
    // Draft: never in receivables.
    invoice({
      id: 73003,
      number: "FB-0003",
      client: 6103,
      date: "2025-02-01",
      due: "2025-03-03",
      lines: [{ name: "Support plan", unit: "980.00" }],
      v3: "draft",
      status: 1,
    }),
    // Two taxes, partly paid.
    invoice({
      id: 73004,
      number: "FB-0004",
      client: 6101,
      date: "2025-02-03",
      due: "2025-03-05",
      lines: [{ name: "Build", unit: "1000.00", tax1: GST, tax2: PST }],
      paid: 50000,
      v3: "partial",
      status: 8,
    }),
    // Compound second tax, auto-paid by card through Stripe.
    invoice({
      id: 73005,
      number: "FB-0005",
      client: 6102,
      date: "2025-02-10",
      due: "2025-02-10",
      lines: [{ name: "Licence", unit: "200.00", tax1: GST, tax2: QST, compound: true }],
      paid: 23095,
      v3: "autopaid",
      status: 5,
      extra: { auto_bill: true, autobill_status: "success" },
    }),
    // 10% invoice discount with tax on the discounted lines; overdue.
    invoice({
      id: 73006,
      number: "FB-0006",
      client: 6103,
      date: "2025-02-14",
      due: "2025-03-01",
      lines: [
        { name: "Workshop", unit: "300.00", tax1: GST },
        { name: "Materials", unit: "200.00", tax1: GST },
      ],
      discountPercent: 10,
      v3: "overdue",
      status: 2,
      display: "sent",
    }),
    // EUR, deposit paid through PayPal.
    invoice({
      id: 73007,
      number: "FB-0007",
      client: 6104,
      code: "EUR",
      date: "2025-03-01",
      due: "2025-03-31",
      lines: [{ name: "Translation", qty: "4", unit: "200.00" }],
      paid: 20000,
      v3: "deposit-paid",
      status: 8,
      deposit: { amount: 20000, status: "paid" },
    }),
    // Partly paid with a goodwill credit.
    invoice({
      id: 73008,
      number: "FB-0008",
      client: 6101,
      date: "2025-03-05",
      due: "2025-04-04",
      lines: [{ name: "Audit", unit: "300.00" }],
      paid: 10000,
      v3: "partial",
      status: 8,
    }),
    // Overpaid: the extra became an Overpayment credit.
    invoice({
      id: 73009,
      number: "FB-0009",
      client: 6102,
      date: "2025-03-10",
      due: "2025-04-09",
      lines: [{ name: "Hosting", unit: "100.00" }],
      paid: 10000,
      v3: "paid",
      status: 4,
    }),
    // Archived invoice for an archived client: still owed.
    invoice({
      id: 73010,
      number: "FB-0010",
      client: 6105,
      date: "2025-03-12",
      due: "2025-04-11",
      lines: [{ name: "Legacy work", unit: "250.00" }],
      v3: "overdue",
      status: 2,
      vis: 2,
    }),
    // Fractional quantity, an empty-tax line, null description, edge client.
    invoice({
      id: 73011,
      number: "FB-0011",
      client: 6106,
      date: "2025-03-15",
      due: "2025-04-14",
      lines: [
        { name: "Hours", qty: "1.5", unit: "99.99", description: null },
        { name: "Free line", unit: "0.00", description: "" },
      ],
      v3: "sent",
      status: 2,
    }),
    // Billed time entries.
    invoice({
      id: 73012,
      number: "FB-0012",
      client: 6101,
      date: "2025-04-01",
      due: "2025-05-01",
      lines: [{ name: "Development", qty: "3", unit: "150.00", timeEntries: [7001, 7002] }],
      v3: "viewed",
      status: 3,
      display: "viewed",
    }),
    // A late fee added by FreshBooks as a line.
    invoice({
      id: 73013,
      number: "FB-0013",
      client: 6102,
      date: "2025-04-02",
      due: "2025-04-16",
      lines: [
        { name: "Maintenance", unit: "100.00" },
        { name: "Late Fee", unit: "5.00", description: "Late fee" },
      ],
      v3: "overdue",
      status: 2,
      extra: {
        late_fee: { enabled: true, days: 7, repeat: false, first_tax: null },
        late_reminders: [{ enabled: true, days: 1, body: "Your invoice is overdue." }],
      },
    }),
    // EUR, paid by bank transfer.
    invoice({
      id: 73015,
      number: "FB-0015",
      client: 6104,
      code: "EUR",
      date: "2025-04-10",
      due: "2025-05-10",
      lines: [{ name: "Review", unit: "500.00" }],
      paid: 50000,
      v3: "paid",
      status: 4,
    }),
    // 30% deposit requested, part of it paid.
    invoice({
      id: 73016,
      number: "FB-0016",
      client: 6103,
      date: "2025-04-15",
      due: "2025-05-15",
      lines: [{ name: "Phase one", unit: "1000.00", tax1: GST }],
      paid: 10000,
      v3: "deposit-partial",
      status: 8,
      deposit: { percentage: "30", status: "partial" },
    }),
    // Item lines (Widget with two taxes), paid in two payments.
    invoice({
      id: 73017,
      number: "FB-0017",
      client: 6107,
      date: "2025-05-01",
      due: "2025-05-31",
      lines: [{ name: "Widget", qty: "3", unit: "40.00", tax1: GST, tax2: PST }],
      paid: 13440,
      v3: "paid",
      status: 4,
    }),
  ];

  const payment = (p: {
    id: number;
    invoice: number;
    client: number;
    minor: number;
    date: string;
    type: string;
    code?: string;
    extra?: Record<string, unknown>;
  }) => ({
    id: p.id,
    logid: p.id,
    accounting_systemid: FAKE_ACCOUNT_ID,
    invoiceid: p.invoice,
    clientid: p.client,
    amount: m(p.minor, p.code ?? "USD"),
    date: p.date,
    type: p.type,
    gateway: null,
    from_credit: false,
    creditid: null,
    overpaymentid: null,
    orderid: null,
    bulk_paymentid: null,
    transactionid: null,
    note: "",
    send_client_notification: false,
    vis_state: 0,
    updated: `${p.date} 12:00:00`,
    ...p.extra,
  });
  const payments = [
    payment({
      id: 81001,
      invoice: 73001,
      client: 6101,
      minor: 120000,
      date: "2025-01-20",
      type: "Check",
    }),
    payment({
      id: 81002,
      invoice: 73004,
      client: 6101,
      minor: 50000,
      date: "2025-02-15",
      type: "Bank Transfer",
    }),
    payment({
      id: 81003,
      invoice: 73005,
      client: 6102,
      minor: 23095,
      date: "2025-02-10",
      type: "Credit Card",
      extra: {
        gateway: "stripe",
        orderid: 5001,
        order: {
          orderid: 5001,
          amount: m(23095),
          total_fee: m(700),
          status: "success",
          gateway_name: "stripe",
        },
      },
    }),
    payment({
      id: 81004,
      invoice: 73007,
      client: 6104,
      minor: 20000,
      code: "EUR",
      date: "2025-03-02",
      type: "PayPal",
      extra: { gateway: "paypal", transactionid: "PAYID-FICTIONAL-1" },
    }),
    payment({
      id: 81005,
      invoice: 73008,
      client: 6101,
      minor: 10000,
      date: "2025-03-06",
      type: "Credit",
      extra: { from_credit: true, creditid: 95001 },
    }),
    payment({
      id: 81006,
      invoice: 73009,
      client: 6102,
      minor: 15000,
      date: "2025-03-20",
      type: "Check",
      extra: { overpaymentid: 95002, note: "Paid 150.00 on a 100.00 invoice" },
    }),
    payment({
      id: 81007,
      invoice: 73015,
      client: 6104,
      minor: 50000,
      code: "EUR",
      date: "2025-04-20",
      type: "Bank Transfer",
    }),
    payment({
      id: 81008,
      invoice: 73016,
      client: 6103,
      minor: 10000,
      date: "2025-04-16",
      type: "Cash",
    }),
    payment({
      id: 81009,
      invoice: 73017,
      client: 6107,
      minor: 6720,
      date: "2025-05-05",
      type: "VISA",
    }),
    payment({
      id: 81010,
      invoice: 73017,
      client: 6107,
      minor: 6720,
      date: "2025-05-20",
      type: "MASTERCARD",
    }),
  ];

  const creditNote = (c: {
    id: number;
    client: number;
    number: string;
    type: string;
    minor: number;
    paidMinor: number;
    date: string;
    lines?: boolean;
  }) => ({
    id: c.id,
    creditid: c.id,
    accounting_systemid: FAKE_ACCOUNT_ID,
    clientid: String(c.client),
    credit_number: c.number,
    credit_type: c.type,
    create_date: c.date,
    currency_code: "USD",
    language: "en",
    amount: m(c.minor),
    paid: m(c.paidMinor),
    status: "created",
    display_status: "created",
    payment_status: c.paidMinor >= c.minor ? "paid" : "unpaid",
    dispute_status: null,
    notes: "",
    terms: "",
    ext_archive: 0,
    vis_state: 0,
    lines: c.lines
      ? [
          {
            name: "Goodwill credit",
            description: "Sorry for the delay",
            qty: "1",
            unit_cost: m(c.minor),
            amount: m(c.minor),
            taxName1: "",
            taxAmount1: "0",
            taxName2: "",
            taxAmount2: "0",
            compounded_tax: false,
          },
        ]
      : [],
  });
  const creditNotes = [
    creditNote({
      id: 95001,
      client: 6101,
      number: "CR-0001",
      type: "goodwill",
      minor: 10000,
      paidMinor: 10000,
      date: "2025-03-06",
      lines: true,
    }),
    creditNote({
      id: 95002,
      client: 6102,
      number: "CR-0002",
      type: "Overpayment",
      minor: 5000,
      paidMinor: 0,
      date: "2025-03-20",
    }),
    creditNote({
      id: 95003,
      client: 6103,
      number: "CR-0003",
      type: "prepayment",
      minor: 7500,
      paidMinor: 0,
      date: "2025-04-01",
    }),
  ];

  const estimate = (e: {
    id: number;
    number: string;
    client: number;
    date: string;
    status: number;
    ui: string;
    lines: LineSpec[];
    extra?: Record<string, unknown>;
  }) => {
    const totals = buildLines(e.lines, "USD");
    const who = CLIENT_NAMES[e.client];
    return {
      id: e.id,
      estimateid: e.id,
      accounting_systemid: FAKE_ACCOUNT_ID,
      estimate_number: e.number,
      customerid: e.client,
      create_date: e.date,
      currency_code: "USD",
      amount: m(totals.amountMinor),
      discount_total: m(0),
      discount_value: "0",
      status: e.status,
      ui_status: e.ui,
      display_status: e.ui,
      reply_status: null,
      accepted: e.status === 5 || e.status === 6,
      invoiced: e.status === 6,
      rich_proposal: false,
      organization: who?.org ?? "",
      fname: who?.fname ?? "",
      lname: who?.lname ?? "",
      terms: "",
      notes: "",
      po_number: null,
      vis_state: 0,
      updated: `${e.date} 10:00:00`,
      lines: totals.lines,
      contacts: [],
      ...e.extra,
    };
  };
  const estimates = [
    estimate({
      id: 31001,
      number: "EST-001",
      client: 6101,
      date: "2025-01-02",
      status: 1,
      ui: "draft",
      lines: [{ name: "Scoping", unit: "500.00" }],
    }),
    estimate({
      id: 31002,
      number: "EST-002",
      client: 6102,
      date: "2025-01-03",
      status: 2,
      ui: "sent",
      lines: [{ name: "Design", unit: "450.00", tax1: GST }],
    }),
    estimate({
      id: 31003,
      number: "EST-003",
      client: 6103,
      date: "2025-01-04",
      status: 5,
      ui: "accepted",
      lines: [{ name: "Build", unit: "1000.00", tax1: GST, tax2: PST }],
    }),
    estimate({
      id: 31004,
      number: "EST-004",
      client: 6101,
      date: "2025-01-04",
      status: 6,
      ui: "invoiced",
      lines: [{ name: "Consulting", qty: "8", unit: "150.00" }],
      extra: { invoices: [{ invoiceid: 73001 }] },
    }),
    estimate({
      id: 31005,
      number: "EST-005",
      client: 6102,
      date: "2025-01-05",
      status: 4,
      ui: "replied",
      lines: [{ name: "Licence", unit: "200.00" }],
    }),
    // A proposal the client accepted (signed) online.
    estimate({
      id: 31006,
      number: "PROP-001",
      client: 6101,
      date: "2025-01-06",
      status: 5,
      ui: "accepted",
      lines: [{ name: "Retainer setup", unit: "2000.00", tax1: GST, tax2: QST, compound: true }],
      extra: { rich_proposal: true, accepted_by: "Sam Example", accepted_date: "2025-01-08" },
    }),
  ];

  const profile = (p: {
    id: number;
    client: number;
    frequency: string;
    disable: boolean;
    vis: number;
    next: string | null;
    numberRecurring: number;
    occurrences: number;
  }) => {
    const totals = buildLines([{ name: "Monthly support", unit: "250.00", tax1: GST }], "USD");
    const who = CLIENT_NAMES[p.client];
    return {
      id: p.id,
      profileid: p.id,
      accounting_systemid: FAKE_ACCOUNT_ID,
      customerid: p.client,
      organization: who?.org ?? "",
      fname: who?.fname ?? "",
      lname: who?.lname ?? "",
      create_date: "2024-12-01",
      frequency: p.frequency,
      numberRecurring: p.numberRecurring,
      occurrences_to_date: p.occurrences,
      disable: p.disable,
      send_email: true,
      auto_bill: p.id === 41001,
      currency_code: "USD",
      amount: m(totals.amountMinor),
      discount_total: m(0),
      discount_value: "0",
      due_offset_days: 30,
      language: "en",
      notes: "",
      terms: "",
      description: "",
      po_number: null,
      include_unbilled_time: false,
      vis_state: p.vis,
      updated: "2025-01-01 00:00:00",
      ...(p.next ? { next_issue_date: p.next } : {}),
      lines: totals.lines,
    };
  };
  const invoiceProfiles = [
    profile({
      id: 41001,
      client: 6101,
      frequency: "m",
      disable: false,
      vis: 0,
      next: "2027-01-01",
      numberRecurring: 0,
      occurrences: 5,
    }),
    profile({
      id: 41002,
      client: 6102,
      frequency: "2w",
      disable: true,
      vis: 0,
      next: null,
      numberRecurring: 12,
      occurrences: 3,
    }),
    profile({
      id: 41003,
      client: 6103,
      frequency: "y",
      disable: false,
      vis: 2,
      next: "2027-06-01",
      numberRecurring: 0,
      occurrences: 1,
    }),
  ];

  const expenseCategories = [
    { id: 5001, category: "Office Supplies", parentid: null, is_cogs: false },
    { id: 5002, category: "Travel", parentid: null, is_cogs: false },
    { id: 5003, category: "Meals and Entertainment", parentid: null, is_cogs: false },
    { id: 5004, category: "Cost of Goods Sold", parentid: null, is_cogs: true },
    { id: 5005, category: "Airfare", parentid: 5002, is_cogs: false },
    { id: 5006, category: "Hosting", parentid: null, is_cogs: false },
  ].map((c) => ({
    ...c,
    categoryid: c.id,
    is_editable: false,
    vis_state: 0,
    created_at: "2024-01-01 00:00:00",
    updated_at: "2024-01-01 00:00:00",
  }));
  const categoryOf = (id: number) => expenseCategories.find((c) => c.id === id);

  const expense = (e: {
    id: number;
    category: number | null;
    minor: number;
    date: string;
    vendor: string | null;
    code?: string;
    extra?: Record<string, unknown>;
    includeCategory?: boolean;
  }) => ({
    id: e.id,
    expenseid: e.id,
    accounting_systemid: FAKE_ACCOUNT_ID,
    categoryid: e.category,
    category:
      e.includeCategory === false || e.category === null ? undefined : categoryOf(e.category),
    staffid: 1,
    clientid: 0,
    projectid: 0,
    invoiceid: null,
    profileid: null,
    vendor: e.vendor,
    notes: e.vendor ? `${e.vendor} (fictional)` : null,
    date: e.date,
    amount: m(e.minor, e.code ?? "USD"),
    taxName1: null,
    taxPercent1: null,
    taxAmount1: null,
    taxName2: null,
    taxPercent2: null,
    taxAmount2: null,
    compounded_tax: false,
    markup_percent: "0",
    has_receipt: false,
    isduplicate: false,
    status: 0,
    bank_name: null,
    transactionid: null,
    account_name: null,
    accountid: null,
    vis_state: 0,
    updated: `${e.date} 08:00:00`,
    ...e.extra,
  });
  const expenses = [
    expense({
      id: 91001,
      category: 5001,
      minor: 4250,
      date: "2025-01-08",
      vendor: "Paper Supply Co",
      extra: {
        taxName1: "GST",
        taxPercent1: "5",
        taxAmount1: m(202),
        has_receipt: true,
        attachment: { id: 990, expenseid: 91001, jwt: RECEIPT_JWT, media_type: "application/pdf" },
      },
    }),
    expense({
      id: 91002,
      category: 5005,
      minor: 65000,
      date: "2025-02-11",
      vendor: "Example Air",
      extra: {
        taxName1: "GST",
        taxPercent1: "5",
        taxAmount1: m(2826),
        taxName2: "QST",
        taxPercent2: "9.975",
        taxAmount2: m(5638),
        has_receipt: true,
        attachment: { id: 991, expenseid: 91002, jwt: RECEIPT2_JWT, media_type: "application/pdf" },
      },
    }),
    expense({
      id: 91003,
      category: 5003,
      minor: 12000,
      code: "EUR",
      date: "2025-03-03",
      vendor: "Example Bistro",
    }),
    // Billable to a client with a markup, not yet invoiced.
    expense({
      id: 91004,
      category: 5002,
      minor: 20000,
      date: "2025-03-08",
      vendor: "Example Rail",
      extra: { clientid: 6101, markup_percent: "10", status: 1 },
    }),
    expense({
      id: 91005,
      category: 5004,
      minor: 30000,
      date: "2025-03-09",
      vendor: "Parts Wholesale",
    }),
    // Edge shape: no category, no vendor, no notes.
    expense({ id: 91006, category: null, minor: 1999, date: "2025-03-10", vendor: null }),
    // The category id only (include[]=category left out): it must still map to the imported category.
    expense({
      id: 91007,
      category: 5006,
      minor: 2500,
      date: "2025-04-01",
      vendor: "Cloud Host",
      includeCategory: false,
    }),
    // Matched to a bank transaction in FreshBooks.
    expense({
      id: 91008,
      category: 5001,
      minor: 8900,
      date: "2025-04-05",
      vendor: "Office Depot Example",
      extra: { bank_name: "Example Bank", account_name: "Chequing", transactionid: 88001 },
    }),
  ];

  const expenseProfiles = [
    {
      id: 92001,
      profileid: 92001,
      categoryid: 5006,
      vendor: "Cloud Host",
      amount: m(2500),
      frequency: "m",
      numberRecurring: 0,
      occurrences_to_date: 4,
      start_date: "2025-01-01",
      next_issue_date: "2027-01-01",
      disable: false,
      vis_state: 0,
    },
  ];

  const billVendors = [
    {
      vendorid: 2001,
      vendor_name: "Paper Supply Co",
      currency_code: "USD",
      primary_contact_email: "orders@example.com",
    },
    {
      vendorid: 2002,
      vendor_name: "Cloud Host",
      currency_code: "USD",
      primary_contact_email: "billing@example.net",
    },
    {
      vendorid: 2003,
      vendor_name: "Euro Parts GmbH",
      currency_code: "EUR",
      primary_contact_email: null,
    },
  ].map((v) => ({
    ...v,
    account_number: null,
    primary_contact_first_name: null,
    primary_contact_last_name: null,
    street: null,
    city: null,
    province: null,
    postal_code: null,
    country: null,
    phone: null,
    website: null,
    language: "en",
    is_1099: false,
    note: null,
    tax_defaults: [],
    outstanding_balance: [],
    overdue_balance: [],
    created_at: "2024-12-01 00:00:00",
    updated_at: "2024-12-01 00:00:00",
    vis_state: 0,
  }));

  const bill = (b: {
    id: number;
    vendor: number;
    number: string;
    date: string;
    due: string;
    code?: string;
    category: number;
    subtotal: number;
    tax?: { name: string; percent: string };
    paidMinor: number;
    status: string;
  }) => {
    const code = b.code ?? "USD";
    const taxMinor = b.tax ? Math.round((b.subtotal * Number(b.tax.percent)) / 100) : 0;
    const total = b.subtotal + taxMinor;
    return {
      id: b.id,
      bill_number: b.number,
      vendorid: b.vendor,
      issue_date: b.date,
      due_date: b.due,
      due_offset_days: 30,
      currency_code: code,
      language: "en",
      amount: m(b.subtotal, code),
      tax_amount: m(taxMinor, code),
      total_amount: m(total, code),
      paid: m(b.paidMinor, code),
      outstanding: m(total - b.paidMinor, code),
      status: b.status,
      overall_category: categoryOf(b.category)?.category ?? null,
      overall_description: null,
      attachment: null,
      bill_payments: [],
      created_at: `${b.date} 00:00:00`,
      updated_at: `${b.date} 00:00:00`,
      vis_state: 0,
      lines: [
        {
          id: b.id * 10 + 1,
          list_index: 1,
          categoryid: b.category,
          category: categoryOf(b.category),
          description: "Supplies (fictional)",
          quantity: "1",
          unit_cost: m(b.subtotal, code),
          amount: m(b.subtotal, code),
          total_amount: m(total, code),
          tax_name1: b.tax?.name ?? null,
          tax_percent1: b.tax?.percent ?? null,
          tax_amount1: b.tax ? m(taxMinor, code) : null,
          tax_name2: null,
          tax_percent2: null,
          tax_amount2: null,
        },
      ],
    };
  };
  const bills = [
    bill({
      id: 2101,
      vendor: 2001,
      number: "INV-A1",
      date: "2025-02-01",
      due: "2025-03-03",
      category: 5001,
      subtotal: 20000,
      tax: { name: "GST", percent: "5" },
      paidMinor: 21000,
      status: "paid",
    }),
    bill({
      id: 2102,
      vendor: 2002,
      number: "CH-200",
      date: "2025-03-01",
      due: "2025-03-31",
      category: 5006,
      subtotal: 30000,
      paidMinor: 10000,
      status: "partial",
    }),
    bill({
      id: 2103,
      vendor: 2003,
      number: "EP-77",
      date: "2025-03-15",
      due: "2025-04-14",
      code: "EUR",
      category: 5004,
      subtotal: 40000,
      paidMinor: 0,
      status: "overdue",
    }),
  ];
  const billPayments = [
    {
      id: 2201,
      billid: 2101,
      amount: m(21000),
      paid_date: "2025-02-10",
      payment_type: "Check",
      note: "",
      matched_with_expense: false,
      vis_state: 0,
    },
    {
      id: 2202,
      billid: 2102,
      amount: m(10000),
      paid_date: "2025-03-10",
      payment_type: "Bank Transfer",
      note: null,
      matched_with_expense: false,
      vis_state: 0,
    },
  ];

  const otherIncomes = [
    {
      incomeid: 1501,
      amount: m(52500),
      category_name: "online_sales",
      date: "2025-04-01",
      source: "Example Market",
      sourceid: null,
      payment_type: "Bank Transfer",
      note: "Marketplace payout",
      taxes: [{ amount: "25", name: "GST" }],
      userid: 1,
      vis_state: 0,
      created_at: "2025-04-01 00:00:00",
      updated_at: "2025-04-01 00:00:00",
    },
    {
      incomeid: 1502,
      amount: m(8000),
      category_name: "in_person_sales",
      date: "2025-04-15",
      source: "Craft fair",
      sourceid: null,
      payment_type: "Cash",
      note: null,
      taxes: [],
      userid: 1,
      vis_state: 0,
      created_at: "2025-04-15 00:00:00",
      updated_at: "2025-04-15 00:00:00",
    },
  ];

  const services = [
    { id: 1201, name: "Development", billable: true, vis_state: 0, rate: "150.00" },
    { id: 1202, name: "Design", billable: true, vis_state: 0, rate: "120.00" },
    { id: 1203, name: "Admin", billable: false, vis_state: 1, rate: null },
  ];
  const projects = [
    {
      id: 1101,
      title: "Website rebuild",
      description: "Fixed price project",
      client_id: 6101,
      project_type: "fixed_price",
      billing_method: "project_rate",
      fixed_price: "5000.00",
      rate: null,
      budget: 1440000,
      due_date: "2025-06-30",
      active: true,
      complete: false,
      internal: false,
      sample: false,
      logged_duration: 7200,
      created_at: "2025-01-02T10:00:00",
      updated_at: "2025-03-02T10:00:00",
      services: [{ id: 1201, name: "Development", business_id: FAKE_BUSINESS_ID }],
      group: { id: 801, pending_invitations: [], members: [] },
    },
    {
      id: 1102,
      title: "Support",
      description: null,
      client_id: 6102,
      project_type: "hourly_rate",
      billing_method: "business_rate",
      fixed_price: null,
      rate: "120.00",
      budget: null,
      due_date: null,
      active: true,
      complete: false,
      internal: false,
      sample: false,
      logged_duration: 5400,
      created_at: "2025-01-03T10:00:00",
      updated_at: "2025-01-03T10:00:00",
      services: [],
      group: null,
    },
    {
      id: 1103,
      title: "Internal admin (complete)",
      description: "",
      client_id: null,
      project_type: "hourly_rate",
      billing_method: null,
      fixed_price: null,
      rate: null,
      budget: null,
      due_date: null,
      active: true,
      complete: true,
      internal: true,
      sample: false,
      logged_duration: 0,
      created_at: "2025-01-04T10:00:00",
      updated_at: "2025-01-04T10:00:00",
      services: [],
      group: null,
    },
  ];
  const tasks = [
    {
      id: 1301,
      taskid: 1301,
      name: "Research",
      tname: "Research",
      description: "",
      billable: true,
      rate: m(9000),
      vis_state: 0,
    },
    {
      id: 1302,
      taskid: 1302,
      name: "Old task",
      tname: "Old task",
      description: "",
      billable: false,
      rate: m(0),
      vis_state: 1,
    },
  ];
  const timeEntry = (t: {
    id: number;
    started: string;
    duration: number;
    client: number | null;
    project: number | null;
    service: number | null;
    billable: boolean;
    billed: boolean;
    logged?: boolean;
  }) => ({
    id: t.id,
    identity_id: 4242,
    started_at: t.started,
    local_started_at: t.started.replace("Z", ""),
    created_at: t.started,
    duration: t.duration,
    client_id: t.client,
    project_id: t.project,
    service_id: t.service,
    task_id: null,
    note: `Work log ${t.id}`,
    billable: t.billable,
    billed: t.billed,
    internal: !t.billable,
    is_logged: t.logged ?? true,
    active: true,
    timer: t.logged === false ? { id: 9100 + t.id, is_running: true } : null,
    retainer_id: null,
    pending_client: null,
    pending_project: null,
    pending_task: null,
  });
  const timeEntries = [
    timeEntry({
      id: 7001,
      started: "2025-03-20T14:00:00Z",
      duration: 5400,
      client: 6101,
      project: 1101,
      service: 1201,
      billable: true,
      billed: true,
    }),
    timeEntry({
      id: 7002,
      started: "2025-03-21T14:00:00Z",
      duration: 5400,
      client: 6101,
      project: 1101,
      service: 1201,
      billable: true,
      billed: true,
    }),
    timeEntry({
      id: 7003,
      started: "2025-04-02T15:00:00Z",
      duration: 5400,
      client: 6102,
      project: 1102,
      service: 1202,
      billable: true,
      billed: false,
    }),
    timeEntry({
      id: 7004,
      started: "2025-04-03T15:00:00Z",
      duration: 1800,
      client: null,
      project: 1103,
      service: null,
      billable: false,
      billed: false,
    }),
    timeEntry({
      id: 7005,
      started: "2025-04-04T15:00:00Z",
      duration: 0,
      client: 6102,
      project: 1102,
      service: 1202,
      billable: true,
      billed: false,
      logged: false,
    }),
  ];

  const usersMe = {
    response: {
      id: 4242,
      identity_id: 4242,
      identity_uuid: "uuid-identity-4242",
      first_name: "Jane",
      last_name: "Doe",
      email: "jane@example.com",
      language: "en",
      setup_complete: true,
      timezone: "America/Toronto",
      roles: [{ id: 1, role: "admin", systemid: 1, accountid: FAKE_ACCOUNT_ID }],
      business_memberships: [
        {
          id: 1,
          role: "owner",
          unacknowledged_change: false,
          fasttrack_token: "SHOULD-NOT-BE-STORED",
          business: {
            id: FAKE_BUSINESS_ID,
            business_uuid: FAKE_BUSINESS_UUID,
            name: "Acme Inc.",
            account_id: FAKE_ACCOUNT_ID,
            date_format: "mm/dd/yyyy",
            timezone: "America/Toronto",
            base_currency_code: "USD",
            address: {
              street: "1 Example Street",
              city: "Springfield",
              province: "Ontario",
              country: "Canada",
              postal_code: "A1A 1A1",
            },
            phone_number: { phone_number: "555-0100" },
            business_clients: [],
          },
        },
      ],
    },
  };

  // Deleted in FreshBooks (vis_state 1): kept for their history, never in the books.
  const deleted = {
    clients: [client(6112, { vis_state: 1, organization: "Deleted Client Co" })],
    invoices: [
      invoice({
        id: 73014,
        number: "FB-0014",
        client: 6102,
        date: "2025-04-05",
        due: "2025-05-05",
        lines: [{ name: "Deleted work", unit: "999.00", tax1: GST }],
        v3: "sent",
        status: 2,
        vis: 1,
      }),
    ],
    payments: [
      payment({
        id: 81011,
        invoice: 73002,
        client: 6102,
        minor: 5000,
        date: "2025-02-01",
        type: "Check",
        extra: { vis_state: 1 },
      }),
    ],
    expenses: [
      expense({
        id: 91009,
        category: 5001,
        minor: 99900,
        date: "2025-04-06",
        vendor: "Deleted Vendor",
        extra: { vis_state: 1 },
      }),
    ],
    creditNotes: [
      {
        ...creditNote({
          id: 95004,
          client: 6103,
          number: "CR-0004",
          type: "goodwill",
          minor: 99900,
          paidMinor: 0,
          date: "2025-04-07",
        }),
        vis_state: 1,
      },
    ],
    bills: [
      {
        ...bill({
          id: 2104,
          vendor: 2001,
          number: "DEL-1",
          date: "2025-04-08",
          due: "2025-05-08",
          category: 5001,
          subtotal: 99900,
          paidMinor: 0,
          status: "unpaid",
        }),
        vis_state: 1,
      },
    ],
    billPayments: [
      {
        id: 2203,
        billid: 2102,
        amount: m(5000),
        paid_date: "2025-03-20",
        payment_type: "Cash",
        note: null,
        matched_with_expense: false,
        vis_state: 1,
      },
    ],
    otherIncomes: [{ ...otherIncomes[1], incomeid: 1503, amount: m(99900), vis_state: 1 }],
    estimates: [
      {
        ...estimate({
          id: 31007,
          number: "EST-007",
          client: 6102,
          date: "2025-01-07",
          status: 2,
          ui: "sent",
          lines: [{ name: "Deleted", unit: "999.00" }],
        }),
        vis_state: 1,
      },
    ],
  };

  // Chart of accounts (https://www.freshbooks.com/api/chart-of-accounts), keyed by UUID. Cash and
  // Equipment exist in Freshbos' starter chart (by number, then by name); Depreciation doesn't.
  const ledgerAccounts = [
    {
      account_uuid: "acct-uuid-cash",
      account_name: "Cash",
      account_number: "1000",
      account_type: "asset",
      account_sub_type: "cash",
      balance: "0.00",
      currency_code: "USD",
      state: "active",
      sub_accounts: [],
    },
    {
      account_uuid: "acct-uuid-equipment",
      account_name: "Equipment",
      account_number: "1550",
      account_type: "asset",
      balance: "0.00",
      currency_code: "USD",
      state: "active",
      sub_accounts: [],
    },
    {
      account_uuid: "acct-uuid-equity",
      account_name: "Owner's Equity",
      account_number: "3000",
      account_type: "equity",
      balance: "0.00",
      currency_code: "USD",
      state: "active",
      sub_accounts: [
        {
          account_uuid: "acct-uuid-contributions",
          account_name: "Capital Contributions",
          account_number: "3010",
          parent_account_uuid: "acct-uuid-equity",
          state: "active",
        },
      ],
    },
    {
      account_uuid: "acct-uuid-depreciation",
      account_name: "Depreciation Expense",
      account_number: "6150",
      account_type: "expense",
      balance: "0.00",
      currency_code: "USD",
      state: "active",
      sub_accounts: [],
    },
  ];

  // Manual journal entries (https://www.freshbooks.com/api/journal-entries).
  const jeLine = (id: string, entry: string, account: string, minor: number, type: string) => ({
    id,
    accountId: account,
    amount: m(minor),
    type,
    manualJournalEntryId: entry,
  });
  const manualJournalEntries = [
    {
      id: "je-uuid-0001",
      userEnteredDate: { year: 2025, month: 6, day: 30 },
      name: "Depreciation",
      journalEntryNumber: "JE-1",
      description: "Equipment depreciation (fictional)",
      details: [
        jeLine("jel-1", "je-uuid-0001", "acct-uuid-depreciation", 12000, "TYPE_DEBIT"),
        jeLine("jel-2", "je-uuid-0001", "acct-uuid-equipment", 12000, "TYPE_CREDIT"),
      ],
    },
    {
      id: "je-uuid-0002",
      userEnteredDate: { year: 2025, month: 7, day: 1 },
      name: "Owner contribution",
      journalEntryNumber: "JE-2",
      description: "",
      details: [
        jeLine("jel-3", "je-uuid-0002", "acct-uuid-cash", 50000, "TYPE_DEBIT"),
        jeLine("jel-4", "je-uuid-0002", "acct-uuid-contributions", 50000, "TYPE_CREDIT"),
      ],
    },
  ];

  // Team members (https://www.freshbooks.com/api/team-members): the owner (who runs the import),
  // an active employee and a former manager.
  const teamMember = (uuid: string, extra: Record<string, unknown>) => ({
    uuid,
    first_name: "",
    middle_name: null,
    last_name: "",
    email: "",
    job_title: null,
    street_1: null,
    street_2: null,
    city: null,
    province: null,
    country: null,
    postal_code: null,
    phone_number: null,
    business_id: FAKE_BUSINESS_ID,
    business_role_name: "business_employee",
    active: true,
    identity_id: null,
    invitation_date_accepted: "2025-01-02T00:00:00Z",
    created_at: "2025-01-02T00:00:00Z",
    updated_at: "2025-01-02T00:00:00Z",
    ...extra,
  });
  const teamMembers = [
    teamMember("tm-uuid-owner", {
      first_name: "Jane",
      last_name: "Doe",
      email: "jane@example.com",
      business_role_name: "owner",
      identity_id: 4242,
    }),
    teamMember("tm-uuid-pat", {
      first_name: "Pat",
      last_name: "Example",
      email: "pat@example.com",
      job_title: "Designer",
      identity_id: 5151,
    }),
    teamMember("tm-uuid-lee", {
      first_name: "Lee",
      last_name: "Example",
      email: "lee@example.com",
      business_role_name: "business_manager",
      active: false,
    }),
  ];

  return {
    deleted,
    ledgerAccounts,
    manualJournalEntries,
    teamMembers,
    usersMe,
    taxes,
    items,
    clients,
    invoices,
    payments,
    creditNotes,
    estimates,
    invoiceProfiles,
    expenseCategories,
    expenses,
    expenseProfiles,
    billVendors,
    bills,
    billPayments,
    otherIncomes,
    services,
    projects,
    tasks,
    timeEntries,
  };
}

export type FreshBooksFixtures = ReturnType<typeof freshBooksFixtures>;

/** Builds the fake API. `fetch` can stand in for the global fetch. */
export function createFakeFreshBooks(options: FakeFreshBooksOptions = {}) {
  const clientId = options.clientId ?? "mock-client-id";
  const clientSecret = options.clientSecret ?? "mock-client-secret";
  const perPage = options.perPage ?? 3;
  const data = freshBooksFixtures();
  const calls: FakeCall[] = [];
  const state = {
    codes: new Set<string>(),
    accessTokens: new Set<string>(),
    refreshTokens: new Set<string>(),
    rateLimitOnce: new Set(options.rateLimitOnce ?? []),
    failTimes: new Map(Object.entries(options.failTimes ?? {})),
    expireTokenOn: options.expireTokenOn ?? null,
    firstAccessToken: null as string | null,
    issued: 0,
    refreshed: 0,
    data,
  };

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });

  const issueTokens = () => {
    state.issued += 1;
    const access = `fake-access-${state.issued}-${crypto.randomUUID()}`;
    const refresh = `fake-refresh-${state.issued}-${crypto.randomUUID()}`;
    state.accessTokens.add(access);
    state.refreshTokens.add(refresh);
    if (!state.firstAccessToken) state.firstAccessToken = access;
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: 43200,
      scope: "user:profile:read",
      created_at: Math.floor(Date.now() / 1000),
    };
  };

  /**
   * A list, with its deleted records when the options ask for them. `search[vis_state]=1` lists
   * only the deleted records, as FreshBooks does (https://www.freshbooks.com/api/active_deleted).
   */
  const all = (key: keyof FreshBooksFixtures["deleted"], url: URL): unknown[] =>
    url.searchParams.get("search[vis_state]") === "1"
      ? (data.deleted[key] as unknown[])
      : [
          ...(data[key] as unknown[]),
          ...(options.includeDeleted ? (data.deleted[key] as unknown[]) : []),
        ];

  /**
   * Deletes a record in "FreshBooks": it leaves its list and is only listed with
   * `search[vis_state]=1` from then on. Returns the deleted copy.
   */
  const deleteRecord = (key: keyof FreshBooksFixtures["deleted"], id: number | string) => {
    const list = data[key] as Array<Record<string, unknown>>;
    const index = list.findIndex((r) => String(r.id ?? r.incomeid ?? r.creditid) === String(id));
    if (index < 0) throw new Error(`No ${key} ${id} in the fake FreshBooks`);
    const [record] = list.splice(index, 1);
    const deleted = { ...record, vis_state: 1 };
    (data.deleted[key] as unknown[]).push(deleted);
    return deleted;
  };

  /** Accounting-style list: `response.result.<key>` with page/pages. */
  const accountingList = (key: string, items: unknown[], page: number) => {
    const pages = Math.max(1, Math.ceil(items.length / perPage));
    return json({
      response: {
        result: {
          [key]: items.slice((page - 1) * perPage, page * perPage),
          page,
          pages,
          per_page: perPage,
          total: items.length,
        },
      },
    });
  };
  /** Projects/time tracking/comments style list: top-level `<key>` with `meta`. */
  const metaList = (key: string, items: unknown[], page: number) => {
    const pages = Math.max(1, Math.ceil(items.length / perPage));
    return json({
      [key]: items.slice((page - 1) * perPage, page * perPage),
      meta: { page, pages, per_page: perPage, total: items.length },
    });
  };

  async function handle(method: string, url: URL, headers: Headers, rawBody: string | null) {
    let body: Record<string, unknown> | null = null;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        body = Object.fromEntries(new URLSearchParams(rawBody));
      }
    }
    calls.push({ method, url, auth: headers.get("authorization"), body });
    const path = url.pathname;

    if (path === "/oauth/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      if (url.searchParams.get("client_id") !== clientId || !/^https?:\/\//.test(redirectUri))
        return new Response("Unknown client_id or bad redirect_uri.", { status: 400 });
      const code = `fake-code-${crypto.randomUUID()}`;
      state.codes.add(code);
      const allow = new URL(redirectUri);
      allow.searchParams.set("code", code);
      allow.searchParams.set("state", url.searchParams.get("state") ?? "");
      return new Response(
        `<!doctype html><title>Mock FreshBooks</title><h1>Mock FreshBooks</h1><p>Let this app read your (fictional) FreshBooks data?</p><p><a id="authorize" href="${allow.toString().replaceAll("&", "&amp;")}">Authorize</a></p>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }

    if (path === "/auth/oauth/token" && method === "POST") {
      if (body?.client_id !== clientId || body?.client_secret !== clientSecret)
        return json({ error: "invalid_client" }, 401);
      if (body.grant_type === "authorization_code" && state.codes.delete(String(body.code)))
        return json(issueTokens());
      if (
        body.grant_type === "refresh_token" &&
        state.refreshTokens.delete(String(body.refresh_token))
      ) {
        state.refreshed += 1;
        return json(issueTokens());
      }
      return json({ error: "invalid_grant" }, 400);
    }

    const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const resource = resourceOf(path);
    if (state.expireTokenOn && resource === state.expireTokenOn && state.firstAccessToken) {
      state.accessTokens.delete(state.firstAccessToken);
      state.expireTokenOn = null;
    }
    if (!state.accessTokens.has(token)) return json({ error: "unauthenticated" }, 401);

    if (path.endsWith(`/service/uploads/attachments/${RECEIPT_JWT}`))
      return new Response(FAKE_PDF, { headers: { "Content-Type": "application/pdf" } });
    if (path.endsWith(`/service/uploads/attachments/${RECEIPT2_JWT}`))
      return new Response(FAKE_PDF, { headers: { "Content-Type": "application/pdf" } });
    if (path.endsWith(`/service/uploads/images/${LOGO_JWT}`))
      return new Response(FAKE_PNG, { headers: { "Content-Type": "image/png" } });
    if (path.includes("/service/uploads/")) return json({ error: "not found" }, 404);

    if (path === "/auth/api/v1/users/me") return json(data.usersMe);

    const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
    const key = `${resource}:${page}`;
    if (state.rateLimitOnce.delete(key))
      return json({ error: "Too Many Requests" }, 429, {
        "Retry-After": String(options.retryAfterSeconds ?? 2),
      });
    const failures = state.failTimes.get(key) ?? 0;
    if (failures > 0) {
      state.failTimes.set(key, failures - 1);
      return json({ error: "Service Unavailable" }, 503);
    }

    const acct = `/accounting/account/${FAKE_ACCOUNT_ID}`;
    const biz = (prefix: string) => `/${prefix}/business/${FAKE_BUSINESS_ID}`;
    switch (path) {
      case `${acct}/users/clients`:
        return accountingList("clients", all("clients", url), page);
      case `${acct}/invoices/invoices`:
        return accountingList("invoices", all("invoices", url), page);
      case `${acct}/estimates/estimates`:
        return accountingList("estimates", all("estimates", url), page);
      case `${acct}/payments/payments`:
        return accountingList("payments", all("payments", url), page);
      case `${acct}/expenses/expenses`:
        return accountingList("expenses", all("expenses", url), page);
      case `${acct}/expense_profiles/expense_profiles`:
        return accountingList("expense_profiles", data.expenseProfiles, page);
      case `${acct}/expenses/categories`:
        return accountingList("categories", data.expenseCategories, page);
      case `${acct}/items/items`:
        return accountingList("items", data.items, page);
      case `${acct}/taxes/taxes`:
        return accountingList("taxes", data.taxes, page);
      case `${acct}/projects/tasks`:
        return accountingList("tasks", data.tasks, page);
      case `${acct}/bills/bills`:
        return accountingList("bills", all("bills", url), page);
      case `${acct}/bill_payments/bill_payments`:
        return accountingList("bill_payments", all("billPayments", url), page);
      case `${acct}/bill_vendors/bill_vendors`:
        return accountingList("bill_vendors", data.billVendors, page);
      case `${acct}/credit_notes/credit_notes`:
        return accountingList("credit_notes", all("creditNotes", url), page);
      case `${acct}/other_incomes/other_incomes`:
        return accountingList("other_income", all("otherIncomes", url), page);
      case `${acct}/invoice_profiles/invoice_profiles`:
        return accountingList("invoice_profiles", data.invoiceProfiles, page);
      case `${biz("projects")}/projects`:
        return metaList("projects", data.projects, page);
      case `${biz("comments")}/services`:
        return metaList(
          "services",
          data.services.map(({ rate: _rate, ...s }) => ({ ...s, business_id: FAKE_BUSINESS_ID })),
          page,
        );
      case `${biz("timetracking")}/time_entries`:
        return metaList("time_entries", data.timeEntries, page);
      case `/events/account/${FAKE_ACCOUNT_ID}/events/callbacks`:
        return accountingList("callbacks", [], page);
    }
    if (path === `/accounting/businesses/${FAKE_BUSINESS_UUID}/reports/chart_of_accounts`) {
      if (url.searchParams.get("use_ledger_entries") !== "true")
        return json({ errors: [{ message: "use_ledger_entries is required" }] }, 400);
      return json({ response: { result: { journal_entry_accounts: data.ledgerAccounts } } });
    }
    if (path === `/accounting/businesses/${FAKE_BUSINESS_UUID}/journal_entries`) {
      if (headers.get("x-api-version") !== "2023-09-25")
        return json({ message: "x-api-version is required" }, 400);
      const number = Math.max(1, Number(url.searchParams.get("page_number") ?? 1) || 1);
      const size = Math.max(1, Number(url.searchParams.get("page_size") ?? 30) || 30);
      const items = data.manualJournalEntries.slice((number - 1) * perPage, number * perPage);
      return json({
        manualJournalEntries: items,
        page: {
          number,
          size: Math.min(size, perPage),
          pages: Math.max(1, Math.ceil(data.manualJournalEntries.length / perPage)),
          total: data.manualJournalEntries.length,
        },
      });
    }
    if (path === `/auth/api/v1/businesses/${FAKE_BUSINESS_ID}/team_members`) {
      const items = data.teamMembers.slice((page - 1) * perPage, page * perPage);
      // No page count: FreshBooks gives page, per_page and total only.
      return json({
        response: items,
        meta: { page, per_page: perPage, total: data.teamMembers.length },
      });
    }
    const rate = path.match(/\/comments\/business\/\d+\/service\/(\d+)\/rate$/);
    if (rate) {
      const service = data.services.find((s) => String(s.id) === rate[1]);
      if (!service?.rate) return json({ error: "not found" }, 404);
      return json({
        service_rate: { rate: service.rate, business_id: FAKE_BUSINESS_ID, service_id: service.id },
      });
    }
    const options_ = path.match(/\/payments\/account\/[^/]+\/invoice\/(\d+)\/payment_options$/);
    if (options_) {
      if (options_[1] !== "73005") return json({ error: "not found" }, 404);
      return json({
        payment_options: {
          entity_id: options_[1],
          entity_type: "invoice",
          gateway_name: "stripe",
          has_credit_card: true,
          has_ach_transfer: false,
          has_paypal_smart_checkout: false,
          has_bacs_debit: false,
          has_sepa_debit: false,
          has_acss_debit: false,
        },
      });
    }
    if (path.includes("/reports/accounting/"))
      return json({ response: { result: { report: {} } } });
    // Journal entry accounts/details and anything else this business doesn't have.
    return json({ response: { errors: [{ message: "Not Found", errno: 1012 }] } }, 404);
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const headers = new Headers(init?.headers ?? request?.headers);
    const method = init?.method ?? request?.method ?? "GET";
    const rawBody =
      init?.body !== undefined && init?.body !== null
        ? String(init.body)
        : request
          ? await request.text()
          : null;
    return handle(method, url, headers, rawBody || null);
  };

  return { fetch, calls, state, data, deleteRecord };
}

/** The resource a request is for (`clients`, `invoices`, `time_entries`, ...), for failure injection. */
function resourceOf(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.at(-1) ?? "";
}
