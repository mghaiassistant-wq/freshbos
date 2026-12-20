/**
 * Import Items (Items and Services → More Actions → Import Items) reads a CSV by its header names,
 * the way Import Clients and Import Expenses do (#685). Columns may come in any order; the template's
 * headers (Name, Description, SKU, Stock, Rate, Currency) and Export Items' headers (name,
 * description, sku, current_stock, rate, currency) both work. Every row is checked first: a file with
 * any bad row imports nothing, so fixing the file and importing again never duplicates rows.
 */
import { isKnownCurrency } from "../../shared/currencies";
import { itemRateProblem, parseLocalizedAmount, storedItemRate } from "../../shared/money";

type ItemField = "name" | "description" | "sku" | "stock" | "rate" | "currency";

const ITEM_COLUMNS: Record<ItemField, string[]> = {
  name: ["name", "item name", "item", "title"],
  description: ["description", "item description", "notes"],
  sku: ["sku", "item sku", "code"],
  stock: ["stock", "current stock", "current_stock", "inventory", "quantity", "qty"],
  rate: ["rate", "unit cost", "unit_cost", "price", "unit price", "amount"],
  currency: ["currency", "currency code", "currency_code"],
};

const norm = (h: string) => h.trim().toLowerCase().replaceAll(/\s+/g, " ");

function fieldFor(header: string): ItemField | null {
  const h = norm(header);
  for (const [field, aliases] of Object.entries(ITEM_COLUMNS) as Array<[ItemField, string[]]>) {
    if (aliases.includes(h) || aliases.includes(h.replaceAll("_", " "))) return field;
  }
  return null;
}

/** Headers no item field reads, shown before importing. */
export function unknownItemCsvHeaders(headers: string[]): string[] {
  return headers.filter((h) => h.trim() !== "" && fieldFor(h) === null);
}

export type ImportedItem = {
  name: string;
  description: string;
  sku: string;
  /** Tracked stock, or null when the row leaves Stock blank (inventory not tracked). */
  stock: string | null;
  /**
   * Unit cost as an item stores it (storedItemRate): up to 4 decimals, at least the currency's
   * stored scale ("1234.50", "0.0055", "1500.00" for JPY, which every amount stores in cents).
   */
  rate: string;
  currency: string;
};

export type ItemImportPlan = {
  items: ImportedItem[];
  /** "Line 3: …" messages. When there are any, nothing should be imported. */
  problems: string[];
  /** Rows skipped because an item with the same name already exists (or appears earlier in the file). */
  duplicates: number;
};

/**
 * Validate a parsed CSV (parseCsv rows) and build the items to create. `existingNames` are the names
 * of items already in the account; a row with one of them is skipped as a duplicate, like Import
 * Clients does.
 */
export function planItemImport(
  rows: Array<Record<string, string>>,
  opts: {
    existingNames?: Iterable<string>;
    defaultCurrency: string;
    locale?: string;
    /** The file line each row starts on (parseCsvRecords); else rows are counted from line 2. */
    lines?: readonly number[];
  },
): ItemImportPlan {
  const headers = Object.keys(rows[0] ?? {});
  const columnOf = new Map<ItemField, string>();
  for (const h of headers) {
    const f = fieldFor(h);
    if (f && !columnOf.has(f)) columnOf.set(f, h);
  }
  const problems: string[] = [];
  if (rows.length > 0 && !columnOf.has("name")) {
    problems.push(`The CSV needs a "Name" column (found: ${headers.join(", ") || "none"})`);
    return { items: [], problems, duplicates: 0 };
  }
  const get = (r: Record<string, string>, f: ItemField) => {
    const col = columnOf.get(f);
    return col === undefined ? "" : (r[col] ?? "").trim();
  };
  const known = new Set(Array.from(opts.existingNames ?? [], (n) => norm(n)));
  const items: ImportedItem[] = [];
  let duplicates = 0;
  rows.forEach((r, idx) => {
    const line = opts.lines?.[idx] ?? idx + 2; // the header is line 1
    if (Object.values(r).every((v) => v.trim() === "")) return;
    const name = get(r, "name");
    const currency = (get(r, "currency") || opts.defaultCurrency).toUpperCase();
    const rateText = get(r, "rate");
    const stockText = get(r, "stock");
    const rowProblems: string[] = [];
    if (!name) rowProblems.push("needs a name");
    if (!isKnownCurrency(currency))
      rowProblems.push(`"${get(r, "currency")}" is not a currency code like USD`);
    let rate = "0";
    if (rateText) {
      const parsed = parseLocalizedAmount(rateText, opts.locale);
      if (parsed === null) rowProblems.push(`rate "${rateText}" is not a number`);
      else if (parsed.startsWith("-")) rowProblems.push(`rate "${rateText}" can't be negative`);
      else {
        // Up to 4 decimals, as an item saved from an invoice line keeps (#688, #763).
        const problem = isKnownCurrency(currency) ? itemRateProblem(parsed, currency) : null;
        if (problem) rowProblems.push(`rate "${rateText}": ${problem}`);
        else rate = parsed;
      }
    }
    let stock: string | null = null;
    if (stockText) {
      const parsed = parseLocalizedAmount(stockText, opts.locale);
      if (parsed === null || !/^\d+$/.test(parsed))
        rowProblems.push(`stock "${stockText}" must be a whole number of 0 or more`);
      else stock = String(Number(parsed));
    }
    if (rowProblems.length) {
      problems.push(`Line ${line}: ${rowProblems.join("; ")}`);
      return;
    }
    if (known.has(norm(name))) {
      duplicates++;
      return;
    }
    known.add(norm(name));
    items.push({
      name,
      description: get(r, "description"),
      sku: get(r, "sku"),
      stock,
      rate: storedItemRate(rate, currency),
      currency,
    });
  });
  return { items, problems, duplicates };
}
