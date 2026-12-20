/**
 * Large books (#422, #423, #488): a screen never asks for every row of a big table. A list of
 * invoices, payments, clients… is read a page at a time (`limit`), for one client or record
 * (`clientSourceId`, `invoiceSourceId`, `projectSourceId`, `entitySourceId`), or through a list
 * page's own endpoint (/api/invoices/list, /api/clients/list…) that filters, sorts and pages on the
 * server.
 *
 * This test reads src/client for `useResourceList("<big table>")` and `apiGet("/api/resources/<big
 * table>")` calls with none of those, and fails on any that isn't in KNOWN below (empty: a picker
 * searches on the server instead, src/client/components/client-picker.tsx).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** Tables that grow with the books (tens of thousands of rows in a big import). */
const BIG = [
  "invoices",
  "payments",
  "clients",
  "estimates",
  "bills",
  "billPayments",
  "expenses",
  "timeEntries",
  "creditNotes",
  "sentEmails",
  "auditLogs",
  "onlinePaymentOrders",
  "bankTransactions",
  "otherIncomes",
];

/** What bounds a list request. */
const BOUNDED = /\blimit\b|SourceId\b|clientid=|invoiceid=|projectid=/;

/**
 * Whole lists still read, per file and table. Empty since #492: pickers search on the server
 * (src/client/components/client-picker.tsx) and every screen reads a page or one record's rows.
 * Never add an entry.
 */
const KNOWN: Record<string, number> = {};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** The text of the call starting at `start` (up to its closing parenthesis). */
function callText(source: string, start: number): string {
  let depth = 0;
  for (let i = source.indexOf("(", start); i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")" && --depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

function wholeListReads(root: string): Record<string, number> {
  const found: Record<string, number> = {};
  const add = (file: string, table: string) => {
    const key = `${relative(root, file)} ${table}`;
    found[key] = (found[key] ?? 0) + 1;
  };
  const hook = /useResourceList(?:<[^(]*?>)?\(\s*"(\w+)"/g;
  const url = /apiGet(?:<[^(]*?>)?\(\s*["'`]\/api\/resources\/(\w+)(\?[^"'`]*)?["'`]/g;
  for (const file of sourceFiles(root)) {
    const source = readFileSync(file, "utf-8");
    for (const m of source.matchAll(hook))
      if (BIG.includes(m[1]) && !BOUNDED.test(callText(source, m.index))) add(file, m[1]);
    for (const m of source.matchAll(url))
      if (BIG.includes(m[1]) && !BOUNDED.test(m[2] ?? "")) add(file, m[1]);
  }
  return found;
}

describe("whole lists of big tables", () => {
  it("are read only where already known (and those only ever go down)", () => {
    const found = wholeListReads(join(__dirname));
    const over = Object.entries(found)
      .filter(([key, n]) => n > (KNOWN[key] ?? 0))
      .map(([key, n]) => `${key}: ${n} (allowed ${KNOWN[key] ?? 0})`);
    expect(over, "read a page (limit), one client's or record's rows, or a list endpoint").toEqual(
      [],
    );
    // A fixed one: lower its count in KNOWN.
    const fixed = Object.entries(KNOWN)
      .filter(([key, n]) => (found[key] ?? 0) < n)
      .map(([key, n]) => `${key}: ${found[key] ?? 0} (KNOWN says ${n})`);
    expect(fixed, "lower these in KNOWN").toEqual([]);
  });
});
