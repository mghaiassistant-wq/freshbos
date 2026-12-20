/**
 * The Payments page's Credit Notes and Other Income tabs, filtered, sorted and paged on the server
 * (large books, #492). GET /api/credit-notes/list and GET /api/other-income/list read every row as a
 * few columns, search and sort them, and send one page of whole rows and the total; with `all`,
 * every matching row (the CSV exports); with `ids`, just those rows (a payment's credit).
 */
import { desc, sql } from "drizzle-orm";
import { z } from "zod";
import { clients, creditNoteLines, creditNotes, otherIncomes } from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import { parseIds } from "./domain-pickers";
import { filterVisible } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const text = z.string().trim().max(200).optional();
const paging = {
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /** Every matching row (the export). */
  all: z.boolean().optional(),
  /** Comma-separated ids: just these rows. */
  ids: z.string().max(20_000).optional(),
};
/** The list's view: 0 active, 2 archived, 1 deleted (vis_state). */
const view = z.enum(["active", "archived", "deleted"]).optional();
const VIEW_STATE = { active: 0, archived: 2, deleted: 1 } as const;

/** Each client's name as the lists show it. */
function clientNameLookup(ctx: OpContext): (id: string | null | undefined) => string {
  let names: Map<string, string> | null = null;
  return (id) => {
    if (!id) return "";
    names ??= new Map(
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
    return names.get(id) ?? "";
  };
}

const visOf = (v: number | null | undefined) => Number(v ?? 0) || 0;
const cmpText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

function page<T>(rows: T[], input: { offset?: number; limit?: number }): T[] {
  const offset = input.offset ?? 0;
  return rows.slice(offset, offset + (input.limit ?? 30));
}

// ---------------------------------------------------------------------------
// Credit Notes
// ---------------------------------------------------------------------------

export const CreditNotesPageInput = z.object({
  view,
  q: text,
  sort: z.enum(["client_num", "date_type", "amount"]).optional(),
  ...paging,
});

/** Whole credit notes as GET /api/resources/creditNotes lists them, with their client's name. */
function creditNoteRows(ctx: OpContext, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = ctx.db
    .select()
    .from(creditNotes)
    .where(inJsonArray(creditNotes.sourceId, ids))
    .all();
  const lines = ctx.db
    .select()
    .from(creditNoteLines)
    .where(inJsonArray(creditNoteLines.creditNoteSourceId, ids))
    .all();
  const linesBy = new Map<string, Array<typeof creditNoteLines.$inferSelect>>();
  for (const l of lines) {
    const list = linesBy.get(l.creditNoteSourceId) ?? [];
    list.push(l);
    linesBy.set(l.creditNoteSourceId, list);
  }
  const byId = new Map(rows.map((r) => [r.sourceId, r]));
  const name = clientNameLookup(ctx);
  return ids.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    return [
      {
        ...r,
        title: r.description || r.creditNumber || r.sourceId,
        sourceNumber: r.creditNumber,
        issueDate: r.date,
        balance: r.remainingAmount,
        lines: linesBy.get(r.sourceId) ?? [],
        clientName: name(r.clientSourceId),
      },
    ];
  });
}

export const creditNotesPage = defineOp({
  access: "session",
  input: CreditNotesPageInput,
  run: (ctx, input) => {
    const ids = parseIds(input.ids);
    if (ids) return { data: { rows: filterVisible(ctx, "creditNotes", creditNoteRows(ctx, ids)) } };
    const name = clientNameLookup(ctx);
    const every = filterVisible(
      ctx,
      "creditNotes",
      ctx.db
        .select({
          sourceId: creditNotes.sourceId,
          clientSourceId: creditNotes.clientSourceId,
          creditNumber: creditNotes.creditNumber,
          description: creditNotes.description,
          notes: creditNotes.notes,
          amount: creditNotes.amount,
          currencyCode: creditNotes.currencyCode,
          date: creditNotes.date,
          visibilityState: creditNotes.visibilityState,
        })
        .from(creditNotes)
        .orderBy(desc(creditNotes.date), desc(creditNotes.id))
        .all(),
    );
    const state = VIEW_STATE[input.view ?? "active"];
    const q = input.q?.toLowerCase();
    const matching = every.filter((c) => {
      if (visOf(c.visibilityState) !== state) return false;
      if (!q) return true;
      return [name(c.clientSourceId), c.creditNumber, c.description, c.notes, c.amount, c.sourceId]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
    const dir = input.dir === "asc" ? 1 : -1;
    const sort = input.sort ?? "date_type";
    matching.sort((a, b) => {
      const d =
        sort === "amount"
          ? Number(a.amount ?? 0) - Number(b.amount ?? 0)
          : sort === "client_num"
            ? cmpText(String(a.creditNumber ?? a.sourceId), String(b.creditNumber ?? b.sourceId))
            : String(a.date ?? "").localeCompare(String(b.date ?? ""));
      return d * dir;
    });
    const shown = input.all ? matching : page(matching, input);
    return {
      data: {
        rows: creditNoteRows(
          ctx,
          shown.map((c) => c.sourceId),
        ),
        total: matching.length,
        /** Every active credit note (the tab's count). */
        activeCount: every.filter((c) => visOf(c.visibilityState) === 0).length,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Other Income
// ---------------------------------------------------------------------------

export const OtherIncomePageInput = z.object({
  view,
  q: text,
  sort: z.enum(["source", "date", "amount"]).optional(),
  ...paging,
});

/** Whole other income entries as GET /api/resources/otherIncomes lists them. */
function otherIncomeRows(ctx: OpContext, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = ctx.db
    .select()
    .from(otherIncomes)
    .where(inJsonArray(otherIncomes.sourceId, ids))
    .all();
  const byId = new Map(rows.map((r) => [r.sourceId, r]));
  const name = clientNameLookup(ctx);
  return ids.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    return [
      {
        ...r,
        title: r.sourceName || r.categoryName || r.note || "Other Income",
        issueDate: r.date,
        type: r.paymentType,
        clientName: name(r.clientSourceId),
      },
    ];
  });
}

export const otherIncomePage = defineOp({
  access: "session",
  input: OtherIncomePageInput,
  run: (ctx, input) => {
    const ids = parseIds(input.ids);
    if (ids)
      return { data: { rows: filterVisible(ctx, "otherIncomes", otherIncomeRows(ctx, ids)) } };
    const name = clientNameLookup(ctx);
    const rawVis = sql<unknown>`case when json_valid(${otherIncomes.rawJson}) then json_extract(${otherIncomes.rawJson}, '$.vis_state') end`;
    const every = filterVisible(
      ctx,
      "otherIncomes",
      ctx.db
        .select({
          sourceId: otherIncomes.sourceId,
          clientSourceId: otherIncomes.clientSourceId,
          sourceName: otherIncomes.sourceName,
          categoryName: otherIncomes.categoryName,
          note: otherIncomes.note,
          paymentType: otherIncomes.paymentType,
          amount: otherIncomes.amount,
          date: otherIncomes.date,
          visibilityState: otherIncomes.visibilityState,
          rawVis,
        })
        .from(otherIncomes)
        .orderBy(desc(otherIncomes.date), desc(otherIncomes.id))
        .all(),
    );
    const state = VIEW_STATE[input.view ?? "active"];
    const title = (r: (typeof every)[number]) =>
      r.sourceName || r.categoryName || r.note || "Other Income";
    const q = input.q?.toLowerCase();
    const matching = every.filter((r) => {
      if ((Number(r.visibilityState ?? r.rawVis ?? 0) || 0) !== state) return false;
      if (!q) return true;
      return [
        title(r),
        r.categoryName,
        r.note,
        r.paymentType,
        r.amount,
        r.date,
        name(r.clientSourceId),
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
    });
    const dir = input.dir === "asc" ? 1 : -1;
    const sort = input.sort ?? "date";
    matching.sort((a, b) => {
      const d =
        sort === "amount"
          ? Number(a.amount ?? 0) - Number(b.amount ?? 0)
          : sort === "source"
            ? cmpText(title(a), title(b))
            : String(a.date ?? "").localeCompare(String(b.date ?? ""));
      return d * dir;
    });
    const shown = input.all ? matching : page(matching, input);
    // The sources and categories used before (newest first), for the form's suggestions.
    const past = new Map<
      string,
      { sourceName: string; categoryName: string | null; date: string | null }
    >();
    for (const r of every) {
      const source = (r.sourceName ?? "").trim();
      if (source && !past.has(source.toLowerCase()))
        past.set(source.toLowerCase(), {
          sourceName: source,
          categoryName: r.categoryName,
          date: r.date,
        });
    }
    const categories = Array.from(
      new Set(every.map((r) => (r.categoryName ?? "").trim()).filter(Boolean)),
    ).sort(cmpText);
    return {
      data: {
        rows: otherIncomeRows(
          ctx,
          shown.map((r) => r.sourceId),
        ),
        total: matching.length,
        past: Array.from(past.values()),
        categories,
      },
    };
  },
});
