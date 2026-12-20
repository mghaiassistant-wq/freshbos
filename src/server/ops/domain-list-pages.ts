/**
 * List pages filtered, sorted and paged on the server (large books: tens of thousands of
 * invoices). GET /api/invoices/list reads every invoice as a few columns, applies the list's own
 * rules (src/shared/invoice-list.ts: status, cards, aging, template, dates, search, sort), and sends
 * one page of whole rows, the total, the cards' totals and the four most recent invoices. With
 * `all`, it sends every matching invoice as those few columns (select all, export).
 */
import { and, desc, sql } from "drizzle-orm";
import { z } from "zod";
import {
  clients,
  invoices,
  onlinePaymentOrders,
  payments,
  projects,
  recurringRuns,
  services,
} from "../../db/schema";
import {
  filterOnlineTx,
  ONLINE_STATUSES,
  onlineTxFromOrder,
  onlineTxFromPayment,
  onlineTxSummary,
  sortOnlineTx,
} from "../../shared/online-payment-list";
import type { OnlineTx } from "../../shared/online-payment-list";
import { filterTimeEntryList, sortTimeEntryList } from "../../shared/time-entry-list";
import type { TimeEntryListRow } from "../../shared/time-entry-list";
import { inJsonArray } from "../../db/sql-lists";
import {
  filterPaymentList,
  isCheckoutLinkPayment,
  paymentGatewayInfo,
  paymentNote,
  sortPaymentList,
} from "../../shared/payment-list";
import type { PaymentListRow } from "../../shared/payment-list";
import { filterInvoiceList, invoiceListTotals, sortInvoiceList } from "../../shared/invoice-list";
import type { InvoiceListRow } from "../../shared/invoice-list";
import { AGING_RANGES, receivableBalance } from "../../shared/receivables";
import type { AgingKey } from "../../shared/receivables";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { invoiceListRowsByIds, timeEntryListRowsByIds } from "../repositories/resources";
import { filterVisible, scopedExpensesSql, scopeOf } from "./record-scope";
import { isUnscoped } from "../services/record-scope";
import { expenseRowsByIds } from "./domain-expenses";
import { filterExpenseList, sortExpenseList } from "../../shared/expense-list";
import type { ExpenseListRow } from "../../shared/expense-list";
import { UNCATEGORIZED_LABEL, isUncategorizedName } from "../../shared/uncategorized";
import { defineOp, OpError } from "./types";
import {
  action as resourceAction,
  remove as removeResource,
  update as updateResource,
} from "./domain-resources";
import type { OpContext } from "./types";

const text = z.string().trim().max(200).optional();
const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();

export const InvoicesPageInput = z.object({
  view: z.enum(["active", "archived", "deleted"]).optional(),
  q: text,
  status: text,
  client: text,
  template: text,
  currency: z.string().trim().max(10).optional(),
  from: isoDate,
  to: isoDate,
  bucket: z.enum(["overdue", "outstanding", "draft"]).optional(),
  aging: z.enum(AGING_RANGES.map((r) => r.key) as [string, ...string[]]).optional(),
  /** The cards' currency (default: the business currency). */
  kpiCurrency: z.string().trim().max(10).optional(),
  sort: z.enum(["client", "dates", "amount"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /** Every matching invoice, as the few columns the list filters on (select all, export). */
  all: z.boolean().optional(),
  /** Only invoices still owed on, in any currency (an invoice to record a payment against). */
  owed: z.boolean().optional(),
  /**
   * A JSON array of invoice numbers (at most 1,000): just the active invoices with these numbers
   * (any case), e.g. the ones a payments CSV import names.
   */
  numbers: z.string().max(100_000).optional(),
});

/** A JSON array of invoice numbers, trimmed and lower-cased (at most 1,000). */
function parseNumbers(text: string | undefined): string[] | undefined {
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpError(400, "numbers must be a JSON array of invoice numbers");
  }
  if (!Array.isArray(parsed)) throw new OpError(400, "numbers must be a JSON array");
  return Array.from(
    new Set(
      parsed
        .filter((n): n is string | number => typeof n === "string" || typeof n === "number")
        .map((n) => String(n).trim().toLowerCase().slice(0, 200))
        .filter(Boolean),
    ),
  ).slice(0, 1000);
}

/** An active invoice: not deleted (1) or archived (2). */
const activeInvoiceSql = sql`coalesce(${invoices.visibilityState}, 0) not in (1, 2)`;

/**
 * Still owed on, in SQL (receivableBalance in src/shared/receivables.ts): issued (no status is a
 * draft, status isn't "1"), not marked paid, and a balance (the outstanding amount, else the total).
 */
const owedInvoiceSql = sql`(
  lower(trim(coalesce(${invoices.status}, ''))) not in ('draft', '1', 'paid')
  and lower(trim(coalesce(${invoices.v3Status}, ''))) <> 'draft'
  and lower(trim(coalesce(${invoices.displayStatus}, ''))) <> 'draft'
  and lower(trim(coalesce(${invoices.paymentStatus}, ''))) not in ('paid', 'auto-paid')
  and cast(coalesce(${invoices.outstanding}, ${invoices.amount}, 0) as real) > 0)`;

/** The invoice's client name as the list shows it, or the organization saved on the invoice. */
const invoiceClientNameSql = sql`coalesce(
  (select coalesce(nullif(trim(c.organization), ''),
     nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, c.source_id)
   from ${clients} c where c.source_id = ${invoices.clientSourceId}),
  case when json_valid(${invoices.rawJson}) then coalesce(
    nullif(trim(json_extract(${invoices.rawJson}, '$.current_organization')), ''),
    nullif(trim(json_extract(${invoices.rawJson}, '$.organization')), '')) end,
  '')`;

/** LIKE pattern for `q`, with %, _ and \ matched literally. */
const likeOf = (q: string) => `%${q.toLowerCase().replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** True when the owed-invoice picker's search can run in SQL (no list-only filters). */
function isOwedPick(input: z.infer<typeof InvoicesPageInput>): boolean {
  return Boolean(
    input.owed &&
    (input.view ?? "active") === "active" &&
    !input.status &&
    !input.template &&
    !input.from &&
    !input.to &&
    !input.bucket &&
    !input.aging &&
    (input.sort ?? "dates") === "dates",
  );
}

/**
 * The owed-invoice picker (#505): active invoices still owed on, searched by number, client name,
 * amount or currency, newest first, a page at a time, all in SQL (never every invoice).
 */
function owedInvoicePick(ctx: OpContext, input: z.infer<typeof InvoicesPageInput>) {
  const base = loadReportBusinessInfo(ctx.db).baseCurrency.toUpperCase();
  const parts = [activeInvoiceSql, owedInvoiceSql];
  if (input.client) parts.push(sql`${invoices.clientSourceId} = ${input.client}`);
  if (input.currency)
    parts.push(
      sql`upper(coalesce(nullif(trim(${invoices.currencyCode}), ''), ${base})) = ${input.currency.toUpperCase()}`,
    );
  const q = input.q?.trim();
  if (q) {
    const pattern = likeOf(q);
    parts.push(sql`(
      lower(coalesce(${invoices.invoiceNumber}, ${invoices.sourceId})) like ${pattern} escape '\\'
      or lower(${invoiceClientNameSql}) like ${pattern} escape '\\'
      or lower(coalesce(${invoices.currencyCode}, ${base})) like ${pattern} escape '\\'
      or lower(coalesce(${invoices.amount}, '')) like ${pattern} escape '\\')`);
  }
  const offset = input.offset ?? 0;
  const limit = input.all ? undefined : (input.limit ?? 30);
  const where = sql.join(parts, sql` and `);
  const order = sql`order by ${invoices.createDate} desc, ${invoices.id} desc`;
  let ids: string[];
  if (isUnscoped(scopeOf(ctx))) {
    const page = limit === undefined ? sql`` : sql` limit ${limit} offset ${offset}`;
    ids = ctx.db
      .all<{ source_id: string }>(
        sql`select ${invoices.sourceId} as source_id from ${invoices} where ${where} ${order}${page}`,
      )
      .map((r) => r.source_id);
  } else {
    // A member limited to some records: scope every match, then page.
    const rows = ctx.db
      .select()
      .from(invoices)
      .where(where)
      .orderBy(desc(invoices.createDate), desc(invoices.id))
      .all();
    const visible = filterVisible(ctx, "invoices", rows).map((r) => r.sourceId);
    ids = limit === undefined ? visible.slice(offset) : visible.slice(offset, offset + limit);
  }
  return ids;
}

/** Every invoice the member may see, as the few columns the list needs. */
function invoiceListRows(ctx: OpContext): InvoiceListRow[] {
  const { db } = ctx;
  const names = new Map(
    db
      .select({
        sourceId: clients.sourceId,
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
      })
      .from(clients)
      .all()
      .map((c) => [
        c.sourceId,
        c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          c.sourceId,
      ]),
  );
  const json = (path: string) =>
    sql<unknown>`case when json_valid(${invoices.rawJson}) then json_extract(${invoices.rawJson}, ${path}) end`;
  const rows = db
    .select({
      sourceId: invoices.sourceId,
      clientSourceId: invoices.clientSourceId,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      v3Status: invoices.v3Status,
      displayStatus: invoices.displayStatus,
      paymentStatus: invoices.paymentStatus,
      amount: invoices.amount,
      outstanding: invoices.outstanding,
      currencyCode: invoices.currencyCode,
      createDate: invoices.createDate,
      dueDate: invoices.dueDate,
      visibilityState: invoices.visibilityState,
      description: sql<string | null>`coalesce(
        nullif(trim(case when json_valid(${invoices.rawJson}) then json_extract(${invoices.rawJson}, '$.description') end), ''),
        (select coalesce(nullif(trim(l.description), ''), nullif(trim(l.name), ''))
           from invoice_lines l where l.invoice_source_id = ${invoices.sourceId}
           and coalesce(nullif(trim(l.description), ''), nullif(trim(l.name), '')) is not null
           order by l.position, l.id limit 1))`,
      template: sql<string | null>`coalesce(
        (select r.profile_source_id from ${recurringRuns} r where r.invoice_source_id = ${invoices.sourceId} limit 1),
        cast(${json("$.recurring_profile_source_id")} as text))`,
      depositPercent: sql<unknown>`coalesce(${json("$.depositPercent")}, ${json("$.deposit_percentage")}, ${json("$.deposit_percent")})`,
      depositAmount: sql<unknown>`coalesce(${json("$.depositAmount")}, ${json("$.deposit_amount")})`,
      rawOrganization: sql<unknown>`coalesce(nullif(trim(${json("$.current_organization")}), ''), nullif(trim(${json("$.organization")}), ''))`,
    })
    .from(invoices)
    // The order the list had before any sort (ties keep it).
    .orderBy(desc(invoices.createDate), desc(invoices.id))
    .all();
  const visible = filterVisible(ctx, "invoices", rows);
  return visible.map(
    ({ template, depositPercent, depositAmount, description, rawOrganization, ...r }) => ({
      ...r,
      // The organization saved on the invoice when its client is gone.
      clientName:
        names.get(r.clientSourceId ?? "") ||
        (typeof rawOrganization === "string" ? rawOrganization : ""),
      description: description ?? "",
      recurringProfileSourceId: template ?? null,
      deposit: { percent: depositPercent, amount: depositAmount },
    }),
  );
}

const viewOf = (r: InvoiceListRow) => {
  const v = Number(r.visibilityState ?? 0);
  return v === 1 ? "deleted" : v === 2 ? "archived" : "active";
};

/** The invoices the Invoices list matches for these filters, sorted as listed. */
function matchingInvoices(ctx: OpContext, input: z.infer<typeof InvoicesPageInput>) {
  const info = loadReportBusinessInfo(ctx.db);
  const base = info.baseCurrency.toUpperCase();
  const today = businessToday(info);
  const view = input.view ?? "active";
  const kpiCurrency = (input.kpiCurrency || base).toUpperCase();
  const all = invoiceListRows(ctx);
  const active = all.filter((r) => viewOf(r) === "active");
  const archivedOwed = all.filter((r) => viewOf(r) === "archived" && receivableBalance(r) > 0);
  const matching = sortInvoiceList(
    filterInvoiceList(
      (view === "active" ? active : all.filter((r) => viewOf(r) === view)).filter(
        (r) => !input.owed || receivableBalance(r) > 0,
      ),
      archivedOwed,
      {
        view,
        q: input.q,
        status: input.status,
        client: input.client,
        template: input.template,
        currency: input.currency,
        from: input.from,
        to: input.to,
        bucket: input.bucket,
        aging: (input.aging ?? "") as AgingKey | "",
        kpiCurrency,
        today,
        defaultCurrency: base,
      },
    ),
    input.sort ?? "dates",
    input.dir === "asc" ? 1 : -1,
  );
  return { matching, all, active, archivedOwed, base, today, kpiCurrency };
}

export const invoicesPage = defineOp({
  access: "session",
  input: InvoicesPageInput,
  run: (ctx, input) => {
    const numbers = parseNumbers(input.numbers);
    if (numbers) {
      // Just the active invoices with these numbers (a payments CSV import, #505).
      const rows = ctx.db
        .select({
          sourceId: invoices.sourceId,
          clientSourceId: invoices.clientSourceId,
          invoiceNumber: invoices.invoiceNumber,
          currencyCode: invoices.currencyCode,
          visibilityState: invoices.visibilityState,
          outstanding: invoices.outstanding,
          amount: invoices.amount,
        })
        .from(invoices)
        .where(
          and(
            activeInvoiceSql,
            inJsonArray(sql`lower(trim(coalesce(${invoices.invoiceNumber}, '')))`, numbers),
          ),
        )
        .orderBy(desc(invoices.createDate), desc(invoices.id))
        .all();
      const visible = filterVisible(ctx, "invoices", rows);
      return { data: { rows: visible, total: visible.length } };
    }
    if (isOwedPick(input)) {
      const ids = owedInvoicePick(ctx, input);
      const rows = invoiceListRowsByIds(ctx.db, ids);
      const named = new Map(
        ids.length
          ? ctx.db
              .all<{ source_id: string; name: string }>(
                sql`select ${invoices.sourceId} as source_id, ${invoiceClientNameSql} as name from ${invoices} where ${inJsonArray(invoices.sourceId, ids)}`,
              )
              .map((r) => [r.source_id, r.name])
          : [],
      );
      return {
        data: {
          rows: rows.map((r) => ({
            ...r,
            clientName: named.get(String((r as { sourceId?: unknown }).sourceId)) ?? "",
          })),
          // One page of the picker: how many matched isn't counted (it would read every match).
          total: rows.length,
        },
      };
    }
    const { matching, all, active, archivedOwed, base, today, kpiCurrency } = matchingInvoices(
      ctx,
      input,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 30;
    const listed = matching.slice(offset, offset + limit);
    const page = listed.map((r) => r.sourceId);
    // Each row's client name, as the list shows it (an invoice picker labels rows with it).
    const clientNameOf = new Map(listed.map((r) => [r.sourceId, r.clientName]));
    const recent = [...active]
      .sort((a, b) => (b.createDate ?? "").localeCompare(a.createDate ?? ""))
      .slice(0, 4)
      .map((r) => r.sourceId);
    const currencies = Array.from(
      new Set([base, ...all.map((r) => (r.currencyCode || base).toUpperCase())]),
    ).sort();
    return {
      data: {
        rows: invoiceListRowsByIds(ctx.db, page).map((r) => ({
          ...r,
          clientName: clientNameOf.get(String((r as { sourceId?: unknown }).sourceId)) ?? "",
        })),
        total: matching.length,
        totals: {
          currency: kpiCurrency,
          ...invoiceListTotals(active, archivedOwed, kpiCurrency, today, base),
        },
        currencies,
        recent: invoiceListRowsByIds(ctx.db, recent),
        hasArchived: all.some((r) => viewOf(r) !== "active"),
        today,
      },
    };
  },
});

/** Most invoices one bulk archive, restore or delete changes. */
export const MAX_BULK_INVOICES = 5000;

export const BulkInvoicesInput = z
  .object({
    action: z.enum(["archive", "restore", "delete"]),
    /** These invoices… */
    sourceIds: z.array(z.string().trim().min(1).max(200)).max(MAX_BULK_INVOICES).optional(),
    /**
     * …or every invoice the list matches ("Select all N matching"): the list's filters, how many
     * matched when they were selected, and the ones unticked since. The list is matched again here
     * and the action refused if it no longer has `total` invoices.
     */
    allMatching: z
      .object({
        filters: InvoicesPageInput.omit({ offset: true, limit: true, all: true }),
        total: z.number().int().min(0),
        excluded: z.array(z.string().trim().min(1).max(200)).max(MAX_BULK_INVOICES).default([]),
      })
      .optional(),
  })
  .refine((v) => Boolean(v.sourceIds) !== Boolean(v.allMatching), {
    message: "Send either sourceIds or allMatching",
  });

/**
 * POST /api/invoices/bulk: archive, restore or delete many invoices. Each one goes through the
 * same op as on its own (permissions, own-records scope, Lock Date, audit, payments block delete).
 * Invoices already in that state are skipped (restoring an active invoice is not a restore), and
 * the answer says how many really changed.
 */
export const bulkInvoices = defineOp({
  access: "session",
  input: BulkInvoicesInput,
  run: async (ctx, input) => {
    let targets: InvoiceListRow[];
    if (input.allMatching) {
      const { matching } = matchingInvoices(ctx, input.allMatching.filters);
      if (matching.length !== input.allMatching.total)
        throw new OpError(
          409,
          `The list changed since you selected all ${input.allMatching.total.toLocaleString("en-US")} invoices (${matching.length.toLocaleString("en-US")} match now). Nothing was changed: select them again.`,
          { listChanged: true, total: matching.length },
        );
      const excluded = new Set(input.allMatching.excluded);
      targets = matching.filter((r) => !excluded.has(r.sourceId));
    } else {
      const byId = new Map(invoiceListRows(ctx).map((r) => [r.sourceId, r]));
      targets = [...new Set(input.sourceIds)].map(
        (id) => byId.get(id) ?? ({ sourceId: id } as InvoiceListRow),
      );
    }
    if (targets.length > MAX_BULK_INVOICES)
      throw new OpError(400, `Choose up to ${MAX_BULK_INVOICES} invoices at once`);
    // Each invoice's own op reports its failure here, not as this request's status.
    const inner: OpContext = { ...ctx, setStatus: () => {} };
    let done = 0;
    let skipped = 0;
    const failed: Array<{ sourceId: string; invoiceNumber: string | null; error: string }> = [];
    for (const row of targets) {
      const vis = row.visibilityState === undefined ? null : viewOf(row);
      const already =
        (input.action === "archive" && vis === "archived") ||
        (input.action === "restore" && vis === "active") ||
        (input.action === "delete" && vis === "deleted");
      if (already) {
        skipped++;
        continue;
      }
      try {
        if (input.action === "archive") {
          await updateResource.run(inner, {
            resource: "invoices",
            sourceId: row.sourceId,
            body: { visibilityState: 2 },
          });
        } else if (input.action === "delete") {
          await removeResource.run(inner, { resource: "invoices", sourceId: row.sourceId });
        } else {
          const result = (await resourceAction.run(inner, {
            resource: "invoices",
            sourceId: row.sourceId,
            action: "restore",
            body: {},
          })) as { ok?: boolean; error?: unknown };
          if (result && result.ok === false)
            throw new Error(String(result.error ?? "Not restored"));
        }
        done++;
      } catch (err) {
        failed.push({
          sourceId: row.sourceId,
          invoiceNumber: row.invoiceNumber ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ok: true as const, action: input.action, done, skipped, failed };
  },
});

// ---------------------------------------------------------------------------
// Payments (Invoice Payments and Checkout Link Payments)
// ---------------------------------------------------------------------------

export const PaymentsPageInput = z.object({
  view: z.enum(["active", "archived", "deleted"]).optional(),
  q: text,
  clientOrInvoice: text,
  method: text,
  currency: z.string().trim().max(10).optional(),
  dateFrom: isoDate,
  dateTo: isoDate,
  checkout: z.boolean().optional(),
  sort: z.enum(["client_invoice", "date", "type_gateway", "amount"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  all: z.boolean().optional(),
});

/** Every payment the member may see, as the few columns the list needs. */
function paymentListRows(ctx: OpContext): PaymentListRow[] {
  const { db } = ctx;
  const names = clientNames(ctx);
  const json = (path: string) =>
    sql<unknown>`case when json_valid(${payments.rawJson}) then json_extract(${payments.rawJson}, ${path}) end`;
  const rows = db
    .select({
      sourceId: payments.sourceId,
      invoiceSourceId: payments.invoiceSourceId,
      clientSourceId: payments.clientSourceId,
      type: payments.type,
      gateway: payments.gateway,
      note: payments.note,
      orderId: payments.orderId,
      transactionId: payments.transactionId,
      orderJson: payments.orderJson,
      amount: payments.amount,
      currencyCode: payments.currencyCode,
      date: payments.date,
      visibilityState: payments.visibilityState,
      invoiceNumber: sql<
        string | null
      >`(select i.invoice_number from ${invoices} i where i.source_id = ${payments.invoiceSourceId})`,
      rawNote: json("$.note"),
      rawNotes: json("$.notes"),
      rawGateway: json("$.gateway"),
      rawOrder: json("$.order"),
      rawCheckout: sql<unknown>`coalesce(${json("$.checkoutLinkId")}, ${json("$.checkout_link_id")})`,
    })
    .from(payments)
    // The order the list had before any sort (ties keep it).
    .orderBy(desc(payments.date), desc(payments.id))
    .all();
  return filterVisible(ctx, "payments", rows).map((p) => {
    const raw = {
      note: p.rawNote,
      notes: p.rawNotes,
      gateway: p.rawGateway,
      order: p.rawOrder,
      checkoutLinkId: p.rawCheckout,
    };
    const shown = { ...p, rawJson: raw };
    return {
      sourceId: p.sourceId,
      invoiceSourceId: p.invoiceSourceId,
      clientSourceId: p.clientSourceId,
      type: p.type,
      amount: p.amount,
      currencyCode: p.currencyCode,
      date: p.date,
      visibilityState: p.visibilityState,
      clientName: names.get(p.clientSourceId ?? "") ?? "",
      invoiceNumber: p.invoiceNumber ?? null,
      note: paymentNote(shown),
      gatewayName: paymentGatewayInfo(shown).gatewayName ?? "",
      checkout: isCheckoutLinkPayment(shown),
    };
  });
}

export const paymentsPage = defineOp({
  access: "session",
  input: PaymentsPageInput,
  run: (ctx, input) => {
    const base = loadReportBusinessInfo(ctx.db).baseCurrency.toUpperCase();
    const every = paymentListRows(ctx);
    const matching = sortPaymentList(
      filterPaymentList(every, { ...input, defaultCurrency: base }),
      input.sort ?? "date",
      input.dir === "asc" ? 1 : -1,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };
    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30));
    const byId = new Map(page.map((r) => [r.sourceId, r]));
    const full = ctx.db
      .select()
      .from(payments)
      .where(
        inJsonArray(
          payments.sourceId,
          page.map((r) => r.sourceId),
        ),
      )
      .all();
    const fullById = new Map(full.map((r) => [r.sourceId, r]));
    return {
      data: {
        rows: page.flatMap((r) => {
          const row = fullById.get(r.sourceId);
          const listed = byId.get(r.sourceId)!;
          return row
            ? [{ ...row, clientName: listed.clientName, invoiceNumber: listed.invoiceNumber }]
            : [];
        }),
        total: matching.length,
        currencies: Array.from(
          new Set([base, ...every.map((r) => (r.currencyCode || base).toUpperCase())]),
        ).sort(),
        methods: Array.from(new Set(every.map((r) => (r.type ?? "").trim()).filter(Boolean))).sort(
          (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }),
        ),
        hasHidden: every.some((r) => Number(r.visibilityState ?? 0) !== 0),
      },
    };
  },
});

/** Each client's name as the lists show it. */
function clientNames(ctx: OpContext): Map<string, string> {
  return new Map(
    ctx.db
      .select({
        sourceId: clients.sourceId,
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
      })
      .from(clients)
      .all()
      .map((c) => [
        c.sourceId,
        c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          c.sourceId,
      ]),
  );
}

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

export const ExpensesPageInput = z.object({
  view: z.enum(["active", "archived", "deleted"]).optional(),
  q: text,
  category: text,
  archived: z.enum(["include", ""]).optional(),
  client: text,
  billable: z.enum(["billable", "non-billable", ""]).optional(),
  receipt: z.enum(["with-receipt", "no-receipt", ""]).optional(),
  dateFrom: isoDate,
  dateTo: isoDate,
  merchant: text,
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/)
    .optional(),
  sort: z.enum(["merchant", "date", "amount"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  all: z.boolean().optional(),
});

/** Every expense the member may see, as the few columns the list needs. */
function expenseListRows(ctx: OpContext): ExpenseListRow[] {
  const names = clientNames(ctx);
  const own = scopedExpensesSql(ctx, "e");
  const raw = (path: string) =>
    `CASE WHEN json_valid(e.raw_json) THEN json_extract(e.raw_json, '${path}') END`;
  const rows = ctx.sqlite
    .prepare(
      `SELECT
         e.source_id, e.vendor, e.notes, e.amount, e.currency_code, e.date, e.client_source_id,
         e.billable, e.has_receipt, coalesce(e.visibility_state, 0) AS vis,
         coalesce(
           nullif(c.category, ''),
           nullif(cast(${raw("$.category_name")} AS text), ''),
           (SELECT category FROM expense_categories WHERE source_id = cast(${raw("$.categoryid")} AS text))
         ) AS category_name,
         pc.category AS category_parent,
         EXISTS (SELECT 1 FROM expense_attachments ea WHERE ea.expense_source_id = e.source_id)
           OR coalesce(${raw("$.has_receipt")}, 0) IN (1, 'true')
           OR coalesce(json_array_length(CASE WHEN json_valid(e.raw_json) AND json_type(e.raw_json, '$.attachment') = 'array' THEN json_extract(e.raw_json, '$.attachment') END), 0) > 0
           AS any_receipt
       FROM expenses e
       LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
       LEFT JOIN expense_categories pc ON pc.source_id = c.parent_source_id
       ${own ? `WHERE ${own.clause}` : ""}
       ORDER BY e.date DESC, e.updated_at DESC, e.id DESC`,
    )
    .all(...(own?.params ?? [])) as Array<{
    source_id: string;
    vendor: string | null;
    notes: string | null;
    amount: string | null;
    currency_code: string | null;
    date: string | null;
    client_source_id: string | null;
    billable: number | null;
    has_receipt: number | null;
    vis: number;
    category_name: string | null;
    category_parent: string | null;
    any_receipt: number;
  }>;
  const base = loadReportBusinessInfo(ctx.db).baseCurrency;
  return rows.map((e) => ({
    sourceId: e.source_id,
    vendor: e.vendor ?? "",
    notes: e.notes ?? "",
    amount: e.amount,
    currencyCode: e.currency_code || base,
    date: e.date,
    clientSourceId: e.client_source_id,
    clientName: names.get(e.client_source_id ?? "") ?? "",
    categoryName:
      !e.category_name || isUncategorizedName(e.category_name)
        ? UNCATEGORIZED_LABEL
        : e.category_name,
    categoryParent: e.category_parent ?? "",
    billable: Boolean(e.billable),
    hasReceipt: Boolean(e.has_receipt) || Boolean(e.any_receipt),
    visibilityState: Number(e.vis ?? 0),
  }));
}

export const expensesPage = defineOp({
  access: "session",
  input: ExpensesPageInput,
  run: (ctx, input) => {
    const every = expenseListRows(ctx);
    const matching = sortExpenseList(
      filterExpenseList(every, input),
      input.sort ?? "date",
      input.dir === "asc" ? 1 : -1,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };
    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30)).map((r) => r.sourceId);
    const active = every.filter((e) => e.visibilityState === 0);
    // How many (not deleted) expenses use each category, for Manage Categories.
    const categoryUsage: Record<string, number> = {};
    for (const r of ctx.sqlite
      .prepare(
        "SELECT category_source_id AS id, count(*) AS n FROM expenses WHERE coalesce(visibility_state, 0) <> 1 AND category_source_id IS NOT NULL GROUP BY category_source_id",
      )
      .all() as Array<{ id: string; n: number }>)
      categoryUsage[r.id] = r.n;
    const newest = [...active].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
    // Merchants already used, most recent first, each once (the Merchant field's suggestions).
    const seen = new Set<string>();
    const merchants: string[] = [];
    for (const e of newest) {
      const name = e.vendor.trim();
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      merchants.push(name);
      if (merchants.length >= 200) break;
    }
    return {
      data: {
        rows: expenseRowsByIds(ctx, page),
        total: matching.length,
        recent: expenseRowsByIds(
          ctx,
          newest.slice(0, 4).map((e) => e.sourceId),
        ),
        categoryUsage,
        merchants,
        currencies: Array.from(new Set(every.map((e) => e.currencyCode.toUpperCase()))).sort(),
        hasExpenses: every.length > 0,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Time Tracking (the All list, and the entries a calendar shows)
// ---------------------------------------------------------------------------

export const TimeEntriesPageInput = z.object({
  member: text,
  q: text,
  status: z.enum(["Billed", "Unbilled", "Billable", "Non-Billable"]).optional(),
  project: text,
  /** The calendar's days: every entry from `from` to `to`, whole (`window`). */
  from: isoDate,
  to: isoDate,
  window: z.boolean().optional(),
  /** The day of the member's latest entry before this day (Copy last timesheet's rows). */
  latestBefore: isoDate,
  sort: z.enum(["date", "clientProject", "serviceNote", "durationStatus"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  all: z.boolean().optional(),
});

/** Every time entry the member may see, as the few columns the list needs. */
function timeEntryListRows(
  ctx: OpContext,
  between?: { from?: string; to?: string },
): TimeEntryListRow[] {
  const { db } = ctx;
  const clientName = clientNames(ctx);
  const projectsById = new Map(
    db
      .select({
        sourceId: projects.sourceId,
        title: projects.title,
        clientSourceId: projects.clientSourceId,
      })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const serviceTitle = new Map(
    db
      .select({ sourceId: services.sourceId, title: services.name })
      .from(services)
      .all()
      .map((s) => [s.sourceId, s.title ?? s.sourceId]),
  );
  const raw = (path: string) =>
    `CASE WHEN json_valid(t.raw_json) THEN json_extract(t.raw_json, '${path}') END`;
  const day = `substr(coalesce(${raw("$.local_started_at")}, ${raw("$.started_at")}, t.started_at, ${raw("$.created_at")}, ''), 1, 10)`;
  const where: string[] = [];
  const params: string[] = [];
  if (between?.from) {
    where.push(`${day} >= ?`);
    params.push(between.from);
  }
  if (between?.to) {
    where.push(`${day} <= ?`);
    params.push(between.to);
  }
  const rows = ctx.sqlite
    .prepare(
      `SELECT t.source_id, coalesce(t.identity_source_id, cast(${raw("$.identity_id")} AS text), '') AS identity,
         ${day} AS day, t.client_source_id, t.project_source_id, t.service_source_id,
         coalesce(t.note, ${raw("$.note")}, '') AS note, coalesce(t.duration, ${raw("$.duration")}, 0) AS duration,
         coalesce(t.billed, ${raw("$.billed")}, 0) AS billed, coalesce(t.billable, ${raw("$.billable")}, 1) AS billable,
         ${raw("$.service_name")} AS service_name
       FROM time_entries t
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY t.started_at DESC, t.id DESC`,
    )
    .all(...params) as Array<{
    source_id: string;
    identity: string;
    day: string;
    client_source_id: string | null;
    project_source_id: string | null;
    service_source_id: string | null;
    note: string;
    duration: number;
    billed: number;
    billable: number;
    service_name: string | null;
  }>;
  const listed = rows.map((t) => {
    const project = t.project_source_id ? projectsById.get(t.project_source_id) : undefined;
    const client = t.client_source_id || project?.clientSourceId || "";
    return {
      sourceId: t.source_id,
      identitySourceId: t.identity,
      date: t.day,
      clientSourceId: t.client_source_id,
      projectSourceId: t.project_source_id,
      serviceSourceId: t.service_source_id,
      clientName: client ? (clientName.get(client) ?? "") : "",
      projectName: t.project_source_id ? (project?.title ?? "Unknown project") : "No project",
      serviceName:
        t.service_name ||
        (t.service_source_id
          ? (serviceTitle.get(t.service_source_id) ?? "Unknown service")
          : "No service"),
      note: String(t.note ?? ""),
      duration: Number(t.duration) || 0,
      billed: Boolean(Number(t.billed)) || String(t.billed) === "true",
      billable: !(t.billable === 0 || String(t.billable) === "false"),
    };
  });
  return filterVisible(ctx, "timeEntries", listed);
}

export const timeEntriesPage = defineOp({
  access: "session",
  input: TimeEntriesPageInput,
  run: (ctx, input) => {
    if (input.window) {
      // A calendar's days: whole entries, the member's only.
      const ids = filterTimeEntryList(timeEntryListRows(ctx, { from: input.from, to: input.to }), {
        member: input.member,
      }).map((r) => r.sourceId);
      return { data: { rows: timeEntryListRowsByIds(ctx.db, ids), total: ids.length } };
    }
    const every = timeEntryListRows(ctx);
    const mine = filterTimeEntryList(every, { member: input.member });
    const matching = sortTimeEntryList(
      filterTimeEntryList(mine, input),
      input.sort ?? "date",
      input.dir === "asc" ? 1 : -1,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };
    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30)).map((r) => r.sourceId);
    let latest = "";
    let latestBefore = "";
    for (const e of mine) {
      if (e.date > latest) latest = e.date;
      if (input.latestBefore && e.date < input.latestBefore && e.date > latestBefore)
        latestBefore = e.date;
    }
    return {
      data: {
        rows: timeEntryListRowsByIds(ctx.db, page),
        total: matching.length,
        latestDate: latest || null,
        latestBefore: latestBefore || null,
        // Everyone whose time is listed (a former member too), for "Hours Logged By".
        memberIds: Array.from(new Set(every.map((e) => e.identitySourceId).filter(Boolean))),
        hasEntries: every.length > 0,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Online Payments (gateway orders, or the payments that carry gateway data)
// ---------------------------------------------------------------------------

export const OnlinePaymentsPageInput = z.object({
  status: z.enum(ONLINE_STATUSES).optional(),
  q: text,
  currency: z.string().trim().max(10).optional(),
  dateFrom: isoDate,
  dateTo: isoDate,
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /** Every matching transaction (export). */
  all: z.boolean().optional(),
});

/**
 * Every online transaction the member may see: the stored gateway orders, or, in books with none
 * (an import), the recorded payments that carry gateway data. Matched to their client's name and
 * invoice number here, so the page never reads every payment, client and invoice (#488).
 */
function onlineTransactions(ctx: OpContext): OnlineTx[] {
  const names = clientNames(ctx);
  const raw = (path: string) =>
    `CASE WHEN json_valid(o.raw_json) THEN json_extract(o.raw_json, '${path}') END`;
  const orders = ctx.sqlite
    .prepare(
      `SELECT o.source_id, o.payment_source_id, o.invoice_source_id, o.client_source_id, o.gateway,
         o.charge_id, o.transaction_date, o.status, o.amount, o.fee_amount, o.net_amount,
         o.currency_code, ${raw("$.card_type")} AS card_type, ${raw("$.brand")} AS brand,
         ${raw("$.refunded_amount")} AS refunded_amount,
         (SELECT i.invoice_number FROM invoices i WHERE i.source_id = o.invoice_source_id) AS invoice_number
       FROM online_payment_orders o
       ORDER BY o.transaction_date DESC, o.id DESC`,
    )
    .all() as Array<Record<string, string | null>>;
  if (orders.length > 0) {
    const rows = orders.map((o) =>
      onlineTxFromOrder(
        {
          sourceId: String(o.source_id),
          paymentSourceId: o.payment_source_id,
          invoiceSourceId: o.invoice_source_id,
          clientSourceId: o.client_source_id,
          gateway: o.gateway,
          chargeId: o.charge_id,
          transactionDate: o.transaction_date,
          status: o.status,
          amount: o.amount,
          feeAmount: o.fee_amount,
          netAmount: o.net_amount,
          currencyCode: o.currency_code,
          rawJson: {
            card_type: o.card_type,
            brand: o.brand,
            refunded_amount: o.refunded_amount,
          },
        },
        {
          clientName: names.get(o.client_source_id ?? "") ?? "",
          invoiceNumber: o.invoice_number,
        },
      ),
    );
    return filterVisible(ctx, "onlinePaymentOrders", rows);
  }
  // No stored orders: the active payments with gateway data (only those rows are read whole).
  const payRaw = (path: string) =>
    `CASE WHEN json_valid(p.raw_json) THEN json_extract(p.raw_json, '${path}') END`;
  const fromPayments = ctx.sqlite
    .prepare(
      `SELECT p.source_id, p.invoice_source_id, p.client_source_id, p.gateway, p.order_id,
         p.transaction_id, p.order_json, p.amount, p.currency_code, p.date, p.raw_json,
         (SELECT i.invoice_number FROM invoices i WHERE i.source_id = p.invoice_source_id) AS invoice_number
       FROM payments p
       WHERE coalesce(p.visibility_state, 0) NOT IN (1, 2)
         AND (nullif(trim(p.gateway), '') IS NOT NULL OR p.order_id IS NOT NULL
           OR p.order_json IS NOT NULL OR ${payRaw("$.gateway")} IS NOT NULL
           OR ${payRaw("$.order")} IS NOT NULL)
       ORDER BY p.date DESC, p.id DESC`,
    )
    .all() as Array<Record<string, string | null>>;
  const rows = fromPayments.flatMap((p) => {
    const tx = onlineTxFromPayment(
      {
        sourceId: String(p.source_id),
        invoiceSourceId: p.invoice_source_id,
        clientSourceId: p.client_source_id,
        gateway: p.gateway,
        orderId: p.order_id,
        transactionId: p.transaction_id,
        orderJson: p.order_json,
        amount: p.amount,
        currencyCode: p.currency_code,
        date: p.date,
        rawJson: p.raw_json,
      },
      {
        clientName: names.get(p.client_source_id ?? "") ?? "",
        invoiceNumber: p.invoice_number,
      },
    );
    return tx ? [tx] : [];
  });
  return filterVisible(ctx, "payments", rows);
}

export const onlinePaymentsPage = defineOp({
  access: "session",
  input: OnlinePaymentsPageInput,
  run: (ctx, input) => {
    const every = onlineTransactions(ctx);
    const matching = sortOnlineTx(filterOnlineTx(every, input), input.dir === "asc");
    if (input.all) return { data: { rows: matching, total: matching.length } };
    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30));
    // The page's orders whole (their raw JSON: fees converted from another currency, refunds).
    const orderIds = page
      .filter((tx) => tx.paymentSourceId !== tx.sourceId)
      .map((tx) => tx.sourceId);
    const rawById = new Map(
      ctx.db
        .select({ sourceId: onlinePaymentOrders.sourceId, rawJson: onlinePaymentOrders.rawJson })
        .from(onlinePaymentOrders)
        .where(inJsonArray(onlinePaymentOrders.sourceId, orderIds))
        .all()
        .map((o) => [o.sourceId, o.rawJson]),
    );
    return {
      data: {
        rows: page.map((tx) => {
          const raw = rawById.get(tx.sourceId);
          return raw && typeof raw === "object" ? { ...tx, rawJson: raw } : tx;
        }),
        total: matching.length,
        summary: onlineTxSummary(every),
      },
    };
  },
});
