/**
 * The Estimates and Bills lists, filtered, sorted and paged on the server (large books: a big
 * FreshBooks import can hold tens of thousands). Each op reads every record as the few columns the
 * list filters on, applies the list's own rules (src/shared/estimate-list.ts,
 * src/shared/bill-list.ts), and sends one page of whole rows (the shape /api/resources sends) and
 * the total. With `all`, it sends every matching record as those few columns (select all, export).
 */
import { desc, sql } from "drizzle-orm";
import { z } from "zod";
import { billPayments, billVendors, bills, clients, estimates } from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import {
  filterEstimateList,
  estimateListStatus,
  sortEstimateList,
} from "../../shared/estimate-list";
import type { EstimateListRow } from "../../shared/estimate-list";
import { billListTotals, filterBillList, sortBillList } from "../../shared/bill-list";
import type { BillListRow } from "../../shared/bill-list";
import { billPaymentsToReview } from "../repositories/bill-tax";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { getResource } from "../repositories/resources";
import { filterVisible } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const text = z.string().trim().max(200).optional();
const view = z.enum(["active", "archived", "deleted"]).optional();
const paging = {
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /** Every matching record, as the few columns the list filters on (select all, export). */
  all: z.boolean().optional(),
};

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

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Estimates and Proposals
// ---------------------------------------------------------------------------

export const EstimatesPageInput = z.object({
  view,
  q: text,
  status: text,
  client: text,
  currency: z.string().trim().max(10).optional(),
  docType: z.enum(["estimate", "proposal", ""]).optional(),
  sort: z.enum(["client", "date", "amount"]).optional(),
  ...paging,
});

/** Proposal sections that have a title or text (src/client/pages/documents/portal-data.ts). */
function hasProposalSections(value: unknown): boolean {
  const src = parseJson(value);
  if (Array.isArray(src))
    return src.some(
      (s) =>
        s &&
        typeof s === "object" &&
        (String((s as Record<string, unknown>).title ?? "").trim() ||
          String((s as Record<string, unknown>).content ?? "").trim()),
    );
  if (src && typeof src === "object")
    return Object.values(src).some((v) => typeof v === "string" && v.trim());
  return false;
}

/** Every estimate the member may see, as the few columns the list needs. */
function estimateListRows(ctx: OpContext): EstimateListRow[] {
  const names = clientNames(ctx);
  const base = loadReportBusinessInfo(ctx.db).baseCurrency;
  const json = (path: string) =>
    sql<unknown>`case when json_valid(${estimates.rawJson}) then json_extract(${estimates.rawJson}, ${path}) end`;
  const rows = ctx.db
    .select({
      sourceId: estimates.sourceId,
      clientSourceId: estimates.clientSourceId,
      estimateNumber: estimates.estimateNumber,
      status: estimates.status,
      uiStatus: sql<
        string | null
      >`coalesce(nullif(${estimates.uiStatus}, ''), nullif(${estimates.v3Status}, ''), nullif(${estimates.status}, ''), 'draft')`,
      amount: estimates.amount,
      currencyCode: estimates.currencyCode,
      createDate: estimates.createDate,
      updatedAt: estimates.updatedAt,
      visibilityState: estimates.visibilityState,
      rawDisplayStatus: json("$.display_status"),
      rawOrganization: sql<unknown>`coalesce(${json("$.current_organization")}, ${json("$.organization")})`,
      description: sql<string | null>`coalesce(
        nullif(trim(cast(${json("$.description")} as text)), ''),
        (select coalesce(nullif(trim(cast(json_extract(l.value, '$.description') as text)), ''),
                         nullif(trim(cast(json_extract(l.value, '$.name') as text)), ''))
           from json_each(case when json_valid(${estimates.rawJson}) and json_type(${estimates.rawJson}, '$.lines') = 'array'
                          then json_extract(${estimates.rawJson}, '$.lines') else '[]' end) l
          where coalesce(nullif(trim(cast(json_extract(l.value, '$.description') as text)), ''),
                         nullif(trim(cast(json_extract(l.value, '$.name') as text)), '')) is not null
          order by cast(l.key as integer) limit 1))`,
      docType: json("$.documentType"),
      rawType: json("$.type"),
      richProposal: json("$.rich_proposal"),
      sections: sql<unknown>`coalesce(${json("$.proposalSections")}, ${json("$.proposal_sections")})`,
    })
    .from(estimates)
    // The order the list had before any sort (ties keep it).
    .orderBy(desc(estimates.createDate), desc(estimates.id))
    .all();
  return filterVisible(ctx, "estimates", rows).map((e) => ({
    sourceId: e.sourceId,
    clientSourceId: e.clientSourceId,
    clientName:
      names.get(e.clientSourceId ?? "") ||
      (typeof e.rawOrganization === "string" ? e.rawOrganization : ""),
    estimateNumber: e.estimateNumber ?? e.sourceId,
    description: e.description ?? "",
    status: estimateListStatus({
      uiStatus: e.uiStatus,
      status: e.status,
      rawDisplayStatus: e.rawDisplayStatus,
    }),
    amount: e.amount,
    currencyCode: (e.currencyCode || base).toUpperCase(),
    createDate: e.createDate,
    updatedAt: e.updatedAt,
    proposal:
      e.docType === "proposal" ||
      e.rawType === "proposal" ||
      Boolean(e.richProposal) ||
      hasProposalSections(e.sections),
    visibilityState: Number(e.visibilityState ?? 0),
  }));
}

function estimatesByIds(ctx: OpContext, ids: string[]): unknown[] {
  return ids.flatMap((id) => {
    const row = getResource(ctx.db, "estimates", id);
    return row ? [row] : [];
  });
}

export const estimatesPage = defineOp({
  access: "session",
  input: EstimatesPageInput,
  run: (ctx, input) => {
    const every = estimateListRows(ctx);
    const matching = sortEstimateList(
      filterEstimateList(every, input),
      input.sort ?? "date",
      input.dir === "asc" ? 1 : -1,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };
    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30)).map((r) => r.sourceId);
    const recent = every
      .filter((e) => e.visibilityState === 0)
      .sort((a, b) =>
        (b.createDate ?? b.updatedAt ?? "").localeCompare(a.createDate ?? a.updatedAt ?? ""),
      )
      .slice(0, 4)
      .map((e) => e.sourceId);
    return {
      data: {
        rows: estimatesByIds(ctx, page),
        total: matching.length,
        recent: estimatesByIds(ctx, recent),
      },
    };
  },
});

export const EstimatesRecentInput = z.object({
  limit: z.number().int().min(1).max(20).optional(),
});

/**
 * The estimates and proposals created most recently (newest first, deleted ones left out), whole:
 * New Estimate's Create from Recent… lists them, and a new estimate takes its Terms from the first
 * (FreshBooks: "Terms are remembered from the last estimate created").
 */
export const estimatesRecent = defineOp({
  access: "session",
  input: EstimatesRecentInput,
  run: (ctx, input) => {
    const limit = input.limit ?? 10;
    const rows = ctx.db
      .select({
        sourceId: estimates.sourceId,
        clientSourceId: estimates.clientSourceId,
        visibilityState: estimates.visibilityState,
      })
      .from(estimates)
      // Creation order: the row id, so an estimate dated in the past still counts as the newest.
      .orderBy(desc(estimates.id))
      .all()
      .filter((e) => Number(e.visibilityState ?? 0) !== 1);
    const ids = filterVisible(ctx, "estimates", rows)
      .slice(0, limit)
      .map((e) => e.sourceId);
    return { data: estimatesByIds(ctx, ids) };
  },
});

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

export const BillsPageInput = z.object({
  view,
  q: text,
  status: text,
  sort: z.enum(["vendor", "date", "amount"]).optional(),
  ...paging,
});

type BillColumns = {
  sourceId: string;
  vendorSourceId: string | null;
  billNumber: string | null;
  notes: string | null;
  status: string | null;
  amount: string | null;
  paidAmount: string | null;
  outstandingAmount: string | null;
  currencyCode: string | null;
  issueDate: string | null;
  dueDate: string | null;
  visibilityState: number | null;
  rawVendor: unknown;
  rawNumber: unknown;
  rawNotes: unknown;
  rawCurrency: unknown;
  rawDue: unknown;
  rawAmount: unknown;
  rawPaid: unknown;
};

/** Every bill the member may see, as the few columns the list and its totals need. */
function billColumns(ctx: OpContext): BillColumns[] {
  const json = (path: string) =>
    sql<unknown>`case when json_valid(${bills.rawJson}) then json_extract(${bills.rawJson}, ${path}) end`;
  const rows = ctx.db
    .select({
      sourceId: bills.sourceId,
      vendorSourceId: bills.vendorSourceId,
      billNumber: bills.billNumber,
      notes: bills.notes,
      status: bills.status,
      amount: bills.amount,
      paidAmount: bills.paidAmount,
      outstandingAmount: bills.outstandingAmount,
      currencyCode: bills.currencyCode,
      issueDate: bills.issueDate,
      dueDate: bills.dueDate,
      visibilityState: bills.visibilityState,
      rawVendor: json("$.vendor"),
      rawNumber: json("$.bill_number"),
      rawNotes: json("$.notes"),
      rawCurrency: sql<unknown>`coalesce(${json("$.currency")}, ${json("$.currency_code")})`,
      rawDue: json("$.due_date"),
      rawAmount: json("$.amount"),
      rawPaid: json("$.amount_paid"),
    })
    .from(bills)
    .orderBy(desc(bills.issueDate), desc(bills.id))
    .all();
  return filterVisible(ctx, "bills", rows);
}

/** The bill as the money rules read it (src/shared/bill-list.ts). */
const billLike = (b: BillColumns) => ({
  status: b.status,
  amount: b.amount,
  paidAmount: b.paidAmount,
  outstandingAmount: b.outstandingAmount,
  currencyCode: b.currencyCode,
  dueDate: b.dueDate,
  rawJson: {
    currency: b.rawCurrency,
    due_date: b.rawDue,
    amount: b.rawAmount,
    amount_paid: b.rawPaid,
  },
});

/** Whole bills in the order given, as GET /api/resources/bills lists them, with their payments. */
function billsByIds(
  ctx: OpContext,
  ids: string[],
  review: Map<string, { reason: string }>,
): unknown[] {
  if (ids.length === 0) return [];
  return ids.flatMap((id) => {
    const bill = getResource(ctx.db, "bills", id) as
      | (Record<string, unknown> & {
          billNumber?: string | null;
          notes?: string | null;
          sourceId: string;
          outstandingAmount?: string | null;
          payments?: Array<Record<string, unknown> & { sourceId: string }>;
        })
      | undefined;
    if (!bill) return [];
    return [
      {
        ...bill,
        title: bill.billNumber || bill.notes || `Bill ${bill.sourceId}`,
        sourceNumber: bill.billNumber,
        balance: bill.outstandingAmount,
        payments: (bill.payments ?? []).map((p) => ({
          ...p,
          needsReview: review.has(p.sourceId),
          reviewReason: review.get(p.sourceId)?.reason ?? null,
        })),
      },
    ];
  });
}

export const billsPage = defineOp({
  access: "session",
  input: BillsPageInput,
  run: (ctx, input) => {
    const info = loadReportBusinessInfo(ctx.db);
    const base = info.baseCurrency.toUpperCase();
    const today = businessToday(info);
    const vendorNames = new Map(
      ctx.db
        .select({ sourceId: billVendors.sourceId, name: billVendors.name })
        .from(billVendors)
        .all()
        .map((v) => [v.sourceId, v.name ?? ""]),
    );
    const every = billColumns(ctx);
    const listed: BillListRow[] = every.map((b) => ({
      sourceId: b.sourceId,
      vendorName:
        vendorNames.get(b.vendorSourceId ?? "") ||
        (typeof b.rawVendor === "string" ? b.rawVendor : "") ||
        "No vendor",
      billNumber: String(b.rawNumber ?? b.billNumber ?? ""),
      notes: String(b.rawNotes ?? b.notes ?? ""),
      status: String(b.status ?? "unpaid"),
      amount: b.amount,
      issueDate: b.issueDate,
      visibilityState: Number(b.visibilityState ?? 0),
    }));
    const matching = sortBillList(
      filterBillList(listed, input),
      input.sort ?? "date",
      input.dir === "asc" ? 1 : -1,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };

    // Stored payments that pay no bill (#257), and the open bills in their currencies to link
    // them to: never every payment and every bill.
    const toReview = billPaymentsToReview(ctx.db, base);
    const review = new Map(toReview.map((p) => [p.sourceId, p]));
    const reviewCurrencies = new Set(
      toReview.map((p) => String(p.currencyCode ?? "").toUpperCase()),
    );
    const openBillIds = reviewCurrencies.size
      ? every
          .filter(
            (b) =>
              Number(b.visibilityState ?? 0) === 0 &&
              reviewCurrencies.has(String(b.currencyCode ?? "").toUpperCase()) &&
              String(b.status ?? "").toLowerCase() !== "draft" &&
              Number(b.outstandingAmount ?? 0) > 0,
          )
          .map((b) => b.sourceId)
      : [];
    const reviewPayments = toReview.length
      ? ctx.db
          .select()
          .from(billPayments)
          .where(
            inJsonArray(
              billPayments.sourceId,
              toReview.map((p) => p.sourceId),
            ),
          )
          .all()
          .map((p) => ({
            ...p,
            needsReview: true,
            reviewProblem: review.get(p.sourceId)?.problem ?? null,
            reviewReason: review.get(p.sourceId)?.reason ?? null,
          }))
      : [];

    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30)).map((r) => r.sourceId);
    // Totals over every active bill the member may see, kept per currency (thousandths, #460).
    const active = every.filter((b) => Number(b.visibilityState ?? 0) === 0).map(billLike);
    return {
      data: {
        rows: billsByIds(ctx, page, review),
        total: matching.length,
        totals: billListTotals(active, today, base),
        review: {
          payments: reviewPayments,
          bills: billsByIds(ctx, openBillIds, review),
        },
        today,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Vendors: each vendor's open bills, without every bill (#492)
// ---------------------------------------------------------------------------

export const VendorBillsInput = z.object({
  /** One vendor's bills (the vendor's id): its bills, and older imported bills naming it. */
  vendor: text,
  /** The open bills of the vendor with this name (an expense's merchant), to pay from expenses. */
  vendorName: text,
  /** With vendorName or open: only bills in this currency. */
  currency: z.string().trim().max(10).optional(),
  /**
   * true: every vendor's open bills (Document inbox → Bill payment, where the receipt may not name
   * the vendor). Only open bills, never every bill.
   */
  open: z.boolean().optional(),
});

const normName = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

/**
 * GET /api/bills/vendors: what the Vendors page shows. With no vendor, the open bills' totals per
 * currency (cents) overall, per vendor id and per vendor name (older imported bills with no vendor
 * id). With `vendor`, that vendor's bills. With `vendorName`, its open bills (Mark as Bill Payment).
 * With `open=1`, every vendor's open bills (the Document inbox's bill payment).
 */
export const vendorBills = defineOp({
  access: "session",
  input: VendorBillsInput,
  run: (ctx, input) => {
    const info = loadReportBusinessInfo(ctx.db);
    const base = info.baseCurrency.toUpperCase();
    const today = businessToday(info);
    const vendors = ctx.db
      .select({ sourceId: billVendors.sourceId, name: billVendors.name })
      .from(billVendors)
      .all();
    const vendorName = new Map(vendors.map((v) => [v.sourceId, v.name ?? ""]));
    const every = billColumns(ctx);
    if (input.vendor) {
      const name = normName(vendorName.get(input.vendor));
      const ids = every
        .filter((b) =>
          b.vendorSourceId
            ? b.vendorSourceId === input.vendor
            : Boolean(name) && normName(b.rawVendor) === name,
        )
        .map((b) => b.sourceId);
      return { data: { rows: billsByIds(ctx, ids, new Map()) } };
    }
    if (input.vendorName || input.open) {
      const wanted = input.vendorName ? normName(input.vendorName) : null;
      const currency = (input.currency ?? "").toUpperCase();
      const ids = every
        .filter((b) => {
          const status = String(b.status ?? "").toLowerCase();
          const billVendor = b.vendorSourceId
            ? vendorName.get(b.vendorSourceId)
            : typeof b.rawVendor === "string"
              ? b.rawVendor
              : "";
          return (
            Number(b.visibilityState ?? 0) !== 1 &&
            status !== "draft" &&
            status !== "paid" &&
            (!currency || String(b.currencyCode || currency).toUpperCase() === currency) &&
            Number(b.outstandingAmount ?? b.amount ?? 0) > 0 &&
            (wanted === null || (wanted !== "" && normName(billVendor) === wanted))
          );
        })
        .map((b) => b.sourceId);
      return { data: { rows: billsByIds(ctx, ids, new Map()) } };
    }
    const active = every.filter((b) => Number(b.visibilityState ?? 0) === 0);
    const byVendor = new Map<string, BillColumns[]>();
    const byName = new Map<string, BillColumns[]>();
    for (const b of active) {
      const [map, key] = b.vendorSourceId
        ? [byVendor, b.vendorSourceId]
        : [byName, normName(b.rawVendor)];
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(b);
      map.set(key, list);
    }
    const outstanding = (list: BillColumns[]) =>
      billListTotals(list.map(billLike), today, base).outstanding;
    return {
      data: {
        totals: billListTotals(active.map(billLike), today, base),
        byVendor: Object.fromEntries(Array.from(byVendor, ([id, list]) => [id, outstanding(list)])),
        byName: Object.fromEntries(Array.from(byName, ([name, list]) => [name, outstanding(list)])),
      },
    };
  },
});
