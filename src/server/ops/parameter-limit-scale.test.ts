/**
 * Businesses with many records, on Durable Object SQLite's limit of 100 bound parameters per SQL
 * statement (https://developers.cloudflare.com/durable-objects/platform/limits/). The tests enforce
 * the limit (src/test-setup.ts, src/db/test-durable-object-storage.ts), so each path below fails here
 * if it ever builds a statement with one parameter per record again: lists go to SQLite as one JSON
 * parameter (src/db/sql-lists.ts).
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { recomputeProjectTotals } from "../repositories/resources";
import { recordScopeFor } from "../services/record-scope";
import { resolveMemberPermissions } from "../services/auth-service";
import { listReadNotificationIds, markNotificationsRead } from "../services/auth-store";
import { setup } from "./client-portal-test-setup";
import { clientAccessSql, relatedClientIds, scopedExpensesSql } from "./record-scope";
import type { OpContext } from "./types";

const N = 250;
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("many records, within the 100-parameter limit", () => {
  it("a client with 250 invoices and payments: portal documents, statement, invoice list", async () => {
    const { t, staffCookie, signIn } = await setup();
    for (const i of range(N)) {
      t.db
        .insert(schema.invoices)
        .values({
          sourceId: `inv-many-${i}`,
          clientSourceId: "c-acme",
          invoiceNumber: `M-${i}`,
          status: "sent",
          amount: "10.00",
          paidAmount: "4.00",
          outstanding: "6.00",
          currencyCode: "USD",
          createDate: "2026-11-02",
          rawJson: {},
        })
        .run();
      t.db
        .insert(schema.payments)
        .values({
          sourceId: `pay-many-${i}`,
          invoiceSourceId: `inv-many-${i}`,
          clientSourceId: "c-acme",
          amount: "4.00",
          currencyCode: "USD",
          date: "2026-11-06",
          rawJson: {},
        })
        .run();
    }

    const b = await signIn("ap@acme.example.com");
    const docs = await b.call("GET", "/api/portal/documents");
    expect(docs.status, JSON.stringify(docs.json)).toBe(200);
    expect(docs.json.data.invoices).toHaveLength(N + 2);
    expect(docs.json.data.payments).toHaveLength(N + 1);

    t.setCookie(staffCookie);
    const statement = await t.request("GET", "/api/clients/c-acme/statement?format=json");
    expect(statement.status, JSON.stringify(statement.json)).toBe(200);
    const list = await t.request("GET", "/api/resources/invoices?per_page=500");
    expect(list.status).toBe(200);
  });

  it("merges a client with 250 invoices, estimates and payments", async () => {
    const { t, staffCookie } = await setup();
    for (const i of range(N)) {
      t.db
        .insert(schema.invoices)
        .values({
          sourceId: `inv-g-${i}`,
          clientSourceId: "c-globex",
          invoiceNumber: `G-${i}`,
          status: i % 2 ? "draft" : "sent",
          amount: "10.00",
          currencyCode: "USD",
          rawJson: {},
        })
        .run();
      t.db
        .insert(schema.estimates)
        .values({
          sourceId: `est-g-${i}`,
          clientSourceId: "c-globex",
          estimateNumber: `EG-${i}`,
          status: "draft",
          currencyCode: "USD",
          rawJson: {},
        })
        .run();
      t.db
        .insert(schema.payments)
        .values({
          sourceId: `pay-g-${i}`,
          invoiceSourceId: `inv-g-${i}`,
          clientSourceId: "c-globex",
          amount: "1.00",
          currencyCode: "USD",
          rawJson: {},
        })
        .run();
    }
    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const left = (table: string) =>
      (
        t.sqlite
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE client_source_id = 'c-globex'`)
          .get() as { n: number }
      ).n;
    expect(left("invoices")).toBe(0);
    expect(left("estimates")).toBe(0);
    expect(left("payments")).toBe(0);
    // The moved drafts were readdressed to the kept client.
    const draft = t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, "inv-g-1"))
      .get();
    expect(draft?.organization).toBe("Acme Inc.");
  });

  it("editing a client readdresses 250 drafts", async () => {
    const { t, staffCookie } = await setup();
    for (const i of range(N))
      t.db
        .insert(schema.invoices)
        .values({
          sourceId: `inv-d-${i}`,
          clientSourceId: "c-globex",
          status: "draft",
          amount: "1.00",
          currencyCode: "USD",
          rawJson: {},
        })
        .run();
    t.setCookie(staffCookie);
    const res = await t.request("PUT", "/api/resources/clients/c-globex", {
      organization: "Globex Corporation",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const drafts = t.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM invoices WHERE client_source_id = 'c-globex' AND organization = 'Globex Corporation'",
      )
      .get() as { n: number };
    expect(drafts.n).toBe(N);
  });

  it("a project whose time is billed on 250 invoices", async () => {
    const { t } = await setup();
    t.db
      .insert(schema.projects)
      .values({ sourceId: "p-many", title: "Big Project", clientSourceId: "c-acme", rawJson: {} })
      .run();
    for (const i of range(N)) {
      t.db
        .insert(schema.invoices)
        .values({
          sourceId: `inv-p-${i}`,
          clientSourceId: "c-acme",
          status: "sent",
          amount: "10.00",
          currencyCode: "USD",
          rawJson: {},
        })
        .run();
      t.db
        .insert(schema.timeEntries)
        .values({
          sourceId: `te-${i}`,
          projectSourceId: "p-many",
          clientSourceId: "c-acme",
          invoiceSourceId: `inv-p-${i}`,
          duration: 3600,
          billed: true,
          rawJson: {},
        })
        .run();
      // Every other line also lists another project's hour: half of it is this project's.
      t.db
        .insert(schema.invoiceLines)
        .values({
          invoiceSourceId: `inv-p-${i}`,
          amount: "10.00",
          modernTimeEntriesJson: i % 2 ? [`te-${i}`] : [`te-${i}`, "te-other"],
          rawJson: {},
        } as typeof schema.invoiceLines.$inferInsert)
        .run();
    }
    t.db
      .insert(schema.timeEntries)
      .values({ sourceId: "te-other", duration: 3600, rawJson: {} })
      .run();
    recomputeProjectTotals(t.db, "p-many");
    const project = t.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, "p-many"))
      .get();
    expect(project?.billedAmount).toBe("1875.00");
    expect(project?.billedStatus).toBe("billed");
  });

  it("record scope with hundreds of projects, owners and Client Access clients", async () => {
    const { t } = await setup();
    for (const i of range(300))
      t.db
        .insert(schema.projects)
        .values({
          sourceId: `p-${i}`,
          title: `Project ${i}`,
          clientSourceId: i % 2 ? "c-acme" : "c-globex",
          rawJson: {},
        })
        .run();
    const clientIds = range(150).map((i) => `c-x${i}`);
    const member = {
      role: "employee" as const,
      userSourceId: "u-member",
      assignedProjectIds: range(300).map((i) => `p-${i}`),
      permissions: resolveMemberPermissions("employee"),
      clientAccess: { mode: "specific" as const, clientIds: [...clientIds, "c-acme"] },
    };
    const ctx = {
      db: t.db,
      sqlite: t.sqlite,
      session: { userSourceId: "u-member", member },
    } as unknown as OpContext;
    const owners = range(150).map((i) => `u-${i}`);
    const scope = recordScopeFor(member, owners);
    expect([...relatedClientIds(ctx, scope)].sort()).toEqual(["c-acme", "c-globex"]);

    for (const i of range(N))
      t.db
        .insert(schema.expenses)
        .values({
          sourceId: `e-${i}`,
          clientSourceId: i % 2 ? "c-acme" : "c-globex",
          staffSourceId: "u-member",
          amount: "1.00",
          rawJson: {},
        })
        .run();
    const access = clientAccessSql(ctx, "e.client_source_id");
    expect(access?.params).toHaveLength(1);
    const scoped = scopedExpensesSql(ctx, "e")!;
    const visible = t.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM expenses e WHERE ${scoped.clause}`)
      .get(...scoped.params) as { n: number };
    expect(visible.n).toBe(N / 2);
  });

  it("reads which of 300 notifications were read", async () => {
    const { t } = await setup();
    const ids = range(300);
    markNotificationsRead(t.sqlite, "u-1", ids.slice(0, 120));
    expect(listReadNotificationIds(t.sqlite, "u-1", ids).size).toBe(120);
  });
});
