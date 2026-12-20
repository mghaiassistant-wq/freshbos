// Normalizers for the public portal payloads (GET /api/public/{invoices,estimates}/:token and
// GET /api/checkout-links/:slug/public). Public pages must only use these endpoints: never the
// authenticated /api/resources/* APIs.
import { setFormatDefaults } from "../../lib/format";
import { countryDisplayName } from "../../../shared/countries";
import { documentAddress } from "../../../shared/address";
import type { PostalAddress } from "../../../shared/address";
import type { DocumentStringKey, Translate } from "../../../shared/document-i18n";
import type {
  PaperClientInfo,
  PaperCompanyInfo,
  PaperLineItem,
  PaperProposalSection,
} from "../../components/kit/PaperDocument";

export type Raw = Record<string, unknown>;

export function isRecord(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseMaybeJson(val: unknown): Raw {
  if (isRecord(val)) return val;
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function num(v: unknown): number {
  if (v == null) return 0;
  if (isRecord(v)) return num(v.amount ?? v.value);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function str(v: unknown): string {
  return v == null ? "" : String(v);
}

export class PublicFetchError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The error's other fields (`code`, …). */
    public details: Raw = {},
  ) {
    super(message);
  }
}

const PAGE_BUSINESS_KEY = "freshbos.pageBusiness";

/**
 * The business a client-facing page (the client portal, a checkout link) was opened for: a link to
 * a business other than #1 carries `?business=<id>` (#290). Kept for the tab, so the page's later
 * requests go to the same business. Null: business #1.
 */
export function pageBusiness(): string | null {
  if (typeof window === "undefined") return null;
  const fromUrl = new URLSearchParams(window.location.search).get("business");
  try {
    if (fromUrl && /^biz_[a-f0-9]{10}$/.test(fromUrl)) {
      window.sessionStorage.setItem(PAGE_BUSINESS_KEY, fromUrl);
      return fromUrl;
    }
    return window.sessionStorage.getItem(PAGE_BUSINESS_KEY);
  } catch {
    return fromUrl;
  }
}

/**
 * The business of the page being shown (#751). A public document link (`/view/invoice/<token>`,
 * `/view/estimate/<token>`, `/sign/<token>`) names it in its token, `<businessId>.<random>`, and a
 * token without that prefix is business #1's (whatever an earlier page of the tab was for). Other
 * client pages use pageBusiness.
 */
export function shownBusiness(pathname = window.location.pathname): string | null {
  const tokenPage = /^\/(?:view\/(?:invoice|estimate)|sign)\/([^/?#]+)/.exec(pathname);
  if (!tokenPage) return pageBusiness();
  let token = tokenPage[1]!;
  try {
    token = decodeURIComponent(token);
  } catch {
    return null;
  }
  const prefix = token.slice(0, Math.max(0, token.indexOf(".")));
  return /^biz_[a-f0-9]{10}$/.test(prefix) ? prefix : null;
}

/** The client portal of the page's business: `/portal`, or `/portal?business=<id>` (#751). */
export function clientPortalHref(): string {
  if (typeof window === "undefined") return "/portal";
  const business = shownBusiness();
  return business ? `/portal?business=${encodeURIComponent(business)}` : "/portal";
}

/** `url` with `?business=` for a page of a business other than #1 (see pageBusiness). */
export function withPageBusiness(url: string): string {
  const business = pageBusiness();
  if (!business) return url;
  return `${url}${url.includes("?") ? "&" : "?"}business=${encodeURIComponent(business)}`;
}

/** GET a public endpoint. Throws PublicFetchError with the HTTP status on failure. */
export async function publicGet<T>(url: string): Promise<T> {
  const res = await fetch(withPageBusiness(url), { headers: { Accept: "application/json" } });
  const body = (await res.json().catch(() => ({}))) as Raw & { error?: string };
  if (!res.ok)
    throw new PublicFetchError(res.status, body.error || `Request failed (${res.status})`, body);
  return body as T;
}

/** POST to a public endpoint. Returns the status and parsed body; never throws on HTTP errors. */
export async function publicPost<T = Raw>(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const res = await fetch(withPageBusiness(url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  return { ok: res.ok, status: res.status, data };
}

/** Public business fields (name, address, contact, logo, tax number) from a portal payload. */
export function businessToCompany(b: unknown): PaperCompanyInfo {
  const r = isRecord(b) ? b : {};
  // Public pages have no session, so format money and dates in the sending business's locale.
  const locale = str(r.locale);
  const currency = str(r.currency);
  if (locale || currency)
    setFormatDefaults({
      locale: locale || undefined,
      currency: currency || undefined,
      dateFormat: str(r.dateFormat),
    });
  const city = str(r.city);
  const province = str(r.province);
  const postal = str(r.postalCode ?? r.postal_code ?? r.code);
  const cityProv = [city, province].filter(Boolean).join(", ");
  return {
    name: str(r.name ?? r.companyName),
    phone: str(r.phone) || undefined,
    email: str(r.email) || undefined,
    street: [str(r.address1 ?? r.street), str(r.address2 ?? r.street2)].filter(Boolean).join(", "),
    cityProvincePostal: [cityProv, postal].filter(Boolean).join(" "),
    country: countryDisplayName(str(r.country), locale || undefined),
    taxNumber: str(r.taxNumber) || undefined,
    logoUrl: str(r.logoUrl) || undefined,
  };
}

/** Each tax's registration number by tax name, from a portal payload's business (when shown). */
export function businessTaxNumbers(b: unknown): Record<string, string> {
  const r = isRecord(b) && isRecord(b.taxNumbers) ? b.taxNumbers : {};
  const out: Record<string, string> = {};
  for (const [name, number] of Object.entries(r)) if (str(number)) out[name] = str(number);
  return out;
}

/** The address's parts with empty ones left undefined, as the paper sheet expects. */
function presentParts(a: PostalAddress) {
  const part = (v: string | null | undefined) => v || undefined;
  return {
    street: part(a.street),
    street2: part(a.street2),
    city: part(a.city),
    province: part(a.province),
    postalCode: part(a.postalCode),
    country: part(a.country),
  };
}

/** Client block from the document's own snapshot fields (the portal never loads the client list). */
export function documentClient(doc: Raw, client?: unknown): PaperClientInfo | undefined {
  const c = isRecord(client) ? client : {};
  const contactName = [
    str(doc.firstName ?? doc.fname ?? c.firstName),
    str(doc.lastName ?? doc.lname ?? c.lastName),
  ]
    .filter(Boolean)
    .join(" ");
  const organization = str(doc.organization ?? doc.current_organization ?? c.organization);
  if (!organization && !contactName) return undefined;
  return {
    organization: organization || contactName,
    contactName: contactName || undefined,
    // The portal payload names the postal code `postalCode` (the database column is `code`).
    ...presentParts(
      documentAddress(
        {
          street: str(doc.street),
          street2: str(doc.street2),
          city: str(doc.city),
          province: str(doc.province),
          postalCode: str(doc.postalCode ?? doc.postal_code),
          code: str(doc.code),
          country: str(doc.country),
        },
        {
          pStreet: str(c.pStreet),
          pStreet2: str(c.pStreet2),
          pCity: str(c.pCity),
          pProvince: str(c.pProvince),
          pCode: str(c.pCode),
          pCountry: str(c.pCountry),
        },
      ),
    ),
    // The client's tax ID, printed under the address (FreshBooks).
    vatNumber: str(doc.vatNumber ?? doc.vat_number) || undefined,
    vatName: str(doc.vatName ?? doc.vat_name) || undefined,
  };
}

/** Line items from either stored line rows or the document's raw JSON lines. */
export function documentLines(lines: unknown, doc: Raw): PaperLineItem[] {
  const raw = parseMaybeJson(doc.rawJson);
  const rows: Raw[] =
    Array.isArray(lines) && lines.length > 0
      ? (lines as Raw[])
      : Array.isArray(raw.lines)
        ? (raw.lines as Raw[])
        : [];
  return rows.map((l, i) => {
    const qty = num(l.quantity ?? l.qty ?? 1) || 1;
    const rate = num(l.unitCostAmount ?? l.unit_cost ?? l.unitCost ?? l.rate);
    const amount = num(l.amount ?? l.lineTotal) || rate * qty;
    const pct1 = num(l.taxRate1 ?? l.taxPercent1 ?? l.taxAmount1);
    const pct2 = num(l.taxRate2 ?? l.taxPercent2 ?? l.taxAmount2);
    return {
      id: str(l.id ?? l.lineid ?? `line-${i + 1}`),
      name: str(l.name),
      description: str(l.description),
      rate,
      qty,
      lineTotal: amount,
      taxName1: l.taxName1 ? str(l.taxName1) : undefined,
      taxPercent1: l.taxName1 && pct1 ? pct1 : undefined,
      taxName2: l.taxName2 ? str(l.taxName2) : undefined,
      taxPercent2: l.taxName2 && pct2 ? pct2 : undefined,
    };
  });
}

/**
 * Proposal sections, stored as an array of {id,title,content}. Older records stored an object
 * {overview, scope, timeline}; convert those, skipping empty sections. Never invent text.
 */
export function proposalSections(doc: Raw): PaperProposalSection[] {
  const raw = parseMaybeJson(doc.rawJson);
  const src = doc.proposalSections ?? raw.proposalSections ?? raw.proposal_sections;
  if (Array.isArray(src)) {
    return (src as Raw[])
      .map((s, i) => ({
        id: str(s.id ?? `sec-${i}`),
        title: str(s.title),
        type: (["overview", "scope", "timeline"].includes(str(s.type))
          ? s.type
          : "custom") as PaperProposalSection["type"],
        content: str(s.content),
      }))
      .filter((s) => s.title.trim() || s.content.trim());
  }
  if (isRecord(src)) {
    const titles: Record<string, string> = {
      overview: "Overview",
      scope: "Scope",
      timeline: "Timeline",
    };
    return Object.entries(src)
      .filter(([, v]) => typeof v === "string" && v.trim())
      .map(([k, v]) => ({
        id: `sec-${k}`,
        title: titles[k] ?? k,
        type: (k in titles ? k : "custom") as PaperProposalSection["type"],
        content: String(v),
      }));
  }
  return [];
}

export function isProposalDocument(doc: Raw): boolean {
  const raw = parseMaybeJson(doc.rawJson);
  return (
    doc.documentType === "proposal" ||
    raw.documentType === "proposal" ||
    raw.type === "proposal" ||
    Boolean(raw.rich_proposal) ||
    proposalSections(doc).length > 0
  );
}

/** Server error codes a client may see, as translation keys (src/shared/document-i18n.ts). */
const CLIENT_ERROR_KEYS: Record<string, DocumentStringKey> = {
  payment_in_progress: "paymentInProgress",
  payment_recorded: "paymentJustRecorded",
  already_paid: "invoicePaidInFull",
  not_payable: "notPayableOnline",
  invalid_amount: "invalidPayAmount",
  invalid_tip: "enterValidTip",
  mixed_currency: "portalOneCurrency",
  payment_unavailable: "payError",
  // Below Stripe's smallest charge: a larger amount works, trying later never will (#828).
  amount_too_small: "amountTooSmallOnline",
  rate_limited: "tooManyAttempts",
  no_saved_method: "payError",
};

/**
 * A friendly, translated message for a failed payment request: never the server's English text
 * or Stripe's own error. Unknown errors read as "Online payment couldn't be started".
 */
export function clientPayError(t: Translate, res: { status: number; data: object }): string {
  if (res.status === 429) return t("tooManyAttempts");
  const code = (res.data as { code?: unknown }).code;
  // The Stripe account can't charge the invoice's currency (#461).
  const currency = (res.data as { currency?: unknown }).currency;
  if (code === "currency_unsupported" && typeof currency === "string")
    return t("cardCurrencyUnavailable", { currency });
  // A tip above the most a client can add says what that is (#701).
  const max = (res.data as { max?: unknown }).max;
  if (code === "tip_too_large" && typeof max === "string")
    return t("enterTipUpTo", { max: Number(max).toLocaleString() });
  const key = typeof code === "string" ? CLIENT_ERROR_KEYS[code] : undefined;
  return t(key ?? "payError");
}
