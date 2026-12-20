#!/usr/bin/env node
/**
 * Fills a throwaway local Freshbos database with a LARGE amount of fictional data, to measure and
 * keep Freshbos fast at the size of a busy small business after several years, or a big FreshBooks
 * import. See CONTRIBUTING.md, "Performance at scale".
 *
 *   pnpm run seed:scale                          # into .scale-db (git-ignored), default sizes
 *   pnpm run seed:scale -- --dir /tmp/fb-scale --scale 0.1
 *
 * How it works (fast: about a minute for the default sizes):
 *  1. Starts `cf dev` on a spare port with FRESHBOS_PERSIST_DIR=<dir>, runs first-run setup and
 *     creates one of each record through the public API (so every row has the shape the app writes).
 *  2. Stops the server and copies those template rows straight into the Durable Object's SQLite
 *     file, with new ids, clients, dates (spread over the last six years) and amounts.
 *
 * Then measure it with `pnpm run bench:scale` (scripts/bench-scale.mjs), or browse it:
 *   FRESHBOS_PERSIST_DIR=.scale-db pnpm run dev -- --port 5299
 *
 * It refuses to run on a directory that already holds a database. Everything is made up; emails use
 * the reserved example.com domain.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const dir = resolve(flag("dir", ".scale-db"));
const scale = Number(flag("scale", "1"));
const port = Number(flag("port", "5298"));
const base = `http://localhost:${port}`;
const ownerEmail = "owner@example.com";
const password = "scale-test-password";

/** Default sizes (×scale). */
const SIZES = {
  clients: 500,
  invoices: 20_000,
  payments: 40_000,
  expenses: 30_000,
  timeEntries: 50_000,
  bankTransactions: 10_000,
  bills: 2_000,
  estimates: 2_000,
  projects: 200,
  recurringProfiles: 100,
  creditNotes: 2_000,
};
const N = Object.fromEntries(
  Object.entries(SIZES).map(([k, v]) => [k, Math.max(1, Math.round(v * scale))]),
);
const YEARS = 6;

export function doDatabaseFile(persistDir) {
  const doDir = join(persistDir, "v3", "do", "freshbos-FreshbosDatabaseDO");
  if (!existsSync(doDir)) return null;
  const file = readdirSync(doDir).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  return file ? join(doDir, file) : null;
}

/** Starts `cf dev` against `persistDir` on `port`; resolves once the API answers. */
export async function startServer(persistDir, serverPort, log = () => {}) {
  const child = spawn(
    "pnpm",
    ["exec", "cf", "dev", "--", "--port", String(serverPort), "--strictPort"],
    {
      env: {
        ...process.env,
        FRESHBOS_PERSIST_DIR: persistDir,
        FRESHBOS_INSPECTOR_PORT: "off",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const stop = () =>
    new Promise((done) => {
      if (child.exitCode !== null) return done();
      child.once("exit", () => done());
      try {
        // The whole process group: cf dev starts vite and workerd under it.
        if (child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  for (let i = 0; i < 180; i += 1) {
    if (child.exitCode !== null) throw new Error(`cf dev exited:\n${output.slice(-3000)}`);
    try {
      const res = await fetch(`http://localhost:${serverPort}/api/setup/status`);
      if (res.ok) {
        log(`server up on :${serverPort}`);
        return { stop, output: () => output };
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  await stop();
  throw new Error(`cf dev did not start:\n${output.slice(-3000)}`);
}

/** A tiny cookie-keeping client for the public API. */
export function apiClient(baseUrl) {
  const origin = new URL(baseUrl).origin;
  let cookie = "";
  async function api(method, path, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(method !== "GET" ? { Origin: origin } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const pair = c.split(";")[0];
      if (pair.startsWith("freshbos_session=")) cookie = pair.endsWith("=") ? "" : pair;
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    if (res.status >= 400)
      throw new Error(`${method} ${path} failed with ${res.status}: ${text.slice(0, 500)}`);
    return json;
  }
  return {
    api,
    create: async (resource, body) => (await api("POST", `/api/resources/${resource}`, body)).data,
  };
}

async function createTemplates() {
  const { api, create } = apiClient(base);
  await api("POST", "/api/setup", {
    business: {
      name: "Acme Scale Co.",
      country: "US",
      currency: "USD",
      timezone: "UTC",
      locale: "en-US",
      email: "hello@example.com",
    },
    owner: { firstName: "Jane", lastName: "Doe", email: ownerEmail, password },
  });
  const tax = await create("taxes", { name: "Sales Tax", amount: "8.5" });
  const item = await create("items", { name: "Consulting", unitCost: 120, tax1: tax.sourceId });
  const services = [
    await create("services", { name: "Design", rate: 120 }),
    await create("services", { name: "Development", rate: 140 }),
    await create("services", { name: "Meetings", rate: 100 }),
  ];
  const client = await create("clients", {
    organization: "Template Client",
    firstName: "Sam",
    lastName: "Example",
    email: "client-0@example.com",
    street: "1 Example Road",
    city: "Springfield",
    country: "United States",
  });
  const invoice = await create("invoices", {
    clientSourceId: client.sourceId,
    createDate: "2026-01-05",
    dueDate: "2026-02-04",
    status: "sent",
    lines: [
      {
        name: "Consulting",
        qty: 3,
        unitCost: 120,
        itemSourceId: item.sourceId,
        taxName1: "Sales Tax",
        taxPercent1: 8.5,
      },
      { name: "Hosting", qty: 1, unitCost: 250 },
    ],
    notes: "Thank you for your business!",
  });
  const payment = await create("payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 100,
    date: "2026-01-10",
    type: "Bank Transfer",
  });
  const estimate = await create("estimates", {
    clientSourceId: client.sourceId,
    createDate: "2026-01-02",
    status: "sent",
    lines: [{ name: "Consulting", qty: 10, unitCost: 120 }],
  });
  const categories = (await api("GET", "/api/resources/expenseCategories")).data;
  const expense = await create("expenses", {
    categorySourceId: categories[0].sourceId,
    vendor: "Paper & Co.",
    amount: 64.25,
    date: "2026-01-07",
  });
  const project = await create("projects", {
    title: "Template project",
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 130,
  });
  const timeEntry = await create("timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    serviceSourceId: services[0].sourceId,
    note: "Design work",
    duration: 7200,
    billable: true,
    billed: false,
    isLogged: true,
    startedAt: "2026-01-06T12:00:00",
  });
  const vendor = await create("billVendors", {
    name: "Template Vendor",
    email: "vendor@example.com",
  });
  const bill = await create("bills", {
    vendorSourceId: vendor.sourceId,
    billNumber: "B-0",
    issueDate: "2026-01-03",
    dueDate: "2026-02-02",
    lines: [{ description: "Supplies", amount: 300, categorySourceId: categories[0].sourceId }],
  });
  const billPayment = await create("billPayments", {
    billSourceId: bill.sourceId,
    amount: 100,
    date: "2026-01-12",
    type: "Check",
  });
  const bank = await create("bankConnections", {
    institutionName: "Example Bank",
    accountName: "Operating",
    accountMask: "0000",
  });
  await api("POST", "/api/banking/import-statement", {
    connectionSourceId: bank.sourceId,
    format: "csv",
    content: "Date,Description,Amount\n2026-01-08,Coffee Example,-4.50\n",
  }).catch((err) => console.warn(`  (bank statement template skipped: ${err.message})`));
  const recurring = await create("recurringProfiles", {
    clientSourceId: client.sourceId,
    createDate: "2026-01-01",
    frequency: "m",
    lines: [{ name: "Retainer", qty: 1, unitCost: 500 }],
  }).catch((err) => {
    console.warn(`  (recurring template skipped: ${err.message})`);
    return null;
  });
  return {
    client,
    invoice,
    payment,
    estimate,
    expense,
    categories,
    project,
    timeEntry,
    services,
    vendor,
    bill,
    billPayment,
    bank,
    recurring,
  };
}

// ---- Phase 2: bulk copies straight into SQLite ----

let seed = 42;
const rand = () => {
  // Deterministic, so runs are comparable.
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const money = (n) => (Math.round(n * 100) / 100).toFixed(2);
const today = new Date();
const todayIso = today.toISOString().slice(0, 10);
function isoDaysAgo(days) {
  const d = new Date(today);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** A date in the last YEARS years, the i-th of n spread evenly (oldest first) with jitter. */
const spreadDate = (i, n) =>
  isoDaysAgo(Math.max(0, Math.floor(((n - i) / n) * YEARS * 365 + rand() * 5 - 2)));

const ORGS = ["Acme", "Globex", "Initech", "Umbrella", "Northwind", "Hooli", "Vandelay", "Stark"];
const KINDS = ["Labs", "Studio", "Cycles", "Bakery", "Health", "Logistics", "Media", "Tea Co."];
const VENDORS = [
  "Paper & Co.",
  "CloudNine Hosting",
  "Example Fiber",
  "Skyway Airlines",
  "Pixel Ads",
];

function fillDatabase(file, t) {
  const require = createRequire(import.meta.url);
  const Database = require("better-sqlite3");
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  const one = (table, sourceId) =>
    db.prepare(`SELECT * FROM ${table} WHERE source_id = ?`).get(sourceId);
  const many = (table, col, value) =>
    db.prepare(`SELECT * FROM ${table} WHERE ${col} = ?`).all(value);
  const inserters = new Map();
  /** Inserts a copy of `row` with `changes` (by column name); raw_json keys with the same names follow. */
  function copy(table, row, changes) {
    const next = { ...row, ...changes };
    delete next.id;
    if (typeof next.raw_json === "string") {
      try {
        const raw = JSON.parse(next.raw_json);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          for (const [col, value] of Object.entries(changes)) {
            const camel = col.replaceAll(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
            for (const k of [col, camel]) {
              if (!(k in raw)) continue;
              const cur = raw[k];
              // FreshBooks-style money objects: { amount: "1.00", code: "USD" }.
              if (cur && typeof cur === "object" && !Array.isArray(cur) && "amount" in cur)
                raw[k] = { ...cur, amount: value };
              else raw[k] = value;
            }
          }
          if ("id" in raw) raw.id = next.source_id;
          next.raw_json = JSON.stringify(raw);
        }
      } catch {
        // leave it
      }
    }
    const cols = Object.keys(next);
    const key = `${table}:${cols.join(",")}`;
    let stmt = inserters.get(key);
    if (!stmt) {
      stmt = db.prepare(
        `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map((c) => `@${c}`).join(",")})`,
      );
      inserters.set(key, stmt);
    }
    stmt.run(next);
  }

  const started = Date.now();
  const step = (label, count) =>
    console.log(
      `  ${label.padEnd(20)} ${String(count).padStart(7)}  (${((Date.now() - started) / 1000).toFixed(1)}s)`,
    );

  db.transaction(() => {
    // Clients
    const clientRow = one("clients", t.client.sourceId);
    const clientIds = [t.client.sourceId];
    for (let i = 1; i < N.clients; i += 1) {
      const sid = `scale-client-${i}`;
      clientIds.push(sid);
      copy("clients", clientRow, {
        source_id: sid,
        organization: `${pick(ORGS)} ${pick(KINDS)} ${i}`,
        first_name: `Client${i}`,
        last_name: "Example",
        email: `client-${i}@example.com`,
        signup_date: spreadDate(i, N.clients),
        updated_at: new Date(Date.now() - i * 60_000).toISOString(),
      });
    }
    step("clients", clientIds.length);

    // Projects
    const projectRow = one("projects", t.project.sourceId);
    const projectIds = [t.project.sourceId];
    for (let i = 1; i < N.projects; i += 1) {
      const sid = `scale-project-${i}`;
      projectIds.push(sid);
      copy("projects", projectRow, {
        source_id: sid,
        title: `Project ${i}`,
        client_source_id: clientIds[i % clientIds.length],
      });
    }
    step("projects", projectIds.length);

    // Invoices, their lines and payments: ~70% paid in full, 10% partly paid, 15% sent, 5% draft.
    const invoiceRow = one("invoices", t.invoice.sourceId);
    const lineRows = many("invoice_lines", "invoice_source_id", t.invoice.sourceId);
    const paymentRow = one("payments", t.payment.sourceId);
    let paymentCount = 1;
    const paymentsPerInvoice = Math.max(1, Math.round(N.payments / N.invoices));
    for (let i = 1; i < N.invoices; i += 1) {
      const sid = `scale-inv-${i}`;
      const clientId = clientIds[Math.floor(rand() * clientIds.length)];
      const createDate = spreadDate(i, N.invoices);
      const qty = 1 + Math.floor(rand() * 20);
      const rate = 50 + Math.floor(rand() * 150);
      const hosting = 100 + Math.floor(rand() * 400);
      const sub1 = qty * rate;
      const tax1 = Math.round(sub1 * 8.5) / 100;
      const total = sub1 + tax1 + hosting;
      const r = rand();
      const state = r < 0.7 ? "paid" : r < 0.8 ? "partial" : r < 0.95 ? "sent" : "draft";
      const paid =
        state === "paid" ? total : state === "partial" ? Math.round(total * 50) / 100 : 0;
      const overdue = state !== "draft" && state !== "paid" && addDays(createDate, 30) < todayIso;
      const status = overdue ? "overdue" : state;
      copy("invoices", invoiceRow, {
        source_id: sid,
        client_source_id: clientId,
        invoice_number: String(100000 + i),
        status,
        v3_status: status,
        display_status: state === "draft" ? "draft" : state === "paid" ? "paid" : "sent",
        payment_status: state === "paid" ? "paid" : state === "partial" ? "partial" : "unpaid",
        amount: money(total),
        paid_amount: money(paid),
        net_paid_amount: money(paid),
        outstanding: money(total - paid),
        create_date: createDate,
        due_date: addDays(createDate, 30),
        date_paid: state === "paid" ? addDays(createDate, 12) : null,
        updated_at: `${createDate}T12:00:00.000Z`,
      });
      lineRows.forEach((line, idx) => {
        copy("invoice_lines", line, {
          invoice_source_id: sid,
          source_id: `${sid}-l${idx}`,
          quantity: idx === 0 ? String(qty) : "1",
          unit_cost_amount: money(idx === 0 ? rate : hosting),
          amount: money(idx === 0 ? sub1 : hosting),
          tax_amount_1: idx === 0 ? money(tax1) : line.tax_amount_1,
        });
      });
      if (paid > 0) {
        const parts = state === "paid" ? paymentsPerInvoice + (rand() < 0.5 ? 1 : 0) : 1;
        let left = paid;
        for (let p = 0; p < parts && paymentCount < N.payments; p += 1) {
          const amt = p === parts - 1 ? left : Math.round((paid / parts) * 100) / 100;
          left = Math.round((left - amt) * 100) / 100;
          copy("payments", paymentRow, {
            source_id: `scale-pay-${i}-${p}`,
            invoice_source_id: sid,
            client_source_id: clientId,
            amount: money(amt),
            date: clampToday(addDays(createDate, 5 + p * 7)),
            type: p % 2 ? "Credit Card" : "Bank Transfer",
            updated_at: `${createDate}T12:00:00.000Z`,
          });
          paymentCount += 1;
        }
      }
    }
    step("invoices", N.invoices);
    step("payments", paymentCount);

    // Online payments (a gateway order for each card payment), and the emails sent for each invoice.
    const insertOrder = db.prepare(
      `INSERT INTO online_payment_orders (source_id, payment_source_id, invoice_source_id, client_source_id,
         gateway, charge_id, transaction_date, status, amount, fee_amount, net_amount, currency_code, raw_json)
       VALUES (?, ?, ?, ?, 'stripe', ?, ?, ?, ?, ?, ?, 'USD', ?)`,
    );
    let orders = 0;
    for (const p of db
      .prepare(
        "SELECT source_id, invoice_source_id, client_source_id, amount, date FROM payments WHERE type = 'Credit Card'",
      )
      .all()) {
      const fee = Math.round((Number(p.amount) * 0.029 + 0.3) * 100) / 100;
      const refunded = rand() < 0.02;
      insertOrder.run(
        `scale-order-${orders}`,
        p.source_id,
        p.invoice_source_id,
        p.client_source_id,
        `ch_scale_${orders}`,
        p.date,
        refunded ? "refunded" : "succeeded",
        p.amount,
        money(fee),
        money(Number(p.amount) - fee),
        JSON.stringify({
          id: `scale-order-${orders}`,
          card_type: "visa",
          ...(refunded ? { refunded_amount: p.amount } : {}),
        }),
      );
      orders += 1;
    }
    step("online orders", orders);
    const insertEmail = db.prepare(
      `INSERT INTO sent_emails (source_id, client_source_id, entity_type, entity_source_id, to_email,
         subject, body, status, sent_at, raw_json)
       VALUES (?, ?, 'invoice', ?, ?, ?, ?, 'sent', ?, '{}')`,
    );
    let emails = 0;
    for (const inv of db
      .prepare(
        "SELECT source_id, client_source_id, invoice_number, create_date FROM invoices WHERE status <> 'draft'",
      )
      .all()) {
      insertEmail.run(
        `scale-email-${emails}`,
        inv.client_source_id,
        inv.source_id,
        "client@example.com",
        `Invoice ${inv.invoice_number} from Acme Scale Co.`,
        "Here is your invoice.",
        `${inv.create_date}T12:00:00.000Z`,
      );
      emails += 1;
    }
    step("sent emails", emails);
    const insertCredit = db.prepare(
      `INSERT INTO credit_notes (source_id, client_source_id, credit_number, credit_type, description,
         amount, paid_amount, remaining_amount, currency_code, date, status, visibility_state, raw_json)
       VALUES (?, ?, ?, 'prepayment', 'Prepayment', ?, '0.00', ?, 'USD', ?, ?, 0, '{}')`,
    );
    for (let i = 0; i < N.creditNotes; i += 1) {
      const amount = money(20 + rand() * 500);
      const used = rand() < 0.7;
      insertCredit.run(
        `scale-credit-${i}`,
        pick(clientIds),
        String(700000 + i),
        amount,
        used ? "0.00" : amount,
        spreadDate(i, N.creditNotes),
        used ? "applied" : "created",
      );
    }
    step("credit notes", N.creditNotes);

    // Estimates
    const estimateRow = one("estimates", t.estimate.sourceId);
    const estimateLines = many("estimate_lines", "estimate_source_id", t.estimate.sourceId);
    for (let i = 1; i < N.estimates; i += 1) {
      const sid = `scale-est-${i}`;
      copy("estimates", estimateRow, {
        source_id: sid,
        client_source_id: pick(clientIds),
        estimate_number: String(500000 + i),
        create_date: spreadDate(i, N.estimates),
      });
      estimateLines.forEach((line, idx) =>
        copy("estimate_lines", line, { estimate_source_id: sid, source_id: `${sid}-l${idx}` }),
      );
    }
    step("estimates", N.estimates);

    // Expenses
    const expenseRow = one("expenses", t.expense.sourceId);
    const expenseTaxRows = many("expense_taxes", "expense_source_id", t.expense.sourceId);
    const categoryIds = t.categories.map((c) => c.sourceId);
    for (let i = 1; i < N.expenses; i += 1) {
      const sid = `scale-exp-${i}`;
      copy("expenses", expenseRow, {
        source_id: sid,
        category_source_id: pick(categoryIds),
        client_source_id: rand() < 0.1 ? pick(clientIds) : null,
        vendor: pick(VENDORS),
        amount: money(5 + rand() * 900),
        date: spreadDate(i, N.expenses),
        updated_at: new Date().toISOString(),
      });
      expenseTaxRows.forEach((row) => copy("expense_taxes", row, { expense_source_id: sid }));
    }
    step("expenses", N.expenses);

    // Time entries: mostly billed, the last few months unbilled.
    const timeRow = one("time_entries", t.timeEntry.sourceId);
    for (let i = 1; i < N.timeEntries; i += 1) {
      const project = projectIds[i % projectIds.length];
      const date = spreadDate(i, N.timeEntries);
      copy("time_entries", timeRow, {
        source_id: `scale-time-${i}`,
        project_source_id: project,
        client_source_id: clientIds[(i % projectIds.length) % clientIds.length],
        service_source_id: pick(t.services).sourceId,
        started_at: `${date}T${String(8 + (i % 9)).padStart(2, "0")}:00:00`,
        local_started_at: `${date}T${String(8 + (i % 9)).padStart(2, "0")}:00:00`,
        created_at: `${date}T18:00:00.000Z`,
        duration: 900 * (1 + Math.floor(rand() * 16)),
        billed: date < isoDaysAgo(90) ? 1 : 0,
        note: `Work item ${i}`,
      });
    }
    step("time entries", N.timeEntries);

    // Bills, their lines and payments
    const billRow = one("bills", t.bill.sourceId);
    const billLineRows = many("bill_lines", "bill_source_id", t.bill.sourceId);
    const billPaymentRow = one("bill_payments", t.billPayment.sourceId);
    const vendorRow = one("bill_vendors", t.vendor.sourceId);
    const vendorIds = [t.vendor.sourceId];
    for (let i = 1; i < 50; i += 1) {
      const sid = `scale-vendor-${i}`;
      vendorIds.push(sid);
      copy("bill_vendors", vendorRow, {
        source_id: sid,
        name: `Vendor ${i}`,
        email: `vendor-${i}@example.com`,
      });
    }
    for (let i = 1; i < N.bills; i += 1) {
      const sid = `scale-bill-${i}`;
      const issue = spreadDate(i, N.bills);
      const amount = 50 + Math.floor(rand() * 2000);
      const paidInFull = rand() < 0.85;
      copy("bills", billRow, {
        source_id: sid,
        vendor_source_id: pick(vendorIds),
        bill_number: `B-${i}`,
        issue_date: issue,
        due_date: addDays(issue, 30),
        amount: money(amount),
        paid_amount: money(paidInFull ? amount : 0),
        outstanding_amount: money(paidInFull ? 0 : amount),
        status: paidInFull ? "paid" : "unpaid",
      });
      billLineRows.forEach((line, idx) =>
        copy("bill_lines", line, {
          bill_source_id: sid,
          source_id: `${sid}-l${idx}`,
          amount: money(amount),
        }),
      );
      if (paidInFull)
        copy("bill_payments", billPaymentRow, {
          source_id: `scale-billpay-${i}`,
          bill_source_id: sid,
          vendor_source_id: billRow.vendor_source_id,
          amount: money(amount),
          date: clampToday(addDays(issue, 20)),
        });
    }
    step("bills", N.bills);

    // Bank transactions
    const txTemplate = db
      .prepare("SELECT * FROM bank_transactions WHERE bank_connection_source_id = ? LIMIT 1")
      .get(t.bank.sourceId) ?? {
      bank_connection_source_id: t.bank.sourceId,
      description: "",
      merchant: "",
      amount: "0.00",
      currency_code: "USD",
      status: "unmatched",
      matched_expense_source_id: null,
      raw_json: "{}",
    };
    for (let i = 0; i < N.bankTransactions; i += 1) {
      const merchant = pick(VENDORS);
      copy("bank_transactions", txTemplate, {
        source_id: `scale-tx-${i}`,
        date: spreadDate(i, N.bankTransactions),
        description: `${merchant} purchase`,
        merchant,
        amount: money(rand() < 0.3 ? 20 + rand() * 3000 : -(5 + rand() * 500)),
        status: i < N.bankTransactions * 0.9 ? "imported" : "unmatched",
        matched_expense_source_id:
          i < N.bankTransactions * 0.9 && i + 1 < N.expenses ? `scale-exp-${i + 1}` : null,
      });
    }
    step("bank transactions", N.bankTransactions);

    // The audit trail: one "created" event per invoice, payment and expense (what the app records
    // for each write), so the Audit Log report and record history see years of events.
    const insertEvent = db.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, ?, ?, ?)",
    );
    let events = 0;
    for (const [resource, table, prefix, count, dateCol] of [
      ["invoices", "invoices", "scale-inv-", N.invoices, "create_date"],
      ["payments", "payments", "scale-pay-", 0, "date"],
      ["expenses", "expenses", "scale-exp-", N.expenses, "date"],
    ]) {
      const template = db
        .prepare("SELECT * FROM app_events WHERE type = ? ORDER BY id LIMIT 1")
        .get(`${resource}.create`);
      if (!template) continue;
      const rows =
        count > 0
          ? Array.from({ length: count - 1 }, (_, i) => `${prefix}${i + 1}`)
          : db
              .prepare(`SELECT source_id FROM ${table} WHERE source_id LIKE ?`)
              .pluck()
              .all(`${prefix}%`);
      const dateOf = db.prepare(`SELECT ${dateCol} FROM ${table} WHERE source_id = ?`).pluck();
      for (const sid of rows) {
        const payload = JSON.parse(template.payload_json);
        payload.sourceId = sid;
        if (payload.audit) payload.audit.sourceId = sid;
        const date = dateOf.get(sid) ?? todayIso;
        insertEvent.run(
          template.type,
          template.source,
          JSON.stringify(payload),
          `${date}T12:00:00.000Z`,
        );
        events += 1;
      }
    }
    step("audit events", events);

    // Recurring profiles, all due today (for the alarm's recurring step).
    if (t.recurring) {
      const profileRow = one("recurring_profiles", t.recurring.sourceId);
      for (let i = 1; i < N.recurringProfiles; i += 1)
        copy("recurring_profiles", profileRow, {
          source_id: `scale-recurring-${i}`,
          client_source_id: pick(clientIds),
          next_date: todayIso,
        });
      step("recurring profiles", N.recurringProfiles);
    }
  })();
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
}

function clampToday(iso) {
  return iso > todayIso ? todayIso : iso;
}

async function main() {
  if (doDatabaseFile(dir)) {
    console.error(`✗ ${dir} already holds a database. Use an empty --dir (or delete it).`);
    process.exit(1);
  }
  console.log(`Seeding ${dir} at scale ${scale}:`, N);
  console.log("1/2 starting cf dev and creating template records through the API…");
  const server = await startServer(dir, port);
  let templates;
  try {
    templates = await createTemplates();
  } finally {
    await server.stop();
  }
  const file = doDatabaseFile(dir);
  if (!file) throw new Error(`No Durable Object database found under ${dir}`);
  console.log(`2/2 copying rows into ${file}`);
  fillDatabase(file, templates);
  writeFileSync(
    join(dir, "seed-scale.json"),
    JSON.stringify({ scale, sizes: N, ownerEmail, password }, null, 2),
  );
  console.log(`\nDone. Sign in with ${ownerEmail} / ${password}`);
  console.log(`  FRESHBOS_PERSIST_DIR=${dir} pnpm run dev -- --port 5299`);
  console.log(`  pnpm run bench:scale -- --dir ${dir}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
