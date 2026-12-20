import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { inArray } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { countSqlParameters } from "./sql-parameter-limit";
import { inJsonArray, notInJsonArray } from "./sql-lists";
import { fakeDurableObjectStorage } from "./test-durable-object-storage";

const things = sqliteTable("things", { id: text("id").primaryKey() });

function setup() {
  const sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE things (id TEXT PRIMARY KEY)");
  const insert = sqlite.prepare("INSERT INTO things (id) VALUES (?)");
  for (let i = 0; i < 300; i++) insert.run(`t${i}`);
  return { sqlite, db: drizzle(sqlite) };
}

describe("Durable Object SQLite parameter limit", () => {
  it("counts parameters like SQLite, ignoring literals and comments", () => {
    expect(countSqlParameters("SELECT ? , ?")).toBe(2);
    expect(countSqlParameters("SELECT '?', \"?\", [?], `?` -- ?\n /* ? */ , ?")).toBe(1);
    expect(countSqlParameters("SELECT ?5, ?")).toBe(6);
    expect(countSqlParameters("SELECT :a, @b, $c, :a, json_extract(x, '$.a')")).toBe(3);
  });

  it("refuses more than 100 bound parameters, in every test, like workerd", () => {
    const { db } = setup();
    const ids = Array.from({ length: 101 }, (_, i) => `t${i}`);
    expect(() => db.select().from(things).where(inArray(things.id, ids)).all()).toThrow(
      /too many SQL variables/,
    );
    const hundred = ids.slice(0, 100);
    expect(db.select().from(things).where(inArray(things.id, hundred)).all()).toHaveLength(100);
  });

  it("the fake Durable Object storage refuses them too", () => {
    const { sqlite } = setup();
    const storage = fakeDurableObjectStorage(sqlite);
    const list = Array.from({ length: 101 }, () => "?").join(", ");
    expect(() => storage.sql.exec(`SELECT * FROM things WHERE id IN (${list})`)).toThrow(
      /too many SQL variables/,
    );
  });

  it("inJsonArray matches any number of values with one parameter", () => {
    const { db } = setup();
    const ids = Array.from({ length: 250 }, (_, i) => `t${i}`);
    expect(db.select().from(things).where(inJsonArray(things.id, ids)).all()).toHaveLength(250);
    expect(db.select().from(things).where(notInJsonArray(things.id, ids)).all()).toHaveLength(50);
    expect(db.select().from(things).where(inJsonArray(things.id, [])).all()).toHaveLength(0);
    expect(db.select().from(things).where(notInJsonArray(things.id, [])).all()).toHaveLength(300);
  });
});
