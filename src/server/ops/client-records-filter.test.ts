/**
 * A client's records read with ?clientSourceId= (the client page's tabs, #488/#492). Time entries and
 * projects from an older FreshBooks import keep their client only in the raw data (`client_id`),
 * with an empty client column: they are still that client's.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = (
    await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data;
  const other = (
    await app.request("POST", "/api/resources/clients", { organization: "Example Fiber" })
  ).json.data;
  return { app, client: String(client.sourceId), other: String(other.sourceId) };
}

describe("a client's records", () => {
  it("include imported time entries whose client is only in the raw data", async () => {
    const { app, client, other } = await setup();
    const insert = app.sqlite.prepare(
      `INSERT INTO time_entries (source_id, client_source_id, started_at, duration, note, is_logged, raw_json)
       VALUES (?, ?, ?, 3600, ?, 1, ?)`,
    );
    // Imported shape: no client column, FreshBooks' numeric client_id in the raw data.
    insert.run(
      "te-imported",
      null,
      "2025-01-02T10:00:00Z",
      "Imported",
      JSON.stringify({ client_id: Number(client) || client, note: "Imported" }),
    );
    insert.run("te-column", client, "2025-01-03T10:00:00Z", "Stored", JSON.stringify({}));
    insert.run(
      "te-other",
      other,
      "2025-01-04T10:00:00Z",
      "Someone else's",
      JSON.stringify({ client_id: Number(client) || client }),
    );
    insert.run("te-none", null, "2025-01-05T10:00:00Z", "No client", JSON.stringify({}));

    const ids = (rows: Array<{ sourceId: string }>) => rows.map((r) => r.sourceId).sort();
    const all = (await app.request("GET", `/api/resources/timeEntries?clientSourceId=${client}`))
      .json.data;
    expect(ids(all)).toEqual(["te-column", "te-imported"]);
    expect(all.find((r: { sourceId: string }) => r.sourceId === "te-imported")).toMatchObject({
      clientSourceId: client,
      clientName: "Acme Inc.",
    });
    // A page of them (read in SQL) matches the same rows.
    const page = (
      await app.request("GET", `/api/resources/timeEntries?clientSourceId=${client}&limit=10`)
    ).json.data;
    expect(ids(page)).toEqual(["te-column", "te-imported"]);
    const others = (
      await app.request("GET", `/api/resources/timeEntries?clientSourceId=${other}&limit=10`)
    ).json.data;
    expect(ids(others)).toEqual(["te-other"]);
  });
});
