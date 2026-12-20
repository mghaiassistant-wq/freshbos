/**
 * Test-only: a directory (./service.ts) in-process, on its own in-memory database, the way the
 * directory Durable Object keeps sign-in data apart from a business's books.
 */
import Database from "better-sqlite3";
import { createWorkerSqliteDatabase } from "../../db/d1-adapter";
import { fakeDurableObjectStorage } from "../../db/test-durable-object-storage";
import { migrateDirectory } from "./schema";
import { DirectoryService, localDirectoryClient } from "./service";

export function createTestDirectory(
  opts: { fetch?: (input: string, init?: RequestInit) => Promise<Response> } = {},
) {
  const database = createWorkerSqliteDatabase(fakeDurableObjectStorage(new Database(":memory:")));
  migrateDirectory(database.sqlite);
  const service = new DirectoryService({
    db: database.db,
    sqlite: database.sqlite,
    fetch: opts.fetch,
  });
  return { ...database, service, client: localDirectoryClient(service) };
}

export type TestDirectory = ReturnType<typeof createTestDirectory>;
