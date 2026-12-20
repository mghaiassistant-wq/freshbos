#!/usr/bin/env node
/**
 * Times the API against a large database made by `pnpm run seed:scale`, on local workerd (`cf dev`),
 * and checks each request against the budgets in CONTRIBUTING.md ("Performance at scale").
 *
 *   pnpm run seed:scale                     # once: fills .scale-db
 *   pnpm run bench:scale                    # starts cf dev on .scale-db and times every endpoint
 *   pnpm run bench:scale -- --dir /tmp/fb-scale --runs 3 --json out.json
 *   pnpm run bench:scale -- --url http://localhost:5299   # a server you started yourself
 *
 * Each request runs once to warm up, then `--runs` times; the median is reported. Exits non-zero
 * when a median is over its budget. Times are wall-clock on your machine (local SQLite, no network),
 * so they approximate the Durable Object's CPU time per request; Cloudflare allows 30 s of CPU.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startServer } from "./seed-scale.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const dir = resolve(flag("dir", ".scale-db"));
const runs = Number(flag("runs", "3"));
const port = Number(flag("port", "5297"));
const only = flag("only", "");
const jsonOut = flag("json", "");
const url = flag("url", "");

/** Budgets in milliseconds (median). A list page is one page; an export or report may take longer. */
const BUDGET = { page: 500, list: 1500, report: 3000, heavy: 8000 };

const today = new Date().toISOString().slice(0, 10);
const yearsAgo = (n) => `${Number(today.slice(0, 4)) - n}${today.slice(4)}`;

function endpoints(ctx) {
  const list = [
    ["dashboard", "/api/dashboard", "report"],
    // The dashboard's Unbilled Time card: its own call, without the profit and loss months (#530).
    ["dashboard unbilled time", "/api/dashboard/unbilled-time", "page"],
    // The dashboard page's widgets, a date range, and Revenue and Expenses (#565, #568).
    ["dashboard widgets", "/api/dashboard/widgets", "page"],
    [
      "dashboard widgets, a quarter",
      `/api/dashboard/widgets?spendingStart=${yearsAgo(0).slice(0, 8)}01&spendingEnd=${yearsAgo(0)}`,
      "page",
    ],
    ["dashboard revenue and expenses", "/api/dashboard/revenue-expenses", "page"],
    ["notifications", "/api/notifications", "page"],
    ["session", "/api/auth/session", "page"],
  ];
  // List pages: the first page as the UI asks for it, and the old unbounded list.
  for (const r of [
    "clients",
    "invoices",
    "payments",
    "estimates",
    "timeEntries",
    "projects",
    "bills",
    "billPayments",
    "billVendors",
    "bankTransactions",
    "recurringProfiles",
    "creditNotes",
    "otherIncomes",
    "onlinePaymentOrders",
    "sentEmails",
    "auditLogs",
  ]) {
    list.push([`list ${r} (page)`, `/api/resources/${r}?limit=50`, "page"]);
    list.push([`list ${r} (all)`, `/api/resources/${r}`, "heavy"]);
  }
  list.push(["list expenses (page)", "/api/expenses?limit=50", "page"]);
  // The list pages, filtered, sorted and paged on the server.
  list.push(["invoices page", "/api/invoices/list?limit=30", "list"]);
  list.push(["invoices page, overdue", "/api/invoices/list?limit=30&bucket=overdue", "list"]);
  list.push(["invoices page, search", "/api/invoices/list?limit=30&q=1001", "list"]);
  list.push(["payments page", "/api/payments/list?limit=30", "list"]);
  list.push(["expenses page", "/api/expenses/page?limit=30", "list"]);
  list.push(["time entries page", "/api/time-entries/list?limit=30", "list"]);
  list.push([
    "time entries, a month",
    `/api/time-entries/list?window=1&from=${yearsAgo(0).slice(0, 8)}01&to=${yearsAgo(0)}`,
    "list",
  ]);
  list.push(["list expenses (all)", "/api/expenses", "heavy"]);
  list.push(["search invoices", "/api/resources/invoices?q=100123&limit=20", "page"]);
  list.push(["search clients", "/api/resources/clients?q=Globex&limit=20", "page"]);
  // A save: every write also plans the reminders alarm (remindersPendingAt, #530). It also empties the caches
  // that last until the books change, so the searches after it are timed cold on their first run.
  list.push([
    "save a client",
    `/api/resources/clients/${ctx.clientId}`,
    "page",
    { method: "PUT", body: { notes: "Benchmark note" } },
  ]);
  // The search box: a status word or the currency matches a value the list works out (#530).
  for (const q of ["paid", "draft", "sent", "unpaid", "USD"])
    list.push([`search invoices, "${q}"`, `/api/resources/invoices?q=${q}&limit=5`, "page"]);
  list.push([
    "invoices, status overdue",
    "/api/resources/invoices?status=overdue&limit=50",
    "page",
  ]);
  list.push(["search time entries", "/api/resources/timeEntries?q=design&limit=50", "page"]);
  list.push(["search payments", "/api/resources/payments?q=check&limit=50", "page"]);
  list.push([
    "client invoices",
    `/api/resources/invoices?clientSourceId=${ctx.clientId}&limit=50`,
    "page",
  ]);
  list.push([
    "list invoices (all, archived)",
    "/api/resources/invoices?includeArchived=true",
    "heavy",
  ]);
  // What a record's page reads besides the record: its client's and its own rows only.
  list.push([
    "invoice credit notes",
    `/api/resources/creditNotes?clientSourceId=${ctx.clientId}`,
    "page",
  ]);
  list.push([
    "invoice sent emails",
    `/api/resources/sentEmails?entitySourceId=${ctx.invoiceId}`,
    "page",
  ]);
  list.push([
    "invoice audit entries",
    `/api/resources/auditLogs?entitySourceId=${ctx.invoiceId}`,
    "page",
  ]);
  list.push([
    "client estimates",
    `/api/resources/estimates?clientSourceId=${ctx.clientId}&includeArchived=true`,
    "page",
  ]);
  list.push([
    "client time entries",
    `/api/resources/timeEntries?clientSourceId=${ctx.clientId}`,
    "list",
  ]);
  list.push([
    "client sent emails",
    `/api/resources/sentEmails?clientSourceId=${ctx.clientId}`,
    "page",
  ]);
  // The remaining list pages, filtered, sorted and paged on the server (#488).
  list.push(["online payments page", "/api/online-payments/list?limit=30", "list"]);
  list.push(["clients page", "/api/clients/list?limit=30", "list"]);
  list.push([
    "clients page, by outstanding",
    "/api/clients/list?limit=30&sort=outstanding",
    "list",
  ]);
  list.push(["estimates page", "/api/estimates/list?limit=30", "list"]);
  list.push(["bills page", "/api/bills/list?limit=30", "list"]);
  list.push(["invoice detail", `/api/resources/invoices/${ctx.invoiceId}`, "page"]);
  list.push(["invoice history", `/api/resources/invoices/${ctx.invoiceId}/history`, "page"]);
  list.push(["client detail", `/api/resources/clients/${ctx.clientId}`, "page"]);
  list.push(["invoice pdf", `/api/invoices/${ctx.invoiceId}/pdf?format=pdf`, "report"]);
  list.push(["client statement", `/api/clients/${ctx.clientId}/statement?format=json`, "report"]);
  list.push([
    "client statement pdf",
    `/api/clients/${ctx.clientId}/statement?format=pdf`,
    "report",
  ]);
  list.push(["banking connections", "/api/resources/bankConnections", "page"]);
  // Pickers and the smaller screens (#492): a search page, or one record's rows.
  list.push(["client picker", "/api/clients/pick?limit=20", "page"]);
  list.push(["client picker, search", "/api/clients/pick?q=globex&limit=20", "page"]);
  list.push(["client picker, by id", `/api/clients/pick?ids=${ctx.clientId}`, "page"]);
  list.push(["owed invoice picker", "/api/invoices/list?owed=1&q=10&limit=20", "list"]);
  list.push(["owed invoice picker, open", "/api/invoices/list?owed=1&limit=20", "page"]);
  list.push([
    "owed invoice picker, by name",
    "/api/invoices/list?owed=1&q=globex&limit=20",
    "page",
  ]);
  // A payments CSV import's 200 invoice numbers (#505).
  const numbers = JSON.stringify(Array.from({ length: 200 }, (_, i) => String(100_000 + i * 37)));
  list.push([
    "invoices by number (import)",
    `/api/invoices/list?numbers=${encodeURIComponent(numbers)}`,
    "page",
  ]);
  list.push(["credit notes page", "/api/credit-notes/list?limit=30", "list"]);
  list.push(["other income page", "/api/other-income/list?limit=30", "list"]);
  list.push(["vendors bill totals", "/api/bills/vendors", "list"]);
  list.push(["vendor bills", "/api/bills/vendors?vendor=scale-vendor-3", "list"]);
  list.push(["banking counts", "/api/banking/transactions/list", "page"]);
  if (ctx.connectionId)
    list.push([
      "banking account page",
      `/api/banking/transactions/list?connection=${ctx.connectionId}&limit=25`,
      "page",
    ]);
  list.push(["projects (with totals)", "/api/resources/projects?includeArchived=true", "list"]);
  list.push(["project detail", `/api/resources/projects/${ctx.projectId}`, "page"]);
  list.push([
    "project time entries",
    `/api/resources/timeEntries?projectSourceId=${ctx.projectId}`,
    "list",
  ]);
  list.push([
    "project invoices",
    `/api/resources/invoices?projectSourceId=${ctx.projectId}`,
    "list",
  ]);
  list.push(["project expenses", `/api/expenses?projectSourceId=${ctx.projectId}`, "page"]);
  list.push(["client expenses", `/api/expenses?clientSourceId=${ctx.clientId}`, "page"]);
  list.push(["client projects", `/api/resources/projects?clientSourceId=${ctx.clientId}`, "page"]);
  list.push([
    "client contacts",
    `/api/resources/clientContacts?clientSourceId=${ctx.clientId}`,
    "page",
  ]);
  list.push(["expense duplicates", "/api/expenses/duplicates", "report"]);
  const reports = [
    "profit-loss",
    "tax-summary",
    "trial-balance",
    "account-balances",
    "general-ledger",
    "balance-sheet",
    "journal-entry",
    "expense-report",
    "revenue-by-client",
    "invoice-details",
    "payments-collected",
    "accounts-aging",
    "accounts-payable-aging",
    "item-sales",
    "cash-flow",
    "credit-balance",
    "time-entry-details",
    "profitability-summary",
    "team-utilization",
    "recurring-revenue",
    "audit-log",
  ];
  for (const type of reports)
    for (const years of [1, 5])
      for (const method of ["accrual", "cash"]) {
        if (
          method === "cash" &&
          ![
            "profit-loss",
            "tax-summary",
            "balance-sheet",
            "trial-balance",
            "general-ledger",
          ].includes(type)
        )
          continue;
        list.push([
          `report ${type} ${years}y ${method}`,
          `/api/reports/${type}?start=${yearsAgo(years)}&end=${today}&method=${method}`,
          "report",
        ]);
      }
  return list;
}

async function time(api, path, request) {
  const started = performance.now();
  const res = await fetch(`${api.base}${path}`, {
    method: request?.method ?? "GET",
    headers: {
      Cookie: api.cookie(),
      ...(request?.body
        ? { "Content-Type": "application/json", Origin: new URL(api.base).origin }
        : {}),
    },
    body: request?.body ? JSON.stringify(request.body) : undefined,
  });
  const body = await res.arrayBuffer();
  return { ms: performance.now() - started, status: res.status, bytes: body.byteLength };
}

async function main() {
  let server = null;
  let base = url;
  if (!base) {
    base = `http://localhost:${port}`;
    console.log(`Starting cf dev on ${dir}…`);
    server = await startServer(dir, port);
  }
  const results = [];
  try {
    const seedInfo = JSON.parse(readFileSync(join(dir, "seed-scale.json"), "utf-8"));
    let cookie = "";
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(base).origin },
      body: JSON.stringify({ identifier: seedInfo.ownerEmail, password: seedInfo.password }),
    });
    for (const c of login.headers.getSetCookie?.() ?? []) {
      const pair = c.split(";")[0];
      if (pair.startsWith("freshbos_session=")) cookie = pair;
    }
    if (!cookie) throw new Error(`login failed: ${login.status} ${await login.text()}`);
    const client = { base, cookie: () => cookie };
    const ctx = {
      clientId: "scale-client-7",
      invoiceId: "scale-inv-123",
      projectId: "scale-project-7",
      connectionId: "",
    };
    // The bank account the seeded transactions belong to.
    const counts = await fetch(`${base}/api/banking/transactions/list`, {
      headers: { Cookie: cookie },
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    ctx.connectionId = Object.keys(counts?.data?.counts ?? {})[0] ?? "";
    const filter = only ? new RegExp(only, "i") : null;
    console.log(
      `\n${"request".padEnd(44)} ${"median ms".padStart(10)} ${"first ms".padStart(9)} ${"KB".padStart(9)}  budget`,
    );
    let failures = 0;
    for (const [name, path, kind, request] of endpoints(ctx)) {
      if (filter && !filter.test(name)) continue;
      const first = await time(client, path, request);
      const samples = [first];
      if (first.status < 400)
        for (let i = 0; i < runs; i += 1) samples.push(await time(client, path, request));
      const sorted = samples
        .slice(samples.length > 1 ? 1 : 0)
        .map((s) => s.ms)
        .sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      const budget = BUDGET[kind];
      const over = first.status >= 400 || median > budget;
      if (over) failures += 1;
      results.push({
        name,
        path,
        status: first.status,
        ms: Math.round(median),
        firstMs: Math.round(first.ms),
        kb: Math.round(first.bytes / 1024),
        budget,
      });
      console.log(
        `${name.padEnd(44)} ${String(Math.round(median)).padStart(10)} ${String(Math.round(first.ms)).padStart(9)} ${String(Math.round(first.bytes / 1024)).padStart(9)}  ${budget}${first.status >= 400 ? ` ✗ HTTP ${first.status}` : over ? " ✗ over budget" : ""}`,
      );
    }
    // The backup download: a fresh password check, then the whole database streamed as SQL.
    if (!filter || filter.test("backup download")) {
      const started = performance.now();
      const auth = await fetch(`${base}/api/backups/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: new URL(base).origin,
          Cookie: cookie,
        },
        body: JSON.stringify({ purpose: "download", password: seedInfo.password }),
      });
      const grant = (await auth.json())?.grant;
      const res = await fetch(
        `${base}/api/backups/download?grant=${encodeURIComponent(grant ?? "")}`,
        {
          headers: { Cookie: cookie },
        },
      );
      const bytes = (await res.arrayBuffer()).byteLength;
      const ms = performance.now() - started;
      const budget = 60_000;
      const over = res.status >= 400 || ms > budget;
      if (over) failures += 1;
      results.push({
        name: "backup download",
        path: "/api/backups/download",
        status: res.status,
        ms: Math.round(ms),
        kb: Math.round(bytes / 1024),
        budget,
      });
      console.log(
        `${"backup download".padEnd(44)} ${String(Math.round(ms)).padStart(10)} ${String(Math.round(bytes / 1024)).padStart(9)}  ${budget}${over ? ` ✗ HTTP ${res.status}` : ""}`,
      );
    }
    if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));
    console.log(`\n${failures ? `✗ ${failures} over budget` : "✓ all within budget"}`);
    process.exitCode = failures ? 1 : 0;
  } finally {
    await server?.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
