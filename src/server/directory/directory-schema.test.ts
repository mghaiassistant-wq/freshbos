/**
 * The directory's identity tables (./schema.ts) have the columns of a business database's (src/db
 * migrations): rows copy between them unchanged, and Better Auth's Drizzle schema fits both.
 */
import { describe, expect, it } from "vite-plus/test";
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { ensureAuthTables } from "../services/auth-store";
import { DIRECTORY_MIGRATIONS, IDENTITY_TABLES, migrateDirectory } from "./schema";
import { createTestDirectory } from "./test-directory";

function columns(sqlite: { prepare(sql: string): { all(): unknown[] } }, table: string) {
  return (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<Record<string, unknown>>)
    .map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

describe("directory schema", () => {
  it("has a business database's identity tables, column for column", () => {
    const business = createDatabase(":memory:");
    business.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(business.sqlite);
    ensureAuthTables(business.sqlite as never);
    const directory = createTestDirectory();
    for (const table of IDENTITY_TABLES) {
      const expected = columns(business.sqlite, table);
      const actual = columns(directory.sqlite, table);
      if (table === "auth_api_tokens") {
        // A personal access token belongs to one business.
        expect(actual.find((c) => c.name === "business_id")).toMatchObject({ notnull: 1 });
        expect(actual.filter((c) => c.name !== "business_id")).toEqual(expected);
      } else {
        expect(actual, table).toEqual(expected);
      }
    }
  });

  it("migrates once", () => {
    const directory = createTestDirectory();
    migrateDirectory(directory.sqlite);
    expect(
      directory.sqlite.prepare("SELECT COUNT(*) AS n FROM directory_migrations").get(),
    ).toEqual({ n: DIRECTORY_MIGRATIONS.length });
  });
});
