#!/usr/bin/env node
/**
 * A fake FreshBooks API for trying the in-app import end to end on your machine, without a
 * FreshBooks account. All data is fictional. It serves the same business the importer's
 * end-to-end test imports (src/server/freshbooks/fake-freshbooks.ts): clients and contacts,
 * invoices with two taxes, compound tax, discounts, deposits and partial payments, credits,
 * estimates and proposals, recurring templates (one archived), Stripe and PayPal payments,
 * expenses with receipts and categories, bills, bill payments and vendors, other income, projects,
 * services, time entries, manual journal entries, team members, and a second currency.
 *
 *   node scripts/mock-freshbooks.mjs [port] [--per-page=3] [--deleted]
 *
 * Then run the app in development with the import pointed at it (honoured ONLY when
 * ENVIRONMENT=development; production always talks to FreshBooks):
 *
 *   # .dev.vars
 *   ENVIRONMENT=development
 *   FRESHBOOKS_API_BASE_URL=http://localhost:5390
 *
 * In Settings → Import from FreshBooks, use Client ID `mock-client-id` and Client Secret
 * `mock-client-secret`. "Connect FreshBooks" opens this server's authorize page; "Authorize"
 * sends you back to the app's callback like FreshBooks does.
 *
 * Lists are paged (3 records a page by default) and the second page of invoices answers 429 once.
 * Manual journal entries, the chart of accounts and team members use the current API shapes.
 * --deleted also lists deleted records (vis_state 1), which must not reach the books.
 */
import { createServer } from "node:http";
import { createFakeFreshBooks } from "../src/server/freshbooks/fake-freshbooks.ts";

const args = process.argv.slice(2);
const PORT = Number(args.find((a) => /^\d+$/.test(a)) ?? process.env.PORT ?? 5390);
const perPage = Number(args.find((a) => a.startsWith("--per-page="))?.split("=")[1] ?? 3);

const fake = createFakeFreshBooks({
  clientId: "mock-client-id",
  clientSecret: "mock-client-secret",
  perPage,
  rateLimitOnce: ["invoices:2"],
  includeDeleted: args.includes("--deleted"),
});

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  console.log(`${req.method} ${url.pathname}${url.search ? "?…" : ""}`);
  try {
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const response = await fake.fetch(url.toString(), {
      method: req.method,
      headers,
      body: body || undefined,
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "mock error" }));
  }
});

server.listen(PORT, () =>
  console.log(
    `Mock FreshBooks API on http://localhost:${PORT} (client id mock-client-id, secret mock-client-secret, ${perPage} per page)`,
  ),
);
