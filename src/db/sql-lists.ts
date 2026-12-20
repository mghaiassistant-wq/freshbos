/**
 * Lists of values in SQL without one bound parameter per value. Durable Object SQLite allows at most
 * 100 bound parameters per statement (./sql-parameter-limit.ts), so an `IN (?, ?, ...)` list built
 * from data (ids of a client's invoices, a bulk action's selection) fails once the list is long.
 * These pass the whole list as ONE JSON parameter and let SQLite unpack it with json_each().
 */
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

/** `(SELECT value FROM json_each(?))` with the list as one JSON parameter: use after IN / NOT IN. */
export function jsonList(values: readonly (string | number)[]): SQL {
  return sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** `column IN (list)` for any length of list, with one bound parameter. An empty list matches nothing. */
export function inJsonArray(column: SQLWrapper, values: readonly (string | number)[]): SQL {
  return values.length ? sql`${column} IN ${jsonList(values)}` : sql`0`;
}

/** `column NOT IN (list)` for any length of list, with one bound parameter. An empty list matches every row. */
export function notInJsonArray(column: SQLWrapper, values: readonly (string | number)[]): SQL {
  return values.length ? sql`${column} NOT IN ${jsonList(values)}` : sql`1`;
}

/** For hand-written SQL: the text and parameter of an IN list, `IN (SELECT value FROM json_each(?))`. */
export const JSON_LIST_SQL = "(SELECT value FROM json_each(?))";
export function jsonListParam(values: readonly unknown[]): string {
  return JSON.stringify(values);
}
