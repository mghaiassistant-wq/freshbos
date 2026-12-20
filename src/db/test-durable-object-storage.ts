/**
 * Test-only: a stand-in for Durable Object `ctx.storage`, backed by better-sqlite3, with the same
 * restrictions and shapes as the real thing, so code can be tested on the Worker's database driver
 * (createWorkerSqliteDatabase: drizzle-orm/durable-sqlite over SqlStorage) and not only on
 * better-sqlite3, whose `.run()` returns more than the Worker's does.
 * - BEGIN/SAVEPOINT statements are rejected (transactions go through transactionSync()).
 * - `rowsWritten` counts index writes too, so it is NOT the affected-row count.
 * - Blobs bind and come back as ArrayBuffer.
 * - A statement with more than 100 bound parameters is refused, as workerd does
 *   (./sql-parameter-limit.ts).
 */
import Database from "better-sqlite3";
import type {
  CloudflareDurableObjectStorage,
  CloudflareSqlStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "./d1-adapter";
import { assertSqlParameterLimit } from "./sql-parameter-limit";

function toSqlite(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return value;
}

function fromSqlite<T>(row: T): T {
  if (!row || typeof row !== "object") return row;
  for (const [key, value] of Object.entries(row)) {
    if (Buffer.isBuffer(value)) {
      (row as Record<string, unknown>)[key] = value.buffer.slice(
        value.byteOffset,
        value.byteOffset + value.byteLength,
      );
    }
  }
  return row;
}

export function fakeDurableObjectStorage(
  sqlite: Database.Database,
  options: { transactionSync?: boolean } = {},
): CloudflareDurableObjectStorage {
  const sql: CloudflareSqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> {
      if (/^\s*(BEGIN|SAVEPOINT|RELEASE|ROLLBACK|COMMIT)\b/i.test(query)) {
        throw new Error(
          "To execute a transaction, please use the state.storage.transaction() API instead.",
        );
      }
      assertSqlParameterLimit(query);
      const stmt = sqlite.prepare(query);
      const args = bindings.map(toSqlite);
      let rows: T[] = [];
      let rowsWritten = 0;
      if (stmt.reader) {
        rows = (stmt.all(...args) as T[]).map(fromSqlite);
      } else {
        const info = stmt.run(...args);
        rowsWritten = info.changes * 3; // pretend index writes inflate the count
      }
      const columnNames = stmt.reader ? stmt.columns().map((c) => c.name) : [];
      const iterator = rows[Symbol.iterator]();
      const cursor: SqlStorageCursor<T> = {
        toArray: () => [...iterator],
        one: () => {
          const all = [...iterator];
          if (all.length !== 1) throw new Error(`Expected exactly one row, got ${all.length}`);
          return all[0];
        },
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        columnNames,
        rowsRead: rows.length,
        rowsWritten,
        raw<U extends SqlStorageValue[]>() {
          const values = [...iterator].map((r) => columnNames.map((c) => r[c])) as U[];
          return Object.assign(values[Symbol.iterator](), { toArray: () => values });
        },
      };
      return cursor;
    },
  };
  const storage: CloudflareDurableObjectStorage = { sql };
  if (options.transactionSync !== false) {
    storage.transactionSync = <T>(closure: () => T) => sqlite.transaction(closure)();
  }
  return storage;
}
