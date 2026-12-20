// Credit note line items: the New Credit Note form's lines (with up to two taxes each, as on
// invoices) and the lines a saved credit note's preview shows. Taxable credit notes reduce the
// tax owed (Sales Tax Summary), so the taxes must be entered per line, like FreshBooks.
import { fromMinor, toMinor } from "../../../shared/business";
import { formatUnitCost } from "../../../shared/money";
import type { PaperLineItem } from "../../components/kit";
import { computeDocumentTotals } from "./totals";
import type { DocumentTotals } from "./totals";
import { lineTaxPercent } from "./line-taxes";

type Raw = Record<string, unknown>;

/** One line of the New Credit Note form. Amounts are typed strings. */
export type CreditLineDraft = {
  id: string;
  name: string;
  description: string;
  qty: string;
  rate: string;
  taxName1: string;
  taxPercent1: number | null;
  taxName2: string;
  taxPercent2: number | null;
};

export function emptyCreditLine(id: string): CreditLineDraft {
  return {
    id,
    name: "",
    description: "",
    qty: "1",
    rate: "",
    taxName1: "",
    taxPercent1: null,
    taxName2: "",
    taxPercent2: null,
  };
}

function num(v: unknown): number {
  const n = Number(typeof v === "string" ? v.trim() : v);
  return Number.isFinite(n) ? n : 0;
}

/** The form's totals (the same rules as invoices and the server: tax per line, compound second). */
export function creditDraftTotals(
  lines: readonly CreditLineDraft[],
  isCompound?: (taxName: string) => boolean,
): DocumentTotals {
  return computeDocumentTotals(
    lines.map((l) => ({
      name: l.name,
      rate: num(l.rate),
      qty: num(l.qty),
      taxName1: l.taxName1 || null,
      taxPercent1: l.taxName1 ? l.taxPercent1 : null,
      taxName2: l.taxName2 || null,
      taxPercent2: l.taxName2 ? l.taxPercent2 : null,
    })),
    { isCompound },
  );
}

/** The lines as the create API takes them (`lines` with taxNameN/taxPercentN, like invoices). */
export function creditDraftToApiLines(lines: readonly CreditLineDraft[], currencyCode: string) {
  return lines
    .filter((l) => num(l.rate) !== 0 || l.name.trim() || l.description.trim())
    .map((l) => {
      const qty = num(l.qty) || 1;
      const unitCost = num(l.rate);
      const tax = (slot: 1 | 2) => {
        const name = (slot === 1 ? l.taxName1 : l.taxName2).trim();
        const pct = slot === 1 ? l.taxPercent1 : l.taxPercent2;
        return name
          ? {
              [`taxName${slot}`]: name,
              [`taxPercent${slot}`]: pct ?? 0,
              [`taxRate${slot}`]: pct ?? 0,
              [`taxAmount${slot}`]: String(pct ?? 0),
            }
          : { [`taxName${slot}`]: null };
      };
      return {
        name: l.name.trim() || "Credit",
        description: l.description.trim(),
        qty,
        unitCost,
        unit_cost: { amount: formatUnitCost(unitCost), code: currencyCode },
        ...tax(1),
        ...tax(2),
      };
    });
}

/** A form problem to show, or null when the lines can be saved. */
export function creditDraftProblem(lines: readonly CreditLineDraft[]): string | null {
  const used = lines.filter((l) => num(l.rate) !== 0 || l.name.trim() || l.description.trim());
  if (used.length === 0) return "Add a line with an amount.";
  for (const l of used) {
    if (!(num(l.qty) > 0)) return "Each line's quantity must be more than zero.";
    if (!(num(l.rate) > 0)) return "Each line needs a rate greater than zero.";
    if (l.taxName1 && l.taxName1.trim().toLowerCase() === l.taxName2.trim().toLowerCase())
      return "The same tax can't be added twice to a line.";
  }
  if (!(creditDraftTotals(used).total > 0)) return "The credit must be more than zero.";
  return null;
}

/**
 * The lines a saved credit note shows: its stored lines with their taxes, when they add up to its
 * amount. Otherwise (an imported credit without line detail) one line for the whole amount.
 */
export function creditNotePreviewLines(
  creditNote: { amount?: unknown; linesJson?: unknown; lines?: unknown },
  fallback: { name: string; description: string },
): { lines: PaperLineItem[]; totals: Pick<DocumentTotals, "subtotal" | "taxes" | "total"> } {
  const amount = num(
    creditNote.amount && typeof creditNote.amount === "object"
      ? (creditNote.amount as Raw).amount
      : creditNote.amount,
  );
  const stored = Array.isArray(creditNote.linesJson)
    ? (creditNote.linesJson as Raw[])
    : Array.isArray(creditNote.lines)
      ? (creditNote.lines as Raw[]).map((l) => (l.rawJson as Raw | undefined) ?? l)
      : [];
  const lines: PaperLineItem[] = stored.map((l, i) => {
    const unit = l.unitCost ?? l.rate ?? l.unit_cost ?? l.unitCostAmount;
    const rate = num(unit && typeof unit === "object" ? (unit as Raw).amount : unit);
    const qty = num(l.qty ?? l.quantity) || 1;
    const taxName1 = l.taxName1 ? String(l.taxName1) : undefined;
    const taxName2 = l.taxName2 ? String(l.taxName2) : undefined;
    return {
      id: `cn-${i + 1}`,
      name: String(l.name ?? fallback.name),
      description: l.description ? String(l.description) : "",
      rate,
      qty,
      taxName1,
      taxPercent1: taxName1 ? lineTaxPercent(l, 1) || undefined : undefined,
      taxName2,
      taxPercent2: taxName2 ? lineTaxPercent(l, 2) || undefined : undefined,
      ...((l.compoundedTax ?? l.compounded_tax) ? { compoundedTax: true } : {}),
    };
  });
  if (lines.length) {
    const totals = computeDocumentTotals(lines);
    if (toMinor(totals.total) === toMinor(amount)) {
      return {
        lines: lines.map((l, i) => ({ ...l, lineTotal: totals.lineTotals[i] })),
        totals,
      };
    }
  }
  const whole = fromMinor(toMinor(amount));
  return {
    lines: [
      {
        id: "cn-1",
        name: fallback.name,
        description: fallback.description,
        rate: whole,
        qty: 1,
        lineTotal: whole,
      },
    ],
    totals: { subtotal: whole, taxes: [], total: whole },
  };
}

/**
 * A saved credit note's lines as form lines, to edit it. A credit without line detail (some
 * imports) becomes one line for its whole amount.
 */
export function creditNoteToDrafts(creditNote: {
  amount?: unknown;
  linesJson?: unknown;
  lines?: unknown;
  description?: unknown;
}): CreditLineDraft[] {
  const { lines } = creditNotePreviewLines(creditNote, {
    name: "Credit",
    description: creditNote.description ? String(creditNote.description) : "",
  });
  return lines.map((l, i) => ({
    id: `line-${i + 1}`,
    name: l.name ?? "",
    description: l.description ?? "",
    qty: String(l.qty ?? 1),
    rate: String(l.rate ?? ""),
    taxName1: l.taxName1 ?? "",
    taxPercent1: l.taxName1 ? (l.taxPercent1 ?? 0) : null,
    taxName2: l.taxName2 ?? "",
    taxPercent2: l.taxName2 ? (l.taxPercent2 ?? 0) : null,
  }));
}
