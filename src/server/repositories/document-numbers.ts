/**
 * Invoice and estimate numbers (#509), as FreshBooks numbers them:
 * - "The same estimate number cannot be used twice, regardless of whether the estimate is archived
 *   or deleted" (likewise invoices): a number in use on another row is refused with 409.
 * - "The estimate number you set will automatically increment +1": the next default number is the
 *   last number with its trailing digits incremented, keeping its prefix, suffix and zero padding
 *   (EST-100 → EST-101, 2026-001 → 2026-002, 0000009 → 0000010).
 *
 * Each lookup is one indexed query (migration 46 indexes both number columns), whatever the size of
 * the books, and binds at most a handful of parameters.
 */
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { estimates, invoices } from "../../db/schema";

export type NumberedDocument = "invoices" | "estimates";

const DEFAULT_WIDTH = 7;

function columns(kind: NumberedDocument) {
  return kind === "invoices"
    ? {
        table: invoices,
        number: invoices.invoiceNumber,
        id: invoices.id,
        sourceId: invoices.sourceId,
      }
    : {
        table: estimates,
        number: estimates.estimateNumber,
        id: estimates.id,
        sourceId: estimates.sourceId,
      };
}

/** A number split around its last run of digits: "INV-2026-001a" → ["INV-2026-", "001", "a"]. */
export function splitDocumentNumber(
  value: string,
): { prefix: string; digits: string; suffix: string } | null {
  const m = /^(.*?)(\d+)(\D*)$/.exec(value);
  return m ? { prefix: m[1], digits: m[2], suffix: m[3] } : null;
}

/** The number after `value`: its trailing digits plus one, zero padded to the same width. */
export function incrementDocumentNumber(value: string): string {
  const parts = splitDocumentNumber(value.trim());
  if (!parts) return `${value.trim()}1`;
  const next = (BigInt(parts.digits) + 1n).toString().padStart(parts.digits.length, "0");
  return `${parts.prefix}${next}${parts.suffix}`;
}

/** GLOB pattern text matching `text` literally (GLOB has no escape character: use [x] classes). */
function globLiteral(text: string): string {
  return text.replaceAll(/[*?[\]]/g, (c) => `[${c}]`);
}

/** Whether `number` is used by another invoice (or estimate), archived and deleted ones included. */
export function documentNumberInUse(
  db: DatabaseClient,
  kind: NumberedDocument,
  number: string,
  exceptSourceId?: string | null,
): boolean {
  const c = columns(kind);
  const where = exceptSourceId
    ? and(eq(c.number, number), ne(c.sourceId, exceptSourceId))
    : eq(c.number, number);
  return Boolean(db.select({ id: c.id }).from(c.table).where(where).limit(1).get());
}

/** Refuses (409) a number another invoice or estimate already uses. */
export function assertDocumentNumberFree(
  db: DatabaseClient,
  kind: NumberedDocument,
  number: string,
  exceptSourceId?: string | null,
): void {
  if (!documentNumberInUse(db, kind, number, exceptSourceId)) return;
  const label = kind === "invoices" ? "invoice" : "estimate";
  throw Object.assign(
    new Error(
      `Another ${label} already uses the number ${number}, including archived and deleted ${label}s. Choose a different number.`,
    ),
    { status: 409 },
  );
}

/**
 * The default number for a new invoice or estimate: the highest number shaped like the last one
 * created (same prefix and suffix, digits between), plus one. With none yet, 0000001.
 */
export function nextDocumentNumber(db: DatabaseClient, kind: NumberedDocument): string {
  const c = columns(kind);
  const last = db
    .select({ number: c.number })
    .from(c.table)
    .where(sql`trim(coalesce(${c.number}, '')) <> ''`)
    .orderBy(desc(c.id))
    .limit(1)
    .get()?.number;
  const parts = last ? splitDocumentNumber(last.trim()) : null;
  let candidate: string;
  if (!parts) {
    candidate = "1".padStart(DEFAULT_WIDTH, "0");
  } else {
    // The highest number of the same shape, so imported or out-of-order numbers aren't reused.
    const { prefix, suffix, digits } = parts;
    const pattern = `${globLiteral(prefix)}[0-9]*${globLiteral(suffix)}`;
    const middle = sql`substr(${c.number}, ${prefix.length + 1}, length(${c.number}) - ${prefix.length + suffix.length})`;
    const row = db
      .select({ max: sql<number | null>`max(cast(${middle} as integer))` })
      .from(c.table)
      .where(sql`${c.number} GLOB ${pattern} AND ${middle} NOT GLOB '*[^0-9]*'`)
      .get();
    const max = Number(row?.max ?? 0);
    const highest = Number.isSafeInteger(max) && max > 0 ? BigInt(max) : 0n;
    const base = highest > BigInt(digits) ? highest : BigInt(digits);
    candidate = `${prefix}${(base + 1n).toString().padStart(digits.length, "0")}${suffix}`;
  }
  // Rarely needed (a number longer than an integer, or one of another shape in the way).
  for (let i = 0; i < 100 && documentNumberInUse(db, kind, candidate); i++)
    candidate = incrementDocumentNumber(candidate);
  return candidate;
}
