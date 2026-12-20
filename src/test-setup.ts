/**
 * Runs before every test file (vite.config.ts test.setupFiles). Makes better-sqlite3 refuse a
 * statement with more than 100 bound parameters, as Durable Object SQLite does in production
 * (src/db/sql-parameter-limit.ts), so a query whose parameter list grows with the data fails in the
 * tests instead of on a business with many records.
 */
import Database from "better-sqlite3";
import { assertSqlParameterLimit } from "./db/sql-parameter-limit";
import { CHARGE_RETRY_BACKOFF_MS } from "./server/stripe";

const proto = Database.prototype as unknown as {
  prepare: (source: string) => unknown;
  __freshbosParameterLimit?: boolean;
};
if (!proto.__freshbosParameterLimit) {
  const prepare = proto.prepare;
  proto.prepare = function (this: unknown, source: string) {
    assertSqlParameterLimit(source);
    return prepare.call(this, source);
  };
  proto.__freshbosParameterLimit = true;
}

// A saved-method charge whose answer is lost is asked again after a pause (src/server/stripe.ts):
// no pauses in tests.
CHARGE_RETRY_BACKOFF_MS.fill(0);
