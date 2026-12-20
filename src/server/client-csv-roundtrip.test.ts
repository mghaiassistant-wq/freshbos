/**
 * Clients → Export Clients, then Import Clients (src/client/lib/client-csv.ts): every client field
 * survives the round trip, and editing a client keeps its shipping address and tax ID.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  clientCsvRow,
  clientCsvRowToBody,
  unknownClientCsvHeaders,
} from "../client/lib/client-csv";
import { parseCsv, toCsv } from "../client/lib/csv";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;

const FULL_CLIENT = {
  organization: "Acme Inc.",
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  bus_phone: "+1 555 0100",
  mob_phone: "555 0101",
  home_phone: "555 0102",
  fax: "555 0103",
  currencyCode: "CAD",
  language: "fr",
  p_street: "1 Example Street",
  p_street2: "Suite 2",
  p_city: "Springfield",
  p_province: "ON",
  p_code: "A1A 1A1",
  p_country: "Canada",
  s_street: "2 Shipping Road",
  s_street2: "Unit 3",
  s_city: "Shelbyville",
  s_province: "QC",
  s_code: "B2B 2B2",
  s_country: "Canada",
  vat_name: "GST",
  vat_number: "123456789",
  note: "Prefers email, net 30",
};

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function listed(app: NonNullable<typeof t>, sourceId: string) {
  const list = any((await app.request("GET", "/api/resources/clients")).json).data as any[];
  return list.find((c) => c.sourceId === sourceId);
}

describe("client CSV", () => {
  it("exports every client field and imports it back unchanged", async () => {
    const app = await setupOwner();
    const created = any((await app.request("POST", "/api/resources/clients", FULL_CLIENT)).json);
    const original = await listed(app, created.data.sourceId);

    const csv = toCsv([clientCsvRow(original)]);
    const rows = parseCsv(csv);
    expect(unknownClientCsvHeaders(Object.keys(rows[0]))).toEqual([]);
    const body = clientCsvRowToBody(rows[0]);
    expect(body).toEqual(FULL_CLIENT);

    // Imported into a second Freshbos, the client exports the same row.
    await app.request("DELETE", `/api/resources/clients/${created.data.sourceId}`);
    const again = any((await app.request("POST", "/api/resources/clients", body)).json);
    expect(clientCsvRow(await listed(app, again.data.sourceId))).toEqual(clientCsvRow(original));
  });

  it("reads common header names and reports the columns it can't map", () => {
    const rows = parseCsv(
      "Company,Email,Street,Town,Zip,Country,Tax Number,Favourite Colour\nAcme Inc.,jane@example.com,1 Example Street,Springfield,12345,United States,99-999,Blue\n",
    );
    expect(clientCsvRowToBody(rows[0])).toEqual({
      organization: "Acme Inc.",
      email: "jane@example.com",
      p_street: "1 Example Street",
      p_city: "Springfield",
      p_code: "12345",
      p_country: "United States",
      vat_number: "99-999",
    });
    expect(unknownClientCsvHeaders(Object.keys(rows[0]))).toEqual(["Favourite Colour"]);
    // The balances Export Clients adds aren't reported as unknown.
    expect(unknownClientCsvHeaders(["Organization", "Credit", "Outstanding"])).toEqual([]);
  });

  it("keeps the shipping address, tax ID and phones when a client is edited", async () => {
    const app = await setupOwner();
    const created = any(
      (await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json,
    );
    const id = created.data.sourceId;
    const edit = { ...FULL_CLIENT };
    expect((await app.request("PUT", `/api/resources/clients/${id}`, edit)).status).toBe(200);
    const row = clientCsvRow(await listed(app, id));
    expect(clientCsvRowToBody(parseCsv(toCsv([row]))[0])).toEqual(FULL_CLIENT);
    // A partial edit leaves the rest alone.
    await app.request("PUT", `/api/resources/clients/${id}`, { note: "Changed" });
    const after = clientCsvRowToBody(parseCsv(toCsv([clientCsvRow(await listed(app, id))]))[0]);
    expect(after).toEqual({ ...FULL_CLIENT, note: "Changed" });
  });
});
