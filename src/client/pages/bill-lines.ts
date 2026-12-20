/**
 * The New / Edit Bill form's lines (pure, no React). A FreshBooks bill has lines, each with a
 * category, a description, a rate, a quantity (1 by default) and its taxes (support.freshbooks.com
 * "How do bills work?"). The server (POST/PUT /api/resources/bills with `lines`) works the totals
 * out the same way: a line's amount is rate × qty, and each of its taxes (up to two, #310) is the
 * amount typed in, else the chosen tax's rate of the line's amount. A compound tax beside a
 * primary one is charged on the amount plus the primary tax (lineCompounding, as on invoices).
 */
import { billLineCategory } from "../../shared/bill-category";
import { lineCompounding } from "../../shared/document-math";
import { lineAmountMinor, moneyScale, parseMinor, percentOfMinor } from "../../shared/money";

export type BillLineDraft = {
  key: string;
  category: string;
  /** The name shown in the form may differ from the name stored at import. */
  savedCategory?: { sourceId: string; name: string | null; label: string };
  description: string;
  /** Unit cost (FreshBooks' Rate). */
  rate: string;
  /** Qty; blank means 1. */
  quantity: string;
  /** A tax from Settings → Taxes, or "" for none (a typed tax amount is then matched by its rate). */
  taxName: string;
  /** Typed tax amount; blank means "the tax's rate of the amount". */
  taxAmount: string;
  /** A second tax, or "" for none (#310). */
  taxName2: string;
  /** Typed second tax amount; blank means "the tax's rate" (of the amount plus the first, if compound). */
  taxAmount2: string;
};

export type BillTaxOption = { name: string; percent: string | null; compound?: boolean };

let seq = 0;
export function blankBillLine(category = ""): BillLineDraft {
  seq += 1;
  return {
    key: `line-${seq}`,
    category,
    description: "",
    rate: "",
    quantity: "1",
    taxName: "",
    taxAmount: "",
    taxName2: "",
    taxAmount2: "",
  };
}

const minor = (v: string, currency?: string | null): number => {
  const n = parseMinor(v.trim(), moneyScale(currency));
  return Number.isFinite(n) ? n : 0;
};

const qtyOf = (line: BillLineDraft) => line.quantity.trim() || "1";

/**
 * A line's amount in the bill currency's minor units (cents, or fils for KWD and the other
 * three-decimal currencies, #460): rate × qty, rounded once.
 */
export function billLineAmountMinor(line: BillLineDraft, currency?: string | null): number {
  const rate = line.rate.trim();
  if (!rate || !Number.isFinite(Number(rate)) || !Number.isFinite(Number(qtyOf(line)))) return 0;
  return lineAmountMinor(qtyOf(line), rate, moneyScale(currency));
}

function taxOption(name: string, taxes: BillTaxOption[]): BillTaxOption | undefined {
  if (!name) return undefined;
  return taxes.find((t) => t.name.toLowerCase() === name.toLowerCase());
}

/**
 * A line's two taxes in minor units (`[first, second]`): each the typed amount, else the tax's rate
 * of the line's amount. A compound tax beside a primary one is charged on the amount plus the
 * primary tax, whichever slot it is in.
 */
export function billLineTaxesMinor(
  line: BillLineDraft,
  taxes: BillTaxOption[],
  currency?: string | null,
): [number, number] {
  const amount = billLineAmountMinor(line, currency);
  const { swap, compounded } = lineCompounding(
    { taxName1: line.taxName, taxName2: line.taxName2 },
    (name) => Boolean(taxOption(name, taxes)?.compound),
  );
  const slots = [
    { name: line.taxName, typed: line.taxAmount },
    { name: line.taxName2, typed: line.taxAmount2 },
  ];
  const order = swap ? [1, 0] : [0, 1];
  const out: [number, number] = [0, 0];
  for (const [step, i] of order.entries()) {
    const { name, typed } = slots[i];
    if (typed.trim()) {
      out[i] = minor(typed, currency);
      continue;
    }
    const rate = taxOption(name, taxes)?.percent;
    const base = step === 1 && compounded ? amount + out[order[0]] : amount;
    out[i] = rate ? percentOfMinor(base, rate) : 0;
  }
  return out;
}

/** A line's tax in minor units: both its taxes. */
export function billLineTaxMinor(
  line: BillLineDraft,
  taxes: BillTaxOption[],
  currency?: string | null,
): number {
  const [a, b] = billLineTaxesMinor(line, taxes, currency);
  return a + b;
}

/** The bill's totals in its currency's minor units (fils for KWD, #460). */
export function billTotalsMinor(
  lines: BillLineDraft[],
  taxes: BillTaxOption[],
  currency?: string | null,
) {
  const subtotal = lines.reduce((s, l) => s + billLineAmountMinor(l, currency), 0);
  const tax = lines.reduce((s, l) => s + billLineTaxMinor(l, taxes, currency), 0);
  return { subtotal, tax, total: subtotal + tax };
}

/** The lines as the API takes them. Blank rows are left out. */
export function billLinesBody(lines: BillLineDraft[], editing = false) {
  return lines
    .filter(
      (l) =>
        l.rate.trim() ||
        l.taxAmount.trim() ||
        l.taxAmount2.trim() ||
        l.category.trim() ||
        l.description.trim(),
    )
    .map((l) => ({
      ...(l.savedCategory && l.category.trim() === l.savedCategory.label
        ? { category: l.savedCategory.name, categorySourceId: l.savedCategory.sourceId }
        : {
            category: l.category.trim() || null,
            ...(l.savedCategory || editing ? { categorySourceId: null } : {}),
          }),
      description: l.description.trim() || null,
      quantity: qtyOf(l),
      unitCost: l.rate.trim() || "0",
      ...(l.taxName ? { taxName: l.taxName } : {}),
      ...(l.taxAmount.trim() ? { taxAmount: l.taxAmount.trim() } : {}),
      ...(l.taxName2 ? { taxName2: l.taxName2 } : {}),
      ...(l.taxAmount2.trim() ? { taxAmount2: l.taxAmount2.trim() } : {}),
    }));
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const moneyText = (v: unknown): string => {
  const a = isRecord(v) ? v.amount : v;
  return a === undefined || a === null ? "" : String(a);
};
const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/**
 * A saved bill's lines for the edit form, with each line's quantity and rate (bills imported from
 * FreshBooks keep theirs). A line with no rate, or whose rate × qty isn't its amount, is shown as
 * 1 × its amount. A tax that is exactly its rate of the amount is left blank, so changing the
 * amount changes the tax too; any other tax amount is kept as typed.
 */
export function billLinesFromRaw(
  raw: Json,
  billAmount: string | number | null | undefined,
  taxes: BillTaxOption[],
  categories: { sourceId: string; title: string | null }[] = [],
): BillLineDraft[] {
  const names = new Map(categories.map((c) => [c.sourceId, c.title?.trim()]));
  const draft = (row: Json) => {
    const { sourceId, name } = billLineCategory(row);
    const label = (sourceId && names.get(sourceId)) || name || "";
    const line = blankBillLine(label);
    if (sourceId) line.savedCategory = { sourceId, name, label };
    return line;
  };
  const stored = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  if (stored.length === 0) {
    // A bill with no lines (an old import): one line for its total.
    const line = draft(raw);
    line.rate = billAmount === undefined || billAmount === null ? "" : String(billAmount);
    return [line];
  }
  return stored.map((l) => {
    const line = draft(l);
    line.description = text(l.description);
    const amount = moneyText(l.amount ?? l.subtotal);
    const qty = text(l.quantity ?? l.qty);
    const rate = moneyText(l.unit_cost);
    line.quantity = qty || "1";
    line.rate = rate;
    if (!rate || billLineAmountMinor(line) !== minor(amount)) {
      line.quantity = "1";
      line.rate = amount;
    }
    // Each tax: typed unless it's just the named tax's rate (of the amount, or of the amount plus
    // the first tax when compound). A tax that isn't in Settings → Taxes (an import) keeps its
    // name and amount.
    const slots = [1, 2].map((i) => ({
      name: text(l[`tax_name${i}`]),
      amount: moneyText(l[`tax_amount${i}`]),
    }));
    const kept = slots.filter((t) => t.name && t.amount && minor(t.amount) !== 0);
    // An unnamed tax amount (an old import) is kept as typed on the first tax.
    if (kept.length === 0 && slots[0].amount && minor(slots[0].amount) !== 0)
      kept.push({ name: "", amount: slots[0].amount });
    line.taxName = kept[0]?.name ?? "";
    line.taxName2 = kept[1]?.name ?? "";
    const auto = billLineTaxesMinor(line, taxes);
    if (kept[0] && auto[0] !== minor(kept[0].amount)) line.taxAmount = kept[0].amount;
    if (kept[1] && auto[1] !== minor(kept[1].amount)) line.taxAmount2 = kept[1].amount;
    return line;
  });
}
