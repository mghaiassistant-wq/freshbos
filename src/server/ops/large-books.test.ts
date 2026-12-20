/**
 * Large books (a busy business after several years, or a big FreshBooks import): a page of the big
 * lists is read in SQL with the same rows and order as the whole list, a whole list longer than one
 * Durable Object call may return is streamed a page at a time (src/server/rpc.ts callDbList), and
 * assistants get a page, not every row. `pnpm run bench:scale` times the same paths at full size
 * (CONTRIBUTING.md, "Performance at scale").
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { LIST_PAGE_ROWS } from "../list-paging";
import { listResources } from "../repositories/resources";
import type { ListResourcesOptions } from "../repositories/resources";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

const day = (i: number) =>
  new Date(Date.UTC(2024, 0, 1) + (i % 700) * 86_400_000).toISOString().slice(0, 10);

/** Invoices (some archived or deleted, two clients, two currencies) with lines, payments and time. */
function fill(app: ReturnType<typeof createTestApp>, n: number) {
  const insert = app.sqlite.transaction(() => {
    for (let i = 1; i <= n; i += 1) {
      const vis = i % 17 === 0 ? 2 : i % 23 === 0 ? 1 : 0;
      app.db
        .insert(schema.invoices)
        .values({
          sourceId: `inv-${i}`,
          clientSourceId: i % 3 ? "c-1" : "c-2",
          invoiceNumber: `N-${i}`,
          status: i % 5 ? "sent" : "draft",
          amount: "100.00",
          paidAmount: "0.00",
          outstanding: "100.00",
          currencyCode: i % 7 ? "USD" : "CAD",
          // Some share a date, so the order falls back to the id.
          createDate: day(Math.floor(i / 2)),
          visibilityState: vis,
          rawJson: {},
        })
        .run();
      app.db
        .insert(schema.invoiceLines)
        .values({
          invoiceSourceId: `inv-${i}`,
          sourceId: `line-${i}`,
          position: 1,
          name: "Consulting",
          quantity: "1",
          unitCostAmount: "100.00",
          amount: "100.00",
          rawJson: {},
        })
        .run();
      app.db
        .insert(schema.payments)
        .values({
          sourceId: `pay-${i}`,
          invoiceSourceId: `inv-${i}`,
          clientSourceId: i % 3 ? "c-1" : "c-2",
          amount: "10.00",
          currencyCode: i % 7 ? "USD" : "CAD",
          date: day(i),
          visibilityState: i % 19 === 0 ? 1 : 0,
          rawJson: {},
        })
        .run();
      app.db
        .insert(schema.timeEntries)
        .values({
          sourceId: `time-${i}`,
          clientSourceId: i % 3 ? "c-1" : "c-2",
          projectSourceId: i % 2 ? "p-1" : null,
          startedAt: `${day(i)}T09:00:00`,
          duration: 3600,
          billable: true,
          billed: false,
          isLogged: true,
          rawJson: {},
        })
        .run();
    }
  });
  insert();
}

// About a second each alone, several times that while the whole suite runs in parallel.
describe("large books", { timeout: 30_000 }, () => {
  it("pages invoices, payments and time entries in SQL exactly like the whole list", async () => {
    const app = await owner();
    fill(app, 300);
    const filters: Array<[string, ListResourcesOptions]> = [
      ["", {}],
      ["clientSourceId=c-2", { clientSourceId: "c-2" }],
      ["currency=cad", { currencyCode: "cad" }],
      ["from=2024-03-01&to=2024-09-30", { from: "2024-03-01", to: "2024-09-30" }],
      ["visibilityState=archived", { visibilityState: "archived" }],
      ["visibilityState=all", { visibilityState: "all" }],
      ["includeArchived=true", { includeArchived: true }],
      ["invoiceSourceId=inv-9", { invoiceSourceId: "inv-9" }],
      ["projectSourceId=p-1", { projectSourceId: "p-1" }],
    ];
    for (const resource of ["invoices", "payments", "timeEntries"] as const) {
      for (const [query, opts] of filters) {
        // Every row, the way the list was always read (no page: nothing read in SQL).
        const rows = JSON.parse(JSON.stringify(listResources(app.db, resource, undefined, opts)));
        expect(rows.length, `${resource}?${query}`).toBeLessThan(300 + 1);
        for (const [offset, limit] of [
          [0, 25],
          [40, 7],
          [Math.max(0, rows.length - 3), 10],
          [rows.length + 5, 10],
        ]) {
          const page = await app.request(
            "GET",
            `/api/resources/${resource}?${query}&limit=${limit}&offset=${offset}`,
          );
          expect(page.status).toBe(200);
          expect(page.json.data, `${resource}?${query} offset ${offset}`).toEqual(
            rows.slice(offset, offset + limit),
          );
        }
      }
    }
  });

  it("streams a list longer than one Durable Object call, every row once, in order", async () => {
    const app = await owner();
    const n = LIST_PAGE_ROWS * 2 + 30;
    fill(app, n);
    const res = await app.request("GET", "/api/resources/payments?visibilityState=all");
    expect(res.status).toBe(200);
    const rows = res.json.data as Array<{ sourceId: string; date: string }>;
    expect(rows).toHaveLength(n);
    expect(new Set(rows.map((r) => r.sourceId)).size).toBe(n);
    const page = await app.request(
      "GET",
      `/api/resources/payments?visibilityState=all&limit=50&offset=${LIST_PAGE_ROWS - 10}`,
    );
    expect(page.json.data).toEqual(rows.slice(LIST_PAGE_ROWS - 10, LIST_PAGE_ROWS + 40));

    // A list that isn't read in SQL (a search) streams too.
    const found = await app.request("GET", "/api/resources/invoices?q=N-&visibilityState=all");
    expect(found.json.data).toHaveLength(n);

    // Expenses have their own list.
    const expenses = app.sqlite.transaction(() => {
      for (let i = 1; i <= LIST_PAGE_ROWS + 5; i += 1)
        app.db
          .insert(schema.expenses)
          .values({
            sourceId: `exp-${i}`,
            vendor: "Paper & Co.",
            amount: "5.00",
            currencyCode: "USD",
            date: day(i),
            rawJson: {},
          })
          .run();
    });
    expenses();
    const allExpenses = await app.request("GET", "/api/expenses");
    expect(allExpenses.json.data).toHaveLength(LIST_PAGE_ROWS + 5);
    const expensePage = await app.request("GET", "/api/expenses?limit=10&offset=995");
    expect(expensePage.json.data).toEqual(allExpenses.json.data.slice(995, 1005));
  });
});

// About a second each alone, several times that while the whole suite runs in parallel.
describe("invoice search", { timeout: 30_000 }, () => {
  it("finds the same invoices as reading every one", async () => {
    const app = await owner();
    fill(app, 120);
    app.sqlite
      .prepare(
        "UPDATE invoices SET organization = 'Globex Café', notes = 'Rush job' WHERE source_id = 'inv-7'",
      )
      .run();
    for (const q of [
      "N-1",
      "n-11",
      "globex",
      "café",
      "RUSH",
      "draft",
      "sent",
      "100",
      "usd",
      "cad",
      "inv-9",
      "zzz",
    ]) {
      const listed = await app.request(
        "GET",
        `/api/resources/invoices?q=${encodeURIComponent(q)}&visibilityState=all`,
      );
      const expected = (
        listResources(app.db, "invoices", undefined, { visibilityState: "all" }) as Array<
          Record<string, unknown>
        >
      ).filter((row) =>
        [
          "sourceId",
          "organization",
          "invoiceNumber",
          "notes",
          "status",
          "displayStatus",
          "v3Status",
          "paymentStatus",
          "amount",
          "currencyCode",
        ].some((k) => row[k] != null && String(row[k]).toLowerCase().includes(q.toLowerCase())),
      );
      expect(
        (listed.json.data as Array<{ sourceId: string }>).map((r) => r.sourceId),
        q,
      ).toEqual(expected.map((r) => r.sourceId));
    }
  });
});

/** Varied statuses, notes and owners, so searches and status filters have something to tell apart. */
function vary(app: ReturnType<typeof createTestApp>, employee = "") {
  app.sqlite.exec(`
    UPDATE invoices SET payment_status = 'paid', outstanding = '0.00', paid_amount = '100.00'
      WHERE CAST(substr(source_id, 5) AS INTEGER) % 4 = 0;
    UPDATE invoices SET payment_status = 'partial' WHERE CAST(substr(source_id, 5) AS INTEGER) % 9 = 0;
    UPDATE invoices SET v3_status = 'overdue', display_status = 'sent'
      WHERE CAST(substr(source_id, 5) AS INTEGER) % 11 = 0;
    UPDATE invoices SET status = NULL WHERE CAST(substr(source_id, 5) AS INTEGER) % 13 = 0;
    UPDATE invoices SET status = NULL, v3_status = 'viewed', display_status = NULL
      WHERE CAST(substr(source_id, 5) AS INTEGER) % 19 = 0;
    UPDATE invoices SET client_source_id = NULL WHERE CAST(substr(source_id, 5) AS INTEGER) % 29 = 0;
    UPDATE payments SET type = 'Check', note = 'Paid by cheque' WHERE CAST(substr(source_id, 5) AS INTEGER) % 6 = 0;
    UPDATE time_entries SET note = 'Design review' WHERE CAST(substr(source_id, 6) AS INTEGER) % 5 = 0;
    UPDATE time_entries SET billed = 1 WHERE CAST(substr(source_id, 6) AS INTEGER) % 7 = 0;
    UPDATE time_entries SET billable = 0 WHERE CAST(substr(source_id, 6) AS INTEGER) % 8 = 0;
    UPDATE time_entries SET is_logged = 0, active_timer = 1 WHERE source_id = 'time-12';
    UPDATE time_entries SET client_source_id = NULL, raw_json = '{"client_id":"c-2"}'
      WHERE CAST(substr(source_id, 6) AS INTEGER) % 10 = 0;
    UPDATE time_entries SET raw_json = '{"client_id":"c-1"}' WHERE CAST(substr(source_id, 6) AS INTEGER) % 20 = 0;
    UPDATE time_entries SET identity_source_id = '${employee}' WHERE CAST(substr(source_id, 6) AS INTEGER) % 3 = 0;
  `);
}

const PAGES = (total: number) => [
  [0, 5],
  [0, 25],
  [30, 7],
  [Math.max(0, total - 3), 10],
  [total + 5, 10],
];

// About a second each alone, several times that while the whole suite runs in parallel.
describe("filtered pages (#530)", { timeout: 30_000 }, () => {
  it("pages a search or a status exactly like the whole list, a page at a time", async () => {
    const app = await owner();
    fill(app, 300);
    vary(app);
    const cases: Array<[string, string | undefined, ListResourcesOptions]> = [
      ["invoices", "paid", {}],
      ["invoices", "unpaid", {}],
      ["invoices", "draft", {}],
      ["invoices", "sent", { includeArchived: true }],
      ["invoices", "usd", {}],
      ["invoices", "CAD", { clientSourceId: "c-2" }],
      ["invoices", "N-1", {}],
      ["invoices", "zzz", {}],
      ["invoices", undefined, { status: "paid" }],
      ["invoices", undefined, { status: "partial" }],
      ["invoices", undefined, { status: "draft" }],
      ["invoices", undefined, { status: "sent" }],
      ["invoices", undefined, { status: "overdue", visibilityState: "all" }],
      ["invoices", undefined, { status: "unpaid", currencyCode: "usd" }],
      ["invoices", "100", { status: "paid", from: "2024-03-01", to: "2024-09-30" }],
      ["payments", "check", {}],
      ["payments", "cheque", { visibilityState: "all" }],
      ["payments", "10.00", { clientSourceId: "c-1" }],
      ["payments", "cad", {}],
      ["payments", "zzz", {}],
      ["timeEntries", "design", {}],
      ["timeEntries", "time entry", {}],
      ["timeEntries", "bill", {}],
      ["timeEntries", "time-1", { clientSourceId: "c-2" }],
      ["timeEntries", undefined, { status: "billed" }],
      ["timeEntries", undefined, { status: "unbilled" }],
      ["timeEntries", undefined, { status: "non-billable" }],
      ["timeEntries", undefined, { status: "running" }],
      ["timeEntries", "review", { status: "unbilled", projectSourceId: "p-1" }],
    ];
    for (const [resource, q, opts] of cases) {
      const rows = JSON.parse(
        JSON.stringify(listResources(app.db, resource as "invoices", q, opts)),
      ) as unknown[];
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      for (const [k, v] of Object.entries(opts)) params.set(k, String(v));
      for (const [offset, limit] of PAGES(rows.length)) {
        const page = await app.request(
          "GET",
          `/api/resources/${resource}?${params}&limit=${limit}&offset=${offset}`,
        );
        expect(page.status).toBe(200);
        expect(page.json.data, `${resource}?${params} offset ${offset}`).toEqual(
          rows.slice(offset, offset + limit),
        );
      }
      // A whole list streamed a page per call: every row once, in order.
      const all = await app.request("GET", `/api/resources/${resource}?${params}`);
      expect(all.json.data, `${resource}?${params}`).toEqual(rows);
    }
  });

  it("pages only what a member with limited Client Access or their own time may see", async () => {
    const app = await owner();
    const ownerCookie = app.getCookie();
    const join = async (role: string, email: string) => {
      app.setCookie(ownerCookie);
      const res = await app.request("POST", "/api/team-members", {
        firstName: "Casey",
        lastName: role,
        email,
        role,
      });
      expect(res.status).toBe(201);
      const token = new URL(res.json.inviteUrl).searchParams.get("reset");
      app.setCookie("");
      expect(
        (
          await app.request("POST", "/api/auth/reset-password", {
            token,
            password: `pw-${crypto.randomUUID()}`,
          })
        ).status,
      ).toBe(200);
      return {
        cookie: app.getCookie(),
        id: res.json.data.sourceId as string,
        user: res.json.data.userSourceId as string,
      };
    };
    const manager = await join("manager", "manager@example.com");
    const employee = await join("employee", "employee@example.com");
    fill(app, 300);
    vary(app, employee.user);
    app.setCookie(ownerCookie);
    expect(
      (
        await app.request("PUT", `/api/team-members/${manager.id}`, {
          clientAccess: { mode: "specific", clientIds: ["c-2"] },
        })
      ).status,
    ).toBe(200);

    const sees = (row: Record<string, unknown>) =>
      !row.clientSourceId || row.clientSourceId === "c-2";
    const cases: Array<[string, string]> = [
      ["invoices", ""],
      ["invoices", "q=paid"],
      ["invoices", "status=unpaid&includeArchived=true"],
      ["payments", ""],
      ["payments", "q=check"],
      ["timeEntries", ""],
      ["timeEntries", "q=design"],
    ];
    for (const [who, member, keep] of [
      ["manager", manager, (r: Record<string, unknown>) => sees(r)],
      ["employee", employee, (r: Record<string, unknown>) => r.identitySourceId === employee.user],
    ] as const) {
      for (const [resource, query] of cases) {
        if (who === "employee" && resource !== "timeEntries") continue;
        const opts = Object.fromEntries(new URLSearchParams(query)) as Record<string, string>;
        const { q, ...rest } = opts;
        const rows = (
          JSON.parse(
            JSON.stringify(
              listResources(app.db, resource as "invoices", q, {
                ...rest,
                includeArchived: rest.includeArchived === "true",
              }),
            ),
          ) as Array<Record<string, unknown>>
        ).filter(keep);
        expect(rows.length, `${who} ${resource}?${query}`).toBeGreaterThan(0);
        app.setCookie(member.cookie);
        for (const [offset, limit] of PAGES(rows.length)) {
          const page = await app.request(
            "GET",
            `/api/resources/${resource}?${query}&limit=${limit}&offset=${offset}`,
          );
          expect(page.status).toBe(200);
          expect(page.json.data, `${who} ${resource}?${query} offset ${offset}`).toEqual(
            rows.slice(offset, offset + limit),
          );
        }
        const all = await app.request("GET", `/api/resources/${resource}?${query}`);
        expect(all.json.data, `${who} ${resource}?${query}`).toEqual(rows);
      }
    }
  });
});
