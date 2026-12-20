/**
 * Durable Object SQLite allows at most 100 bound parameters in one SQL statement
 * (https://developers.cloudflare.com/durable-objects/platform/limits/). better-sqlite3, which the
 * tests run on, allows thousands, so a query whose parameter list grows with the data (an IN list
 * of ids, a multi-row insert) passes every test and then fails in production once a business has
 * enough records. The test setup (src/test-setup.ts) makes better-sqlite3 refuse such statements
 * the way workerd does, using the counter here.
 *
 * App code that needs a list of values in one statement passes it as ONE JSON parameter instead:
 * see ./sql-lists.ts (`inJsonArray`, `jsonList`).
 */
export const DURABLE_OBJECT_MAX_SQL_PARAMETERS = 100;

/**
 * The number of parameters SQLite would allocate for `query`: the highest parameter index, where a
 * bare `?` takes the next index, `?NNN` takes NNN, and each distinct `:name`/`@name`/`$name` takes
 * the next index. Text in string literals, quoted identifiers and comments is skipped.
 */
export function countSqlParameters(query: string): number {
  let max = 0;
  const named = new Set<string>();
  const n = query.length;
  let i = 0;
  while (i < n) {
    const c = query[i];
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n) {
        if (query[i] === c) {
          if (query[i + 1] === c) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
    } else if (c === "[") {
      const end = query.indexOf("]", i + 1);
      i = end < 0 ? n : end + 1;
    } else if (c === "-" && query[i + 1] === "-") {
      const end = query.indexOf("\n", i + 2);
      i = end < 0 ? n : end + 1;
    } else if (c === "/" && query[i + 1] === "*") {
      const end = query.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === "?") {
      i++;
      let digits = "";
      while (i < n && query[i] >= "0" && query[i] <= "9") digits += query[i++];
      max = digits ? Math.max(max, Number(digits)) : max + 1;
    } else if ((c === ":" || c === "@" || c === "$") && /[A-Za-z_]/.test(query[i + 1] ?? "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(query[j])) j++;
      const name = query.slice(i, j);
      if (!named.has(name)) {
        named.add(name);
        max += 1;
      }
      i = j;
    } else {
      i++;
    }
  }
  return max;
}

/** Throws like workerd when `query` needs more bound parameters than Durable Object SQLite allows. */
export function assertSqlParameterLimit(query: string): void {
  const count = countSqlParameters(query);
  if (count > DURABLE_OBJECT_MAX_SQL_PARAMETERS) {
    throw new Error(
      `too many SQL variables: SQLITE_ERROR (${count} bound parameters; Durable Object SQLite allows ${DURABLE_OBJECT_MAX_SQL_PARAMETERS}). Pass a list as one JSON parameter (src/db/sql-lists.ts). Query: ${query.slice(0, 200)}`,
    );
  }
}
