/** Other income (Payments → Other Income): categories and taxes, shared by the list and the form. */
import { splitExpenseTotal } from "../../shared/expense-tax";
import { fromThousandths, storedMoney, toThousandths } from "../../shared/money";

/**
 * FreshBooks' income types: "choose from these income types: Advertising & Affiliate Income,
 * In-Person Sales, Online Sales, Rental Income, or Other" (#362).
 */
export const OTHER_INCOME_CATEGORIES = [
  "Advertising & Affiliate Income",
  "In-Person Sales",
  "Online Sales",
  "Rental Income",
  "Other",
];

/** The category a new entry starts with. */
export const DEFAULT_OTHER_INCOME_CATEGORY = "Other";

/**
 * The categories the form offers: FreshBooks' types, then every other category already in use
 * (older entries, imports, Stripe and PayPal's "Tips"). An entry's own category is always one of
 * them, so opening and saving an entry never changes it (#362).
 */
export function otherIncomeCategoryOptions(
  current: string | null | undefined,
  inUse: Array<string | null | undefined> = [],
): string[] {
  const out = [...OTHER_INCOME_CATEGORIES];
  for (const c of [current, ...inUse]) {
    const value = (c ?? "").trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

type PastEntry = {
  sourceName?: string | null;
  title?: string | null;
  categoryName?: string | null;
  date?: string | null;
  issueDate?: string | null;
};

/**
 * Sources used before, most recent first, each with the category it was last recorded under:
 * FreshBooks offers "a pre-existing list of sources you've used before", and "the category will
 * automatically fill in based on how you categorized it previously" (#362).
 */
export function pastOtherIncomeSources(
  rows: PastEntry[],
): Array<{ source: string; category: string | null }> {
  const sorted = [...rows].sort((a, b) =>
    String(b.date ?? b.issueDate ?? "").localeCompare(String(a.date ?? a.issueDate ?? "")),
  );
  const seen = new Map<string, { source: string; category: string | null }>();
  for (const r of sorted) {
    const source = String(r.sourceName ?? r.title ?? "").trim();
    if (!source || seen.has(source.toLowerCase())) continue;
    seen.set(source.toLowerCase(), { source, category: r.categoryName?.trim() || null });
  }
  return [...seen.values()];
}

/** The category a source was last recorded under, or null for a new source. */
export function categoryForSource(
  sources: Array<{ source: string; category: string | null }>,
  source: string,
): string | null {
  const key = source.trim().toLowerCase();
  return sources.find((s) => s.source.toLowerCase() === key)?.category ?? null;
}

export type OtherIncomeTax = { name: string; percent: string | null; amount: string };

/** The taxes stored on an entry (`taxesJson`, or FreshBooks' `taxes`), as the form edits them. */
export function otherIncomeTaxesOf(value: unknown): OtherIncomeTax[] {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((t) => {
    if (!t || typeof t !== "object") return [];
    const r = t as Record<string, unknown>;
    const rawAmount = r.amount ?? r.taxAmount;
    const amount = Number(
      rawAmount && typeof rawAmount === "object"
        ? (rawAmount as { amount?: unknown }).amount
        : rawAmount,
    );
    if (!Number.isFinite(amount) || amount === 0) return [];
    const percent = r.percent ?? r.rate ?? r.taxPercent;
    return [
      {
        name: String(r.name ?? r.taxName ?? "Tax").trim() || "Tax",
        percent:
          percent === null || percent === undefined || percent === "" ? null : String(percent),
        // As stored, to the fils for KWD (#460): "0.50", "0.505".
        amount: fromThousandths(toThousandths(amount)),
      },
    ];
  });
}

/**
 * The tax each of an entry's (up to two) taxes gives on its amount, which includes them: the
 * amount is divided by the gross-up of the rates, and a compound tax beside a primary one is
 * charged on the amount plus the primary tax (lineCompounding, the invoices' rule), so a 114.45
 * entry at 5% GST plus 9% compound QST gives 5.00 and 9.45. Null for a slot with no rate.
 */
export function otherIncomeSuggestedTaxes(
  amount: number | null,
  slots: ReadonlyArray<{ name: string; percent: string | null }>,
  isCompound: (taxName: string) => boolean,
  currency?: string | null,
): Array<string | null> {
  const used = slots.filter((s) => s.name);
  if (amount === null || amount <= 0 || used.length === 0) return slots.map(() => null);
  const rated = used.map((s) => ({ name: s.name, percent: s.percent, amount: 0 }));
  // In the currency's decimals: 3 for KWD and the other three-decimal currencies (#481).
  const split = splitExpenseTotal(amount, rated, isCompound, currency).taxes;
  let i = 0;
  return slots.map((s) => {
    if (!s.name) return null;
    const t = split[i++];
    return Number(s.percent) > 0 ? t.amount : null;
  });
}

/** The columns Payments → Other Income exports, and the import reads back (with a few aliases). */
export const OTHER_INCOME_CSV_COLUMNS = [
  "date",
  "source",
  "category",
  "client",
  "method",
  "notes",
  "amount",
  "taxName",
  "taxPercent",
  "taxAmount",
  "currency",
] as const;

export type OtherIncomeImportRow = {
  sourceName: string;
  categoryName: string;
  clientSourceId: string | null;
  paymentType: string;
  date: string;
  amount: string;
  currencyCode: string;
  taxes: OtherIncomeTax[];
  note: string;
};

/**
 * Reads other income from CSV rows (FreshBooks points to CSV import for bulk entries). Every row is
 * checked before anything is imported: a date (YYYY-MM-DD), a source, an amount above zero, a
 * known client when one is named, and tax no larger than the amount.
 */
export function parseOtherIncomeCsv(
  parsed: Array<Record<string, string>>,
  opts: { baseCurrency: string; clients: Array<{ sourceId: string; name: string }> },
): { rows: OtherIncomeImportRow[]; problems: string[] } {
  const col = (r: Record<string, string>, ...names: string[]) => {
    for (const k of Object.keys(r)) {
      if (
        names.includes(
          k
            .trim()
            .toLowerCase()
            .replaceAll(/[\s_]+/g, " "),
        )
      )
        return String(r[k] ?? "").trim();
    }
    return "";
  };
  const money = (text: string): number | null => {
    if (!text) return null;
    const v = Number(text.replaceAll(/[,$€£\s]/g, ""));
    return Number.isFinite(v) ? v : null;
  };
  const clientByName = new Map(opts.clients.map((c) => [c.name.trim().toLowerCase(), c.sourceId]));
  const rows: OtherIncomeImportRow[] = [];
  const problems: string[] = [];
  parsed.forEach((r, idx) => {
    const line = idx + 2;
    const date = col(r, "date", "date received");
    const source = col(r, "source", "source name", "income source");
    const amountText = col(r, "amount", "total");
    if (!date && !source && !amountText) return; // blank line
    const before = problems.length;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`Line ${line}: date must be YYYY-MM-DD`);
    if (!source) problems.push(`Line ${line}: missing source`);
    const amount = money(amountText);
    if (amount === null || amount <= 0)
      problems.push(`Line ${line}: amount must be a number greater than zero`);
    const clientName = col(r, "client", "client name");
    const clientSourceId = clientName ? (clientByName.get(clientName.toLowerCase()) ?? null) : null;
    if (clientName && !clientSourceId)
      problems.push(`Line ${line}: no client named "${clientName}"`);
    const currency = (col(r, "currency", "currency code") || opts.baseCurrency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency))
      problems.push(`Line ${line}: currency must be a three-letter code, such as USD`);
    const taxAmount = money(col(r, "taxamount", "tax amount", "tax"));
    const taxName = col(r, "taxname", "tax name") || (taxAmount ? "Tax" : "");
    const taxPercent = col(r, "taxpercent", "tax percent", "tax rate") || null;
    const taxes: OtherIncomeTax[] =
      taxAmount && taxAmount > 0
        ? [{ name: taxName, percent: taxPercent, amount: storedMoney(taxAmount, currency) }]
        : [];
    if (taxAmount !== null && taxAmount < 0)
      problems.push(`Line ${line}: tax amount must be zero or more`);
    if (amount !== null && taxAmount && taxAmount > amount)
      problems.push(`Line ${line}: the tax can't be more than the amount, which includes it`);
    if (problems.length > before || amount === null) return;
    rows.push({
      sourceName: source,
      categoryName: col(r, "category", "income type") || DEFAULT_OTHER_INCOME_CATEGORY,
      clientSourceId,
      paymentType: col(r, "method", "payment method", "payment type") || "Bank Transfer",
      date,
      amount: storedMoney(amount, currency),
      currencyCode: currency,
      taxes,
      note: col(r, "notes", "note", "description"),
    });
  });
  if (parsed.length === 0) problems.push("No rows found in the CSV");
  return { rows, problems };
}
