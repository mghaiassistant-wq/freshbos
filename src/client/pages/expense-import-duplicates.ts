/**
 * The duplicate check for Import Expenses from CSV (#338): each row of the file is checked against
 * the expenses already in the books (POST /api/expenses/duplicates/batch, 500 rows a request) and
 * against the rows above it in the same file. The preview marks likely duplicates with the reasons,
 * and rows that are almost certainly the same expense start unticked (skipped).
 */
import { apiSend } from "../lib/api";
import type { DuplicateHit } from "../components/duplicate-expense-check";
import {
  duplicatesWithinBatch,
  isHighConfidenceDuplicate,
  normalizeSensitivity,
} from "../../shared/expense-duplicates";
import type { DuplicateCandidate, DuplicateSensitivity } from "../../shared/expense-duplicates";

/** Rows per request to /api/expenses/duplicates/batch (the op's limit). */
export const DUPLICATE_BATCH_SIZE = 500;

export type ImportRowCheck = {
  /** Expenses (or receipts waiting for review) already in the books this row looks like, best first. */
  book: DuplicateHit[];
  /** An earlier row of the same file this row repeats (`index` into the rows), or null. */
  inFile: { index: number; score: number; reasons: string[] } | null;
  /** The best score of any match, 0 when none. */
  score: number;
  /** Sure enough that the row is skipped unless the user ticks it. */
  skipByDefault: boolean;
};

/** Combines the books' matches (one list per row) with the repeats inside the file. */
export function importRowChecks(
  rows: DuplicateCandidate[],
  book: DuplicateHit[][],
  sensitivity: DuplicateSensitivity,
): ImportRowCheck[] {
  const inFile = duplicatesWithinBatch(rows, sensitivity);
  return rows.map((_, i) => {
    const hits = sensitivity === "off" ? [] : (book[i] ?? []);
    const score = Math.max(0, hits[0]?.score ?? 0, inFile[i]?.score ?? 0);
    return {
      book: hits,
      inFile: inFile[i],
      score,
      skipByDefault: score > 0 && isHighConfidenceDuplicate(score),
    };
  });
}

/**
 * Asks the server about every row (in requests of 500) and adds the repeats inside the file.
 * Throws when a request fails: the caller imports without the check, and says so.
 */
export async function checkImportRows(
  rows: Array<DuplicateCandidate & { amount: number }>,
): Promise<{ checks: ImportRowCheck[]; sensitivity: DuplicateSensitivity }> {
  const book: DuplicateHit[][] = [];
  let sensitivity: DuplicateSensitivity = "balanced";
  for (let start = 0; start < rows.length; start += DUPLICATE_BATCH_SIZE) {
    const chunk = rows.slice(start, start + DUPLICATE_BATCH_SIZE);
    const res = await apiSend<{
      data: Array<{ index: number; matches: DuplicateHit[] }>;
      sensitivity: DuplicateSensitivity;
    }>("/api/expenses/duplicates/batch", "POST", {
      rows: chunk.map((r) => ({
        date: r.date,
        amount: r.amount,
        currencyCode: r.currency,
        vendor: r.vendor,
      })),
    });
    sensitivity = normalizeSensitivity(res.sensitivity);
    for (const item of res.data ?? []) book[start + item.index] = item.matches ?? [];
  }
  return { checks: importRowChecks(rows, book, sensitivity), sensitivity };
}
