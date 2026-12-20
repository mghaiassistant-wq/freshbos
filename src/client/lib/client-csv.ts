/**
 * The client CSV: every column Export Clients writes, and how Import Clients reads it back, so an
 * export → import round trip keeps every client field (contact details, billing and shipping
 * address, tax ID, currency, language and notes).
 *
 * FreshBooks parity: its client import maps name, email, phone and the address fields (Address
 * Line 1/2, City, State, Zip Code, Country); https://support.freshbooks.com/hc/en-us/articles/360003248452.
 * Header names are matched case-insensitively, with common aliases (a FreshBooks export, "Company",
 * "Street"…). A column nothing maps to is reported, not dropped silently.
 */

/** A field of the client body the API accepts (src/server/repositories/resources.ts, clients). */
type ClientField =
  | "organization"
  | "firstName"
  | "lastName"
  | "email"
  | "bus_phone"
  | "mob_phone"
  | "home_phone"
  | "fax"
  | "currencyCode"
  | "language"
  | "p_street"
  | "p_street2"
  | "p_city"
  | "p_province"
  | "p_code"
  | "p_country"
  | "s_street"
  | "s_street2"
  | "s_city"
  | "s_province"
  | "s_code"
  | "s_country"
  | "vat_name"
  | "vat_number"
  | "note";

type Column = {
  header: string;
  field: ClientField;
  /** Other header names an imported file may use (lowercase). */
  aliases: string[];
  /** The stored column (camelCase) to read when the raw JSON has no value. */
  column?: string;
};

export const CLIENT_CSV_COLUMNS: Column[] = [
  {
    header: "Organization",
    field: "organization",
    aliases: ["company", "company name", "business", "organisation"],
    column: "organization",
  },
  {
    header: "First Name",
    field: "firstName",
    aliases: ["firstname", "first", "fname"],
    column: "firstName",
  },
  {
    header: "Last Name",
    field: "lastName",
    aliases: ["lastname", "last", "lname"],
    column: "lastName",
  },
  { header: "Email", field: "email", aliases: ["email address", "contact email"], column: "email" },
  {
    header: "Phone",
    field: "bus_phone",
    aliases: ["phone number", "telephone", "business phone", "phone (business)"],
    column: "busPhone",
  },
  {
    header: "Mobile Phone",
    field: "mob_phone",
    aliases: ["mobile", "cell", "cell phone", "phone (mobile)"],
    column: "mobPhone",
  },
  { header: "Home Phone", field: "home_phone", aliases: ["phone (home)"], column: "homePhone" },
  { header: "Fax", field: "fax", aliases: [], column: "fax" },
  { header: "Currency", field: "currencyCode", aliases: ["currency code"], column: "currencyCode" },
  { header: "Language", field: "language", aliases: ["language code"], column: "language" },
  {
    header: "Address Line 1",
    field: "p_street",
    aliases: [
      "address",
      "street",
      "street address",
      "street 1",
      "billing street",
      "billing address",
    ],
    column: "pStreet",
  },
  {
    header: "Address Line 2",
    field: "p_street2",
    aliases: ["street 2", "street2", "billing street 2"],
    column: "pStreet2",
  },
  { header: "City", field: "p_city", aliases: ["billing city", "town"], column: "pCity" },
  {
    header: "State/Province",
    field: "p_province",
    aliases: ["state", "province", "region", "billing state", "billing province"],
    column: "pProvince",
  },
  {
    header: "Postal Code",
    field: "p_code",
    aliases: [
      "zip",
      "zip code",
      "postal",
      "postcode",
      "zip/postal code",
      "billing postal code",
      "billing zip",
    ],
    column: "pCode",
  },
  { header: "Country", field: "p_country", aliases: ["billing country"], column: "pCountry" },
  {
    header: "Shipping Address Line 1",
    field: "s_street",
    aliases: ["shipping street", "shipping address", "shipping street 1"],
    column: "sStreet",
  },
  {
    header: "Shipping Address Line 2",
    field: "s_street2",
    aliases: ["shipping street 2"],
    column: "sStreet2",
  },
  { header: "Shipping City", field: "s_city", aliases: [], column: "sCity" },
  {
    header: "Shipping State/Province",
    field: "s_province",
    aliases: ["shipping state", "shipping province"],
    column: "sProvince",
  },
  {
    header: "Shipping Postal Code",
    field: "s_code",
    aliases: ["shipping zip", "shipping zip code", "shipping postcode"],
    column: "sCode",
  },
  { header: "Shipping Country", field: "s_country", aliases: [], column: "sCountry" },
  {
    header: "Tax Name",
    field: "vat_name",
    aliases: ["vat name", "tax id name"],
    column: "vatName",
  },
  {
    header: "Tax ID",
    field: "vat_number",
    aliases: ["tax number", "vat number", "vat", "business number", "tax id number"],
    column: "vatNumber",
  },
  { header: "Notes", field: "note", aliases: ["note", "internal notes"], column: "note" },
];

/** Columns Export Clients adds that describe the account, not the client: read-only on import. */
export const CLIENT_CSV_EXPORT_ONLY = ["Credit", "Outstanding"];

const norm = (h: string) => h.trim().toLowerCase().replaceAll(/\s+/g, " ");

const byHeader = new Map<string, Column>();
for (const col of CLIENT_CSV_COLUMNS) {
  for (const name of [col.header, ...col.aliases]) byHeader.set(norm(name), col);
}

/** The column a CSV header maps to, or null. */
export function clientCsvColumnFor(header: string): Column | null {
  return byHeader.get(norm(header)) ?? null;
}

/** Headers of an imported file that no client field reads (export-only columns are expected, not reported). */
export function unknownClientCsvHeaders(headers: string[]): string[] {
  const exportOnly = new Set(CLIENT_CSV_EXPORT_ONLY.map(norm));
  return headers.filter((h) => h.trim() && !clientCsvColumnFor(h) && !exportOnly.has(norm(h)));
}

/** One row of an imported CSV as a client body for POST /api/resources/clients (trimmed; empty cells left out). */
export function clientCsvRowToBody(
  row: Record<string, string>,
): Partial<Record<ClientField, string>> {
  const body: Partial<Record<ClientField, string>> = {};
  for (const [header, value] of Object.entries(row)) {
    const col = clientCsvColumnFor(header);
    // Export guards cells against spreadsheet formulas with a leading ' (csvCell): take it off again.
    const v = String(value ?? "")
      .trim()
      .replace(/^'(?=[=+\-@\t\r])/, "");
    if (!col || !v || body[col.field]) continue;
    body[col.field] = col.field === "currencyCode" ? v.toUpperCase() : v;
  }
  return body;
}

type ClientLike = Record<string, unknown> & { rawJson?: unknown };

/** One client as an export row, keyed by header, in CLIENT_CSV_COLUMNS order. */
export function clientCsvRow(client: ClientLike): Record<string, string> {
  const raw =
    client.rawJson && typeof client.rawJson === "object"
      ? (client.rawJson as Record<string, unknown>)
      : {};
  const rawKey: Partial<Record<ClientField, string>> = {
    organization: "organization",
    firstName: "fname",
    lastName: "lname",
    currencyCode: "currency_code",
  };
  const out: Record<string, string> = {};
  for (const col of CLIENT_CSV_COLUMNS) {
    const stored = col.column ? client[col.column] : undefined;
    const fromRaw = raw[rawKey[col.field] ?? col.field];
    const value =
      stored !== undefined && stored !== null && stored !== "" ? stored : (fromRaw ?? "");
    out[col.header] = typeof value === "string" || typeof value === "number" ? String(value) : "";
  }
  // The phone the list shows when no business phone was split out.
  if (!out.Phone && !out["Mobile Phone"] && typeof client.phone === "string")
    out.Phone = client.phone;
  return out;
}
