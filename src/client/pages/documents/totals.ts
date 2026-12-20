// Document totals (invoices, estimates, proposals, credit notes) computed in integer minor units.
// Same rules as the server (shared/document-math): discount before tax, lines and taxes rounded per line.
import { fromMinor, toMinor } from "../../../shared/business";
import { computeDocumentMath, lineCompounding } from "../../../shared/document-math";
import { lineAmountMinor, moneyScale } from "../../../shared/money";
import { isLateFeeLine } from "../../../shared/late-payments";

export type TotalsLine = {
  /** A late fee line (marked, or an imported "Late Fee") is left out of the invoice discount, as on the server. */
  name?: string | null;
  lateFee?: boolean;
  rate: number | string;
  qty: number | string;
  taxName1?: string | null;
  taxPercent1?: number | null;
  taxName2?: string | null;
  taxPercent2?: number | null;
  /** The second tax is charged on the line plus the first (a stored line says so). */
  compoundedTax?: boolean | null;
};

export type TaxTotal = {
  name: string;
  percent: number;
  /** Registration number from the configured tax record, when known. */
  registrationNumber?: string;
  amount: number;
};

export type DocumentTotals = {
  lineTotals: number[];
  subtotal: number;
  discountAmount: number;
  taxes: TaxTotal[];
  taxTotal: number;
  total: number;
  /** The total without late fees: what a percentage deposit is worked out on. */
  depositBase: number;
};

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(x) ? x : 0;
}

/** Line total in minor units: qty × unit price (up to 4 decimals), rounded once to the cent, as the server does. */
export function lineTotalMinor(
  line: Pick<TotalsLine, "rate" | "qty">,
  /** In the currency's minor units (thousandths for KWD, moneyScale); cents without one. */
  currency?: string | null,
): number {
  return lineAmountMinor(n(line.qty), n(line.rate), moneyScale(currency));
}

/**
 * Totals for a document being edited (or one with no stored totals), using the same rules as the server
 * (shared/document-math): discount before tax, spread over lines in whole cents, tax rounded per line.
 */
export function computeDocumentTotals(
  lines: TotalsLine[],
  opts: {
    discountPercent?: number | null;
    /** Absolute discount; used when there is no discountPercent. */
    discountAmount?: number | null;
    /** The document's currency: in JPY or UGX every amount rounds to whole units, as the server does. */
    currency?: string | null;
    /** Registration numbers by tax name, from the user's tax records. */
    taxNumbers?: Record<string, string | undefined>;
    /**
     * True for a tax marked Compound in the user's tax records (the editor). Lines then compound as
     * the server will save them (lineCompounding in shared/document-math); without it, a line
     * compounds when it says so (`compoundedTax`, as stored).
     */
    isCompound?: (taxName: string) => boolean;
  } = {},
): DocumentTotals {
  // Each line in the order its taxes are charged: a compound tax goes second, on top of the first.
  const ordered = lines.map((l) => {
    if (!opts.isCompound) return { ...l, compounded: Boolean(l.compoundedTax) };
    const { swap, compounded } = lineCompounding(l, opts.isCompound);
    return swap
      ? {
          ...l,
          taxName1: l.taxName2,
          taxPercent1: l.taxPercent2,
          taxName2: l.taxName1,
          taxPercent2: l.taxPercent1,
          compounded,
        }
      : { ...l, compounded };
  });
  const math = computeDocumentMath(
    ordered.map((l) => ({
      qty: n(l.qty),
      unitCost: n(l.rate),
      taxRate1: l.taxName1 ? n(l.taxPercent1) : 0,
      taxRate2: l.taxName2 ? n(l.taxPercent2) : 0,
      compoundedTax: l.compounded,
      discountable: !isLateFeeLine(l),
    })),
    {
      discountPercent: n(opts.discountPercent),
      discountAmount: n(opts.discountAmount),
      currency: opts.currency,
    },
  );

  const taxMap = new Map<string, { name: string; percent: number; minor: number }>();
  const addTax = (
    name: string | null | undefined,
    percent: number | null | undefined,
    minor: number,
  ) => {
    const pct = n(percent);
    if (!name || !pct) return;
    const key = `${name}:${pct}`;
    const cur = taxMap.get(key) ?? { name, percent: pct, minor: 0 };
    cur.minor += minor;
    taxMap.set(key, cur);
  };
  let lateFeeMinor = 0;
  ordered.forEach((line, i) => {
    addTax(line.taxName1, line.taxPercent1, math.tax1Minor[i]);
    addTax(line.taxName2, line.taxPercent2, math.tax2Minor[i]);
    if (isLateFeeLine(line))
      lateFeeMinor += math.lineMinor[i] + math.tax1Minor[i] + math.tax2Minor[i];
  });

  // computeDocumentMath works in the currency's minor units: thousandths for KWD (#460).
  const scale = moneyScale(opts.currency);
  return {
    lineTotals: math.lineMinor.map((m) => fromMinor(m, scale)),
    subtotal: fromMinor(math.subtotalMinor, scale),
    discountAmount: fromMinor(math.discountMinor, scale),
    taxes: taxesFromMap(taxMap, opts.taxNumbers, scale),
    taxTotal: fromMinor(math.taxMinor, scale),
    total: fromMinor(math.totalMinor, scale),
    depositBase: fromMinor(math.totalMinor - lateFeeMinor, scale),
  };
}

function taxesFromMap(
  taxMap: Map<string, { name: string; percent: number; minor: number }>,
  taxNumbers?: Record<string, string | undefined>,
  scale = 2,
): TaxTotal[] {
  return Array.from(taxMap.values()).map((t) => ({
    name: t.name,
    percent: t.percent,
    registrationNumber: taxNumbers?.[t.name] || undefined,
    amount: fromMinor(t.minor, scale),
  }));
}

/** A stored line row (from the API): amount and tax amounts already worked out by the server. */
export type StoredLine = {
  amount?: unknown;
  taxName1?: unknown;
  taxRate1?: unknown;
  taxAmount1?: unknown;
  taxName2?: unknown;
  taxRate2?: unknown;
  taxAmount2?: unknown;
};

function money(v: unknown): number {
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>))
    return n((v as Record<string, unknown>).amount);
  return n(v);
}

/**
 * Totals of a saved document, read from what the server stored (line amounts, line tax amounts, the
 * discount and the total), so every view shows the same figures as the PDF and the client portal.
 */
export function storedDocumentTotals(
  lines: StoredLine[],
  doc: { discountTotal?: unknown; amount?: unknown },
  taxNumbers?: Record<string, string | undefined>,
): Pick<DocumentTotals, "subtotal" | "discountAmount" | "taxes" | "taxTotal" | "total"> {
  const taxMap = new Map<string, { name: string; percent: number; minor: number }>();
  const add = (name: unknown, rate: unknown, amount: unknown) => {
    const minor = toMinor(money(amount), 3);
    if (!name || !minor) return;
    const pct = n(rate);
    const key = `${String(name)}:${pct}`;
    const cur = taxMap.get(key) ?? { name: String(name), percent: pct, minor: 0 };
    cur.minor += minor;
    taxMap.set(key, cur);
  };
  let subtotalMinor = 0;
  for (const l of lines) {
    subtotalMinor += toMinor(money(l.amount), 3);
    add(l.taxName1, l.taxRate1, l.taxAmount1);
    add(l.taxName2, l.taxRate2, l.taxAmount2);
  }
  const taxMinor = Array.from(taxMap.values()).reduce((a, t) => a + t.minor, 0);
  const discountMinor = Math.abs(toMinor(money(doc.discountTotal), 3));
  const totalMinor =
    doc.amount != null && doc.amount !== ""
      ? toMinor(money(doc.amount), 3)
      : subtotalMinor - discountMinor + taxMinor;
  return {
    // In thousandths: exact for 2- and 3-decimal amounts alike (#460).
    subtotal: fromMinor(subtotalMinor, 3),
    discountAmount: fromMinor(discountMinor, 3),
    taxes: taxesFromMap(taxMap, taxNumbers, 3),
    taxTotal: fromMinor(taxMinor, 3),
    total: fromMinor(totalMinor, 3),
  };
}
