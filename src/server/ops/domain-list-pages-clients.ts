/**
 * The Clients page filtered, sorted and paged on the server (large books: tens of thousands of
 * clients, hundreds of thousands of invoices). GET /api/clients/list reads every client, invoice and
 * credit note as a few columns, works out each client's balances (src/shared/client-balances.ts),
 * applies the list's rules (src/shared/client-list.ts) and sends one page of whole client rows with
 * their balances, the total, the cards' totals and the four most recently updated clients. With
 * `all`, every matching client as the few columns (select all), or whole (`full`, export).
 * `tab=emails` pages the Sent Emails tab the same way.
 */
import { desc, sql } from "drizzle-orm";
import { z } from "zod";
import { clientContacts, clients, creditNotes, invoices, sentEmails } from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import { computeClientBalances, thousandthsToAmount } from "../../shared/client-balances";
import type { ClientBalances } from "../../shared/client-balances";
import {
  balancesToJson,
  clientListKpis,
  clientListName,
  filterClientList,
  filterSentEmailList,
  sentEmailType,
  sortClientList,
  sortSentEmailList,
} from "../../shared/client-list";
import type { ClientListRow, SentEmailListRow } from "../../shared/client-list";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { seesClientBalances, withoutClientBalances } from "./client-balance-visibility";
import { filterVisible, visibleSentEmail } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const text = z.string().trim().max(200).optional();

export const ClientsPageInput = z.object({
  tab: z.enum(["clients", "emails"]).optional(),
  view: z.enum(["active", "archived", "deleted"]).optional(),
  q: text,
  company: text,
  contact: text,
  email: text,
  currency: z.string().trim().max(10).optional(),
  balanceStatus: z.enum(["overdue", "outstanding", "draft", "credit", "zero", ""]).optional(),
  /** The cards' currency (default: the business currency). */
  kpiCurrency: z.string().trim().max(10).optional(),
  sort: z
    .enum(["name", "note", "credit", "outstanding", "to", "subject", "type", "date", "status"])
    .optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /** Every matching client, as the few columns the list filters on (select all). */
  all: z.boolean().optional(),
  /** With `all`: whole client rows (export). */
  full: z.boolean().optional(),
});

const rawText = (path: string) =>
  sql<unknown>`case when json_valid(${clients.rawJson}) then json_extract(${clients.rawJson}, ${path}) end`;

/** Every client the member may see, as the few columns the list needs, with their balances. */
function clientListRows(ctx: OpContext, base: string, today: string) {
  const { db } = ctx;
  const rows = filterVisible(
    ctx,
    "clients",
    db
      .select({
        sourceId: clients.sourceId,
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
        phone: clients.phone,
        note: clients.note,
        rawNote: rawText("$.note"),
        currencyCode: clients.currencyCode,
        rawCurrency: rawText("$.currency_code"),
        visibilityState: clients.visibilityState,
        updatedAt: clients.updatedAt,
      })
      .from(clients)
      // The order the list had before any sort (ties keep it).
      .orderBy(desc(clients.updatedAt), desc(clients.id))
      .all(),
  );
  const currencyOf = new Map(
    rows.map((c) => [c.sourceId, String(c.currencyCode || c.rawCurrency || base).toUpperCase()]),
  );
  // Every invoice but deleted ones (archived unpaid invoices are still owed), and the credit notes
  // still in use, as the few columns the balances read.
  // Members without Invoices see no balances (#681): none of the invoices or credits are read.
  const showBalances = seesClientBalances(ctx);
  const owedInvoices = !showBalances
    ? []
    : filterVisible(
        ctx,
        "invoices",
        db
          .select({
            sourceId: invoices.sourceId,
            clientSourceId: invoices.clientSourceId,
            status: invoices.status,
            v3Status: invoices.v3Status,
            displayStatus: invoices.displayStatus,
            paymentStatus: invoices.paymentStatus,
            amount: invoices.amount,
            outstanding: invoices.outstanding,
            currencyCode: invoices.currencyCode,
            dueDate: invoices.dueDate,
            createDate: invoices.createDate,
            visibilityState: invoices.visibilityState,
          })
          .from(invoices)
          .where(sql`coalesce(${invoices.visibilityState}, 0) <> 1`)
          .all(),
      );
  const credits = !showBalances
    ? []
    : filterVisible(
        ctx,
        "creditNotes",
        db
          .select({
            sourceId: creditNotes.sourceId,
            clientSourceId: creditNotes.clientSourceId,
            status: creditNotes.status,
            amount: creditNotes.amount,
            remainingAmount: creditNotes.remainingAmount,
            currencyCode: creditNotes.currencyCode,
            visibilityState: creditNotes.visibilityState,
          })
          .from(creditNotes)
          .where(sql`coalesce(${creditNotes.visibilityState}, 0) = 0`)
          .all(),
      );
  const balances = computeClientBalances(
    owedInvoices,
    credits,
    today,
    (cid) => currencyOf.get(cid) ?? base,
  );
  // Active invoices per client (the delete warning).
  const invoiceCounts = new Map<string, number>();
  for (const inv of owedInvoices)
    if (
      inv.clientSourceId &&
      Number(inv.visibilityState ?? 0) === 0 &&
      (inv.status ?? "").toLowerCase() !== "deleted"
    )
      invoiceCounts.set(inv.clientSourceId, (invoiceCounts.get(inv.clientSourceId) ?? 0) + 1);
  const list: ClientListRow[] = rows.map((c) => ({
    sourceId: c.sourceId,
    organization: c.organization,
    firstName: c.firstName,
    lastName: c.lastName,
    email: c.email,
    phone: c.phone,
    note: String(c.note ?? c.rawNote ?? "").trim(),
    currency: currencyOf.get(c.sourceId) ?? base,
    visibilityState: Number(c.visibilityState ?? 0),
    updatedAt: c.updatedAt,
    balances: balancesToJson(balances.get(c.sourceId)),
  }));
  return { list, balances, invoiceCounts };
}

/** Whole client rows (with their contacts) for these ids, in this order, with their balances. */
function wholeClients(ctx: OpContext, listed: ClientListRow[]) {
  const ids = listed.map((r) => r.sourceId);
  const full = new Map(
    ctx.db
      .select()
      .from(clients)
      .where(inJsonArray(clients.sourceId, ids))
      .all()
      .map((c) => [c.sourceId, c]),
  );
  const contacts = new Map<string, Array<typeof clientContacts.$inferSelect>>();
  for (const ct of ctx.db
    .select()
    .from(clientContacts)
    .where(inJsonArray(clientContacts.clientSourceId, ids))
    .all()) {
    const list = contacts.get(ct.clientSourceId) ?? [];
    list.push(ct);
    contacts.set(ct.clientSourceId, list);
  }
  return listed.flatMap((r) => {
    const row = full.get(r.sourceId);
    if (!row) return [];
    if (!seesClientBalances(ctx))
      return [{ ...withoutClientBalances(row), contacts: contacts.get(r.sourceId) ?? [] }];
    return [{ ...row, contacts: contacts.get(r.sourceId) ?? [], balances: r.balances }];
  });
}

function sentEmailsPage(
  ctx: OpContext,
  input: z.infer<typeof ClientsPageInput>,
): { data: Record<string, unknown> } {
  const { db } = ctx;
  const raw = (path: string) =>
    sql<unknown>`case when json_valid(${sentEmails.rawJson}) then json_extract(${sentEmails.rawJson}, ${path}) end`;
  const rows = filterVisible(
    ctx,
    "sentEmails",
    db
      .select({
        sourceId: sentEmails.sourceId,
        id: sentEmails.id,
        clientSourceId: sentEmails.clientSourceId,
        entityType: sentEmails.entityType,
        toEmail: sentEmails.toEmail,
        subject: sentEmails.subject,
        status: sentEmails.status,
        sentAt: sentEmails.sentAt,
        rawClient: raw("$.clientSourceId"),
        rawClientName: raw("$.clientName"),
        rawTo: sql<unknown>`coalesce(${raw("$.to_email")}, ${raw("$.toEmail")}, ${raw("$.to")})`,
        rawSubject: raw("$.subject"),
        rawType: raw("$.type"),
        rawSent: sql<unknown>`coalesce(${raw("$.sent_at")}, ${raw("$.sentAt")})`,
        previewUrl: raw("$.preview_url"),
        attachment: raw("$.attachment_filename"),
      })
      .from(sentEmails)
      .orderBy(desc(sentEmails.sentAt), desc(sentEmails.id))
      .all(),
  );
  const names = new Map(
    filterVisible(
      ctx,
      "clients",
      db
        .select({
          sourceId: clients.sourceId,
          organization: clients.organization,
          firstName: clients.firstName,
          lastName: clients.lastName,
          email: clients.email,
        })
        .from(clients)
        .all(),
    ).map((c) => [c.sourceId, clientListName(c)]),
  );
  const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const listed: Array<SentEmailListRow & { rowId: number }> = rows.map((r) => {
    const cid = r.clientSourceId ?? (str(r.rawClient) || null);
    return {
      rowId: r.id,
      id: r.sourceId ?? String(r.id),
      clientSourceId: cid,
      clientName: (cid && names.get(cid)) || str(r.rawClientName) || "—",
      toEmail: str(r.toEmail) || str(r.rawTo) || "—",
      subject: str(r.subject) || str(r.rawSubject) || "(no subject)",
      type: sentEmailType(str(r.rawType) || str(r.entityType)),
      sentDate: str(r.sentAt) || str(r.rawSent),
      status: (r.status ?? "").toLowerCase() === "viewed" ? "Viewed" : "Sent",
      previewUrl: str(r.previewUrl) || null,
      attachmentFilename: str(r.attachment) || null,
    };
  });
  const matching = sortSentEmailList(
    filterSentEmailList(listed, input.q),
    (["to", "subject", "type", "date", "status"].includes(input.sort ?? "")
      ? input.sort
      : "date") as "to" | "subject" | "type" | "date" | "status",
    input.dir === "asc" ? 1 : -1,
  );
  const offset = input.offset ?? 0;
  const page = matching.slice(offset, offset + (input.limit ?? 30));
  // The message bodies of this page only.
  const bodies = new Map(
    db
      .select({
        id: sentEmails.id,
        body: sentEmails.body,
        rawBody: sql<unknown>`coalesce(${raw("$.body")}, ${raw("$.message")})`,
      })
      .from(sentEmails)
      .where(
        inJsonArray(
          sentEmails.id,
          page.map((e) => e.rowId),
        ),
      )
      .all()
      .map((b) => [b.id, str(b.body) || str(b.rawBody)]),
  );
  return {
    data: {
      rows: page.map(({ rowId, ...e }) =>
        visibleSentEmail(ctx, { ...e, body: bodies.get(rowId) ?? "" }),
      ),
      total: matching.length,
    },
  };
}

export const clientsPage = defineOp({
  access: "session",
  input: ClientsPageInput,
  run: (ctx, input) => {
    if (input.tab === "emails") return sentEmailsPage(ctx, input);
    const info = loadReportBusinessInfo(ctx.db);
    const base = info.baseCurrency.toUpperCase();
    const today = businessToday(info);
    const { list, balances, invoiceCounts } = clientListRows(ctx, base, today);
    const sort = (["name", "note", "credit", "outstanding"] as const).find((s) => s === input.sort);
    const matching = sortClientList(
      filterClientList(list, input),
      sort ?? "name",
      input.dir === "desc" ? -1 : 1,
    );
    const counts = (rows: ClientListRow[]) =>
      Object.fromEntries(rows.map((r) => [r.sourceId, invoiceCounts.get(r.sourceId) ?? 0]));
    if (input.all) {
      return {
        data: {
          rows: input.full
            ? wholeClients(ctx, matching)
            : seesClientBalances(ctx)
              ? matching
              : matching.map(({ balances: _balances, ...r }) => r),
          total: matching.length,
          invoiceCounts: counts(matching),
        },
      };
    }
    const offset = input.offset ?? 0;
    const page = matching.slice(offset, offset + (input.limit ?? 30));
    const active = list.filter((c) => c.visibilityState === 0);
    const recent = [...active]
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
      .slice(0, 4);
    const kpiCurrency = (input.kpiCurrency || base).toUpperCase();
    // Every client's balances (the cards add them all up, archived and deleted clients too).
    const everyBalance: ClientListRow[] = Array.from(balances.values(), (b: ClientBalances) => ({
      balances: balancesToJson(b),
    })) as ClientListRow[];
    const kpis = clientListKpis(everyBalance, kpiCurrency);
    const balanceCurrencies = new Set<string>();
    for (const b of balances.values())
      for (const m of [b.outstanding, b.overdue, b.draft])
        for (const k of m.keys()) balanceCurrencies.add(k);
    return {
      data: {
        rows: wholeClients(ctx, page),
        total: matching.length,
        invoiceCounts: counts(page),
        // Members without Invoices get no cards (#681).
        kpis: seesClientBalances(ctx)
          ? {
              currency: kpiCurrency,
              overdue: thousandthsToAmount(kpis.overdue),
              outstanding: thousandthsToAmount(kpis.outstanding),
              draft: thousandthsToAmount(kpis.draft),
            }
          : null,
        balanceCurrencies: Array.from(balanceCurrencies).sort(),
        clientCurrencies: Array.from(new Set(list.map((c) => c.currency))).sort(),
        recent: wholeClients(ctx, recent),
        hasClients: list.length > 0,
      },
    };
  },
});
