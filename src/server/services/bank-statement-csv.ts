/**
 * Reads bank and card statement CSVs into rows with a direction (money in or money out).
 *
 * Banks disagree on layout: some use one signed Amount column, some split Debit/Credit (or
 * Withdrawals/Deposits, Money out/Money in) columns, some add a Dr/Cr indicator column, and some
 * prefix the header with summary lines. They also disagree on the sign of a signed Amount: most
 * banks and card issuers export money in as positive and money out as negative, but a few card
 * issuers export charges as positive and payments as negative. `amountSign` picks the convention;
 * "auto" detects it from the file (see `detectPositiveIsOut`).
 *
 * Pure: no database access, so it can be tested against fixture files.
 */

/** How to read a signed Amount column. */
export type AmountSign = (typeof AMOUNT_SIGNS)[number];

export const AMOUNT_SIGNS = ["auto", "positive-in", "positive-out"] as const;

export type CsvStatementRow = {
  /** Line number in the file (1-based), used for a stable transaction id. */
  line: number;
  rawDate: string;
  description: string;
  merchant: string;
  currency: string | null;
  /** Always positive. */
  amount: number;
  direction: "in" | "out";
};

export type CsvStatementParse = {
  rows: CsvStatementRow[];
  /**
   * How the single Amount column was read: a sign convention, or "unsigned" when every amount was
   * positive and the direction came from a Dr/Cr column or the description. Null when the file has
   * separate debit and credit columns.
   */
  amountSign: Exclude<AmountSign, "auto"> | "unsigned" | null;
};

/** Splits one CSV line, honouring double-quoted fields. */
export function splitCsvLine(line: string, delimiter = ","): string[] {
  const cols: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/**
 * Parses a money cell into a signed number. Handles "-45.00", "(45.00)", "45.00-", "45.00 DR",
 * "$1,234.56", "1.234,56" / "1 234,56" (decimal comma) and "+660". Returns null for an empty or
 * non-numeric cell.
 */
export function parseMoneyCell(raw: string | undefined, decimalComma = false): number | null {
  let s = (raw ?? "").trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  const suffix = s.match(/\s*(DR|CR)\.?$/i);
  if (suffix) {
    if (suffix[1].toUpperCase() === "DR") negative = !negative;
    s = s.slice(0, suffix.index);
  }
  if (/-\s*$/.test(s)) {
    negative = !negative;
    s = s.replace(/-\s*$/, "");
  }
  if (/^\s*[^0-9]*-/.test(s)) {
    negative = !negative;
    s = s.replace("-", "");
  }
  s = s.replaceAll(/[^0-9.,]/g, "");
  if (!/\d/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    // Whichever separator comes last is the decimal point.
    s = lastComma > lastDot ? s.replaceAll(".", "").replace(",", ".") : s.replaceAll(",", "");
  } else if (lastComma >= 0) {
    // "1,234" is a thousands separator; "12,50" is a decimal comma.
    const decimals = s.length - lastComma - 1;
    s =
      decimalComma || (decimals > 0 && decimals !== 3 && s.indexOf(",") === lastComma)
        ? s.replace(",", ".")
        : s.replaceAll(",", "");
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

const DATE_CELL = /^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{8})\b/;

function looksLikeDate(cell: string | undefined): boolean {
  return DATE_CELL.test((cell ?? "").trim());
}

const HEADER_WORDS =
  /date|desc|amount|debit|credit|withdraw|deposit|payee|merchant|memo|money (in|out)|paid (in|out)|balance/;

type Columns = {
  date: number;
  descriptions: number[];
  merchant: number;
  amounts: number[];
  debit: number;
  credit: number;
  type: number;
  currency: number;
};

const norm = (c: string) => c.toLowerCase().replaceAll(/\s+/g, " ").trim();

/** A Dr/Cr or transaction-type column that says which way the money went. */
function isTypeHeader(c: string): boolean {
  return (
    /^(transaction )?type$/.test(c) ||
    /^(dr\/cr|cr\/dr|debit\/credit|credit\/debit|d\/c|c\/d)( indicator)?$/.test(c) ||
    /indicator$/.test(c) ||
    c === "details"
  );
}

function mapHeader(header: string[]): Columns {
  const h = header.map(norm);
  const find = (pred: (c: string, i: number) => boolean) => h.findIndex(pred);
  const hasDescription = h.some((c) => /^description\b|^desc\b|^narrative/.test(c));
  // "Details" is a Dr/Cr column next to a Description column, and the description otherwise.
  const type = find((c) => isTypeHeader(c) && (c !== "details" || hasDescription));
  const isType = (i: number) => i === type;
  // "Posted date" or "Transaction date" over "Value date"; any column with "date" otherwise.
  let date = find((c) => c === "date" || c === "transaction date" || c === "posted date");
  if (date < 0) date = find((c) => c.includes("date"));
  const merchant = find((c) =>
    ["merchant", "vendor", "payee", "name", "counter party", "counterparty", "payee name"].includes(
      c,
    ),
  );
  let descriptions = h
    .map((c, i) => (/^description\b|^desc\b|^narrative|^transaction description/.test(c) ? i : -1))
    .filter((i) => i >= 0);
  if (descriptions.length === 0) {
    descriptions = h
      .map((c, i) =>
        ["memo", "details", "reference", "transaction details", "particulars"].includes(c) &&
        !isType(i)
          ? i
          : -1,
      )
      .filter((i) => i >= 0)
      .slice(0, 1);
  }
  const amounts = h
    .map((c, i) =>
      !isType(i) &&
      (c === "amount" ||
        c === "total" ||
        c === "value" ||
        c === "transaction amount" ||
        /^amount \(?[a-z]{3}\)?$/.test(c) ||
        /^[a-z]{3}\$$/.test(c))
        ? i
        : -1,
    )
    .filter((i) => i >= 0);
  const debit = find(
    (c, i) =>
      !isType(i) &&
      !c.includes("balance") &&
      (c.includes("debit") ||
        c.includes("withdraw") ||
        c.includes("outflow") ||
        c === "charge" ||
        c === "charges" ||
        c === "money out" ||
        c === "paid out" ||
        c === "spent"),
  );
  const credit = find(
    (c, i) =>
      !isType(i) &&
      !c.includes("balance") &&
      (c.includes("credit") ||
        c.includes("deposit") ||
        c.includes("inflow") ||
        c === "payment" ||
        c === "payments" ||
        c === "money in" ||
        c === "paid in" ||
        c === "received"),
  );
  const currency = find((c) => c === "currency" || c === "curr" || c === "currency code");
  return {
    date: date < 0 ? 0 : date,
    descriptions,
    merchant,
    amounts,
    debit,
    credit,
    type,
    currency,
  };
}

/** Columns for a file with no header row. */
function guessHeaderless(first: string[]): Columns {
  const base = { merchant: -1, type: -1, currency: -1 };
  // Wells Fargo style: "date","-45.00","*","","DESCRIPTION"
  if (first.length === 5 && parseMoneyCell(first[1]) !== null && first[2] === "*") {
    return { ...base, date: 0, descriptions: [4], amounts: [1], debit: -1, credit: -1 };
  }
  // date, description, amount
  if (first.length === 3) {
    return { ...base, date: 0, descriptions: [1], amounts: [2], debit: -1, credit: -1 };
  }
  // date, description, debit, credit[, balance]
  return { ...base, date: 0, descriptions: [1], amounts: [], debit: 2, credit: 3 };
}

/** Which way a Dr/Cr or type cell says the money went, if it says. */
function directionFromType(cell: string | undefined): "in" | "out" | null {
  const v = (cell ?? "").trim().toLowerCase();
  if (!v) return null;
  if (/^(dr|d|debit)$|debit|withdraw|purchase|sale|charge|fee|check|cheque|atm|pos\b/.test(v))
    return "out";
  if (/^(cr|c|credit)$|credit|deposit|refund|return|interest|payment/.test(v)) return "in";
  return null;
}

/** Text that marks money coming in, for files whose amounts are all positive. */
const MONEY_IN_TEXT =
  /payment thank you|paiement merci|payment received|refund|deposit|credit|interest paid|transfer from/i;

/** A card's own description of a payment the cardholder made to it. */
const CARD_PAYMENT = /thank you|merci|payment received|autopay payment|payment - received/i;

/**
 * Auto-detects the sign convention of a single signed Amount column. Most banks and card issuers
 * export money in as positive. Some card issuers export charges as positive and payments as
 * negative: that is recognised when the negative rows are card payments ("PAYMENT - THANK YOU")
 * and the positive rows are not.
 */
function detectPositiveIsOut(values: Array<{ amount: number; description: string }>): boolean {
  const negatives = values.filter((v) => v.amount < 0);
  const positives = values.filter((v) => v.amount > 0);
  if (negatives.length === 0) return false;
  const negPayments = negatives.filter((v) => CARD_PAYMENT.test(v.description)).length;
  const posPayments = positives.filter((v) => CARD_PAYMENT.test(v.description)).length;
  return negPayments > 0 && posPayments === 0;
}

/** Splits the file into lines and finds the header row, skipping summary lines above it. */
function findHeader(lines: string[][]): number {
  for (let i = 0; i < Math.min(lines.length, 20); i++) {
    const cols = lines[i].map(norm);
    if (looksLikeDate(lines[i][0]) || cols.some((c) => looksLikeDate(c))) return -1;
    const hasDate = cols.some((c) => c.includes("date"));
    const hasMoney = cols.some((c) => HEADER_WORDS.test(c) && !c.includes("date"));
    if (hasDate && hasMoney) return i;
  }
  return -1;
}

function detectDelimiter(sample: string): string {
  const count = (ch: string) => sample.split(ch).length - 1;
  const counts: Array<[string, number]> = [
    [",", count(",")],
    [";", count(";")],
    ["\t", count("\t")],
  ];
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ",";
}

export function parseCsvStatement(
  content: string,
  amountSign: AmountSign = "auto",
): CsvStatementParse {
  const rawLines = content
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (rawLines.length === 0) return { rows: [], amountSign: null };

  const delimiter = detectDelimiter(rawLines.slice(0, 5).join("\n"));
  const decimalComma = delimiter !== ",";
  const lines = rawLines.map((l) => splitCsvLine(l, delimiter));

  let headerAt = findHeader(lines);
  // A one-line header with no date column ("Description,Amount") still counts as a header.
  if (headerAt < 0 && !looksLikeDate(lines[0][0])) {
    const cols = lines[0].map(norm);
    if (cols.some((c) => HEADER_WORDS.test(c))) headerAt = 0;
  }
  const columns = headerAt >= 0 ? mapHeader(lines[headerAt]) : guessHeaderless(lines[0]);
  const start = headerAt >= 0 ? headerAt + 1 : 0;

  type Pending = Omit<CsvStatementRow, "amount" | "direction"> & {
    signed: number | null;
    debit: number | null;
    credit: number | null;
    typeDirection: "in" | "out" | null;
  };
  const pending: Pending[] = [];
  for (let i = start; i < lines.length; i++) {
    const cols = lines[i];
    if (cols.length < 2) continue;
    const rawDate = cols[columns.date] ?? "";
    // Footer and summary lines ("Total", "Ending balance") have no date.
    if (!looksLikeDate(rawDate) && Number.isNaN(Date.parse(rawDate))) continue;
    const desc = columns.descriptions
      .map((idx) => cols[idx] ?? "")
      .filter(Boolean)
      .join(" ")
      .trim();
    const merch = columns.merchant >= 0 ? (cols[columns.merchant] ?? "") : "";
    let signed: number | null = null;
    for (const idx of columns.amounts) {
      signed = parseMoneyCell(cols[idx], decimalComma);
      if (signed !== null) break;
    }
    pending.push({
      line: i + 1,
      rawDate,
      description: desc || merch,
      merchant: merch || desc,
      currency: columns.currency >= 0 ? cols[columns.currency] || null : null,
      signed,
      debit: columns.debit >= 0 ? parseMoneyCell(cols[columns.debit], decimalComma) : null,
      credit: columns.credit >= 0 ? parseMoneyCell(cols[columns.credit], decimalComma) : null,
      typeDirection: columns.type >= 0 ? directionFromType(cols[columns.type]) : null,
    });
  }

  const splitColumns = columns.debit >= 0 && columns.credit >= 0;
  const useAmount = !splitColumns && columns.amounts.length > 0;
  const signedValues = pending
    .filter((p) => p.signed !== null && p.signed !== 0)
    .map((p) => ({ amount: p.signed as number, description: p.description }));
  const unsigned = signedValues.every((v) => v.amount > 0);
  const resolvedSign: Exclude<AmountSign, "auto"> =
    amountSign !== "auto"
      ? amountSign
      : detectPositiveIsOut(signedValues)
        ? "positive-out"
        : "positive-in";

  const rows: CsvStatementRow[] = [];
  for (const p of pending) {
    let amount = 0;
    let direction: "in" | "out" | null = null;
    if (useAmount) {
      const v = p.signed;
      if (v === null || v === 0) continue;
      amount = Math.abs(v);
      if (amountSign === "auto" && unsigned) {
        // Every amount is positive, so the sign says nothing. A Dr/Cr column says which way;
        // without one, the description is the only clue ("Deposit", "Refund", "Payment - thank
        // you"), and anything else is a charge.
        direction = p.typeDirection ?? (MONEY_IN_TEXT.test(p.description) ? "in" : "out");
      } else {
        direction = v > 0 === (resolvedSign === "positive-in") ? "in" : "out";
      }
    } else {
      // Separate debit and credit columns (or just one of them): the column says which way.
      if (p.debit !== null && p.debit !== 0) {
        amount = Math.abs(p.debit);
        direction = "out";
      } else if (p.credit !== null && p.credit !== 0) {
        amount = Math.abs(p.credit);
        direction = "in";
      } else {
        continue;
      }
    }
    rows.push({
      line: p.line,
      rawDate: p.rawDate,
      description: p.description,
      merchant: p.merchant,
      currency: p.currency,
      amount,
      direction,
    });
  }
  return {
    rows,
    amountSign: !useAmount ? null : amountSign === "auto" && unsigned ? "unsigned" : resolvedSign,
  };
}
