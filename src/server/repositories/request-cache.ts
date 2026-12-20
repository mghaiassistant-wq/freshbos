import { perDatabase } from "../runtime/per-database";

/**
 * A cache that lasts for one read-only, synchronous piece of work (one report, the dashboard), so
 * data every report builds from (all invoices and their lines, all payments, the derived ledger)
 * is loaded once instead of once per report. The dashboard runs the Profit and Loss report four
 * times (two years, cash and accrual); Revenue by Client reads the ledger twice.
 *
 * Only synchronous work may run in a scope: the Durable Object runs nothing else in between, so
 * nothing can change the books while the cache is in use. Async work (an `await`) would let other
 * requests write in the middle, so `withRequestCache` closes the scope as soon as `run` returns,
 * and anything after an `await` loads fresh data.
 */
let scope: { db: object; values: Map<string, unknown> } | null = null;

/** Runs `run` with a cache for `db`. Nested calls share the outer scope. */
export function withRequestCache<T>(db: object, run: () => T): T {
  if (scope) return run();
  scope = { db, values: new Map() };
  try {
    return run();
  } finally {
    scope = null;
  }
}

/** `load()`, or its result from earlier in the same scope. Outside a scope, always `load()`. */
export function requestCached<T>(db: object, key: string, load: () => T): T {
  if (!scope || scope.db !== db) return load();
  if (scope.values.has(key)) return scope.values.get(key) as T;
  const value = load();
  scope.values.set(key, value);
  return value;
}

/**
 * `load()` memoized on the identity of `inputs` (arrays a report already holds): the same arrays
 * give the same result, without holding on to anything once they are gone.
 */
export function memoOn<K extends object, T>(cache: WeakMap<K, T>, key: K, load: () => T): T {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const value = load();
  cache.set(key, value);
  return value;
}

/**
 * Report results kept between requests while the books are unchanged: a Balance Sheet, Trial
 * Balance or cash summary as of a date is a few hundred summed lines, and rebuilding it means reading
 * every invoice, payment and expense. Every change bumps the version (an op that isn't a GET, each
 * alarm run, a restart or restore), which empties the cache, so a write in an open period or a
 * period close is seen at once. Only the Durable Object turns it on: tests write to the database
 * directly. Kept per database (perDatabase): another business's object in the same isolate has its
 * own.
 */
type BooksCache = {
  version: number;
  on: boolean;
  entries: Map<string, { version: number; value: unknown }>;
};
const booksCacheOf = perDatabase<BooksCache>(() => ({ version: 0, on: false, entries: new Map() }));
/** Entries kept (each a small summary). */
const BOOKS_CACHE_ENTRIES = 24;

export function enableBooksCache(db: object, on = true): void {
  const cache = booksCacheOf(db);
  cache.on = on;
  cache.entries.clear();
}

/** The books may have changed: forget what was kept. */
export function booksChanged(db: object): void {
  const cache = booksCacheOf(db);
  cache.version += 1;
  cache.entries.clear();
}

/**
 * `load()`, or its result from an earlier request if the books haven't changed since. `keepIf`
 * decides whether a result is small enough to keep.
 */
export function booksCached<T>(
  db: object,
  key: string,
  load: () => T,
  keepIf: (value: T) => boolean,
): T {
  const cache = booksCacheOf(db);
  if (!cache.on) return load();
  const hit = cache.entries.get(key);
  if (hit && hit.version === cache.version) {
    // Most recently used last.
    cache.entries.delete(key);
    cache.entries.set(key, hit);
    return hit.value as T;
  }
  const version = cache.version;
  const value = load();
  if (version === cache.version && keepIf(value)) {
    cache.entries.set(key, { version, value });
    while (cache.entries.size > BOOKS_CACHE_ENTRIES)
      cache.entries.delete(cache.entries.keys().next().value as string);
  }
  return value;
}
