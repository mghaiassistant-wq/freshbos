/**
 * One way to write a client's postal address, shared by everything that prints it: the invoice
 * and estimate pages, their PDFs and printable pages, the client portal and statements. They
 * used to build it separately and drifted apart (the PDF lost line 2, the portal the ZIP).
 *
 *   100 Example St
 *   Suite 200
 *   Springfield, ON 00000
 *   Canada
 */
import { countryDisplayName } from "./countries";

export interface PostalAddress {
  street?: string | null;
  street2?: string | null;
  city?: string | null;
  province?: string | null;
  postalCode?: string | null;
  /** ISO code ("CA") or a name typed by hand; printed as the country's name. */
  country?: string | null;
}

const clean = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

/** "City, Province Postal": the city and province separated by a comma, then the postal code. */
export function addressCityLine(a: PostalAddress): string {
  const cityProvince = [clean(a.city), clean(a.province)].filter(Boolean).join(", ");
  return [cityProvince, clean(a.postalCode)].filter(Boolean).join(" ");
}

/** The address's printed lines, empty ones left out. The country is shown by name in `locale`. */
export function addressLines(a: PostalAddress, locale?: string): string[] {
  return [
    clean(a.street),
    clean(a.street2),
    addressCityLine(a),
    countryDisplayName(clean(a.country), locale),
  ].filter(Boolean);
}

type DocumentAddressFields = {
  street?: string | null;
  street2?: string | null;
  city?: string | null;
  province?: string | null;
  code?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

type ClientAddressFields = {
  pStreet?: string | null;
  pStreet2?: string | null;
  pCity?: string | null;
  pProvince?: string | null;
  pCode?: string | null;
  pCountry?: string | null;
};

/** A client's billing address from its row (the `p_*` columns). */
export function clientAddress(c: ClientAddressFields | null | undefined): PostalAddress {
  return {
    street: c?.pStreet,
    street2: c?.pStreet2,
    city: c?.pCity,
    province: c?.pProvince,
    postalCode: c?.pCode,
    country: c?.pCountry,
  };
}

/**
 * The address an invoice or estimate was issued with (its snapshot: `code` in the database,
 * `postalCode` in the portal payload), each missing part taken from the client.
 */
export function documentAddress(
  doc: DocumentAddressFields,
  client?: ClientAddressFields | null,
): PostalAddress {
  const fallback = clientAddress(client);
  const pick = (own: unknown, other: unknown) => clean(own) || clean(other);
  return {
    street: pick(doc.street, fallback.street),
    street2: pick(doc.street2, fallback.street2),
    city: pick(doc.city, fallback.city),
    province: pick(doc.province, fallback.province),
    postalCode: pick(clean(doc.postalCode) || doc.code, fallback.postalCode),
    country: pick(doc.country, fallback.country),
  };
}
