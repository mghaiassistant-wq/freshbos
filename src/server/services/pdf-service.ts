import { and, asc, eq, sql } from "drizzle-orm";
import { formatBusinessDate } from "../../shared/field-date-format";
import type { DateFormatChoice } from "../../shared/field-date-format";
import type { DatabaseClient } from "../../db/client";
import {
  businessSettings,
  clients,
  creditNotes,
  estimateLines,
  estimates,
  invoiceLines,
  invoices,
  payments,
  taxes,
} from "../../db/schema";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import { countryDisplayName } from "../../shared/countries";
import { addressLines, clientAddress, documentAddress } from "../../shared/address";
import {
  documentBrandFrom,
  documentFontStack,
  resolveDocumentStyle,
} from "../../shared/document-style";
import type { DocumentFont, DocumentTemplate } from "../../shared/document-style";
import { taxLabel, taxRegistrationNumbers } from "../../shared/document-style";
import { getBusinessProfile, readSettings } from "../settings-store";
import type { PdfImage } from "./pdf-image";
import { richTextBlocks, sanitizeRichText } from "../../shared/rich-text";
import {
  EmbeddedFontUse,
  embeddedFont,
  embeddedFontCanDraw,
  embeddedGlyphWidth,
  documentFallbackFonts,
  isCjkChar,
  loadCjkFonts,
  loadEmojiFont,
  setDocumentCjkFonts,
  standardFont,
} from "./pdf-font";
import type { TrueTypeFont } from "./pdf-font";
import {
  discountLabel,
  documentTranslator,
  proposalSectionTitle,
  resolveDocumentLocale,
} from "../../shared/document-i18n";
import type { DocumentStringKey, Translate } from "../../shared/document-i18n";
import {
  currencyMinor,
  formatCurrencyMinor,
  formatMinor,
  moneyFractionDigits,
} from "../../shared/money";
import { agreementTranslator } from "../../shared/agreement-i18n";
import {
  computeClientStatements,
  statementLabelsFor,
  statementRowDescription,
  statementRowLabel,
} from "../../shared/client-statement";
import type { ClientStatement } from "../../shared/client-statement";
import type { InstallmentStatus } from "../../shared/payment-schedule";
import { invoiceSchedule } from "../repositories/payment-schedule";
import { splitInvoicePayments } from "../../shared/overpayment";

/** Escape a value for HTML text and attribute contexts. Every interpolated value must go through this. */
export function esc(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function num(value: unknown): number {
  if (
    typeof value === "object" &&
    value !== null &&
    "amount" in (value as Record<string, unknown>)
  ) {
    const inner = Number((value as Record<string, unknown>).amount);
    return Number.isFinite(inner) ? inner : 0;
  }
  const n = typeof value === "string" ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : 0;
}

/**
 * What the document being rendered is drawn with: its locale, currency, language, fonts and accent.
 * Every render (each exported render function, and each PDF through withPdfFonts) starts from a
 * fresh one, and renders are synchronous, so nothing of one document, or one business, reaches the
 * next, even when Durable Objects of several businesses share this isolate.
 */
type RenderState = {
  /** Locale used to format numbers and dates. Set from the business settings (getSenderInfo). */
  locale: string;
  currency: string;
  /** Settings → Business → Date Format ("" is Automatic: the locale's numeric date). */
  dateFormat: DateFormatChoice;
  /** Language of the document's words (the client's language; see shared/document-i18n.ts). */
  lang: string;
  t: Translate;
  /** The PDF is set in the embedded Noto Sans (see withPdfFonts). */
  unicode: boolean;
  /** The PDF has text only the embedded font can draw: render it again with that font. */
  needsUnicode: boolean;
  /** CJK characters the render had no font for. pdfWithFonts loads fallback fonts for them. */
  cjkWanted: Set<string>;
  /** Emoji the render had no font for. pdfWithFonts loads the emoji fallback font for them. */
  emojiWanted: Set<string>;
  /** The PDF's WinAnsi font family (see pdfFontFor). */
  font: PdfFontFamily;
  /** Brand colour, set by drawSenderHeader. */
  accent: [number, number, number];
};

function freshRenderState(): RenderState {
  return {
    locale: EMPTY_BUSINESS_PROFILE.locale,
    currency: EMPTY_BUSINESS_PROFILE.currency,
    dateFormat: EMPTY_BUSINESS_PROFILE.dateFormat,
    lang: "en",
    t: documentTranslator("en"),
    unicode: false,
    needsUnicode: false,
    cjkWanted: new Set(),
    emojiWanted: new Set(),
    font: "helvetica",
    accent: [0.2, 0.255, 0.333], // #334155
  };
}

/** The render in progress (see RenderState). */
let R: RenderState = freshRenderState();

/**
 * Switch the render to the client's language: labels in that language, and dates and numbers in its
 * locale. Call right after getSenderInfo (which resets both to the business's).
 */
function applyClientLanguage(
  sender: { locale: string },
  client: { language?: string | null; pCountry?: string | null } | null | undefined,
) {
  const resolved = resolveDocumentLocale({
    clientLanguage: client?.language,
    clientCountry: client?.pCountry,
    businessLocale: sender.locale,
  });
  R.locale = resolved.locale;
  R.lang = resolved.language;
  R.t = documentTranslator(resolved.language, resolved);
}

/** A label for the binary PDF's small capitals headings, upper-cased for the document's language. */
function upper(key: DocumentStringKey, vars?: Record<string, string | number>): string {
  return R.t(key, vars).toLocaleUpperCase(R.locale);
}

function fmtMoney(amount: unknown, currency = R.currency): string {
  const n = num(amount);
  try {
    return new Intl.NumberFormat(R.locale, {
      style: "currency",
      currency: currency || R.currency,
      ...moneyFractionDigits(currency || R.currency),
    }).format(n);
  } catch {
    return `${n < 0 ? "-" : ""}${Math.abs(n).toFixed(2)} ${currency}`;
  }
}

/** A date in the business's date format (Settings → Business → Date Format, #586), in R.locale when Automatic. */
/**
 * The invoice's payment terms as FreshBooks prints them under the due date (#735, #834): "Net 15",
 * or "Due on receipt", from the days between its issue and due dates. Null without a due date.
 */
function paymentTermsText(inv: { createDate?: string | null; dueDate?: string | null }) {
  const issued = Date.parse(String(inv.createDate ?? "").slice(0, 10));
  const due = Date.parse(String(inv.dueDate ?? "").slice(0, 10));
  if (!Number.isFinite(issued) || !Number.isFinite(due)) return null;
  const days = Math.round((due - issued) / 86_400_000);
  if (days < 0 || days > 365) return null;
  return days === 0 ? R.t("paymentTermsDueOnReceipt") : R.t("paymentTermsNet", { days });
}

function fmtDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  return formatBusinessDate(dateStr.slice(0, 10), R.locale, R.dateFormat);
}

function rawSetting(raw: unknown, key: string): string {
  if (raw && typeof raw === "object" && key in (raw as Record<string, unknown>)) {
    const v = (raw as Record<string, unknown>)[key];
    return typeof v === "string" ? v : "";
  }
  return "";
}

/**
 * Sender identity for documents, read only from business settings. Missing fields stay blank:
 * never fall back to sample or personal data.
 */
function getSenderInfo(db: DatabaseClient) {
  const bs = db.select().from(businessSettings).get();
  const raw = bs?.rawJson;
  // The business profile reads Settings → Business (raw_json.settings.business), where setup saves the locale.
  const profile = getBusinessProfile(db);
  const locale = profile.locale || rawSetting(raw, "locale") || EMPTY_BUSINESS_PROFILE.locale;
  const currency =
    bs?.baseCurrency ||
    profile.currency ||
    rawSetting(raw, "currency") ||
    EMPTY_BUSINESS_PROFILE.currency;
  const timezone =
    profile.timezone || rawSetting(raw, "timezone") || EMPTY_BUSINESS_PROFILE.timezone;
  R.locale = locale;
  R.currency = currency;
  R.dateFormat = profile.dateFormat;
  applyClientLanguage({ locale }, null);
  // Settings → Brand Appearance (template, accent, font, show logo) and Settings → Tax (show tax number).
  const brand = documentBrandFrom(readSettings(db));
  return {
    brand,
    companyName: bs?.companyName || "",
    ownerName: bs?.ownerName || "",
    street: bs?.street || "",
    street2: bs?.street2 || "",
    city: bs?.city || "",
    province: bs?.province || "",
    postalCode: bs?.postalCode || "",
    // Documents print the country's name ("Canada"), not its code.
    country: countryDisplayName(bs?.country, locale),
    phone: bs?.phone || "",
    email: bs?.email || "",
    taxName: bs?.taxName || "",
    taxNumber: brand.showTaxNumber ? bs?.taxNumber || "" : "",
    /** Registration numbers of the user's taxes, by name, printed beside each tax (FreshBooks). */
    taxNumbers: taxRegistrationNumbers(
      db.select({ name: taxes.name, number: taxes.number }).from(taxes).all(),
      brand.showTaxNumber,
    ),
    primaryColor: brand.accentColor,
    font: brand.font as DocumentFont,
    template: brand.template as DocumentTemplate,
    logoFileSourceId: brand.showLogo ? bs?.logoFileSourceId || "" : "",
    /** The decoded logo for the binary PDF (see loadDocumentLogo), when the caller loaded it. */
    logoImage: null as PdfImage | null,
    locale,
    currency,
    timezone,
  };
}

type SenderInfo = ReturnType<typeof getSenderInfo>;

/** The sender with the document's own style (accent colour and font chosen in the editor) over the business default. */
function withDocumentAccent(sender: SenderInfo, rawJson: unknown): SenderInfo {
  const style = resolveDocumentStyle(rawJson, sender.brand);
  return {
    ...sender,
    primaryColor: style.accentColor,
    font: style.fontFamily,
    template: style.templateStyle,
  };
}

/** The sender with the decoded logo, when Show Logo is on and a logo is configured. */
function withLogo(sender: SenderInfo, options: PdfOptions): SenderInfo {
  return sender.logoFileSourceId && options.logo ? { ...sender, logoImage: options.logo } : sender;
}

/** Options for the binary PDF generators. */
export type PdfOptions = {
  /** The business logo (loadDocumentLogo). Without it the PDF shows the company monogram. */
  logo?: PdfImage | null;
  /** Images of a proposal's sections by file id (loadProposalImages). Missing ones show their alt text. */
  proposalImages?: Map<string, PdfImage> | null;
};

/**
 * Sum of decimal amounts, each rounded to the currency's stored scale first (cents, or thousandths
 * for KWD and the other three-decimal currencies), so the PDF's rows match the web document.
 */
function sumMoneyRows(values: number[], currency: string): number {
  return Number(
    formatCurrencyMinor(
      values.reduce((acc, v) => acc + currencyMinor(v, currency), 0),
      currency,
    ),
  );
}

/** A unit price: like fmtMoney, but keeps up to 4 decimals (0.333 stays 0.333, as stored). */
function fmtRate(amount: unknown, currency = R.currency): string {
  const n = num(amount);
  try {
    return new Intl.NumberFormat(R.locale, {
      style: "currency",
      currency: currency || R.currency,
      maximumFractionDigits: 4,
    }).format(n);
  } catch {
    return fmtMoney(n, currency);
  }
}

/** URL of the configured logo (served by the files API), or "" when none is configured. */
function logoUrl(sender: SenderInfo): string {
  return sender.logoFileSourceId
    ? `/api/files/${encodeURIComponent(sender.logoFileSourceId)}/content`
    : "";
}

/** An address's lines (src/shared/address.ts) as escaped `<div>`s. */
function addressLinesHtml(lines: string[]): string {
  return lines.map((line) => `<div>${esc(line)}</div>`).join("");
}

function senderCityLine(sender: SenderInfo): string {
  const cityProv = [sender.city, sender.province].filter(Boolean).join(", ");
  return [cityProv, sender.postalCode].filter(Boolean).join(" ");
}

function senderBlockHtml(sender: SenderInfo): string {
  const logo = logoUrl(sender);
  const cityLine = senderCityLine(sender);
  return `
    <div class="top-row">
      <div class="logo-wrap">
        ${logo ? `<img src="${esc(logo)}" alt="${esc(sender.companyName)}" />` : ""}
      </div>
      <div class="sender-info">
        ${sender.companyName ? `<div class="company-name">${esc(sender.companyName)}</div>` : ""}
        ${sender.ownerName ? `<div>${esc(sender.ownerName)}</div>` : ""}
        ${sender.street ? `<div>${esc(sender.street)}</div>` : ""}
        ${sender.street2 ? `<div>${esc(sender.street2)}</div>` : ""}
        ${cityLine ? `<div>${esc(cityLine)}</div>` : ""}
        ${sender.country ? `<div>${esc(sender.country)}</div>` : ""}
        ${sender.phone ? `<div>${esc(sender.phone)}</div>` : ""}
        ${sender.email ? `<div>${esc(sender.email)}</div>` : ""}
        ${sender.taxNumber ? `<div>${esc(sender.taxName || R.t("tax"))} #${esc(sender.taxNumber)}</div>` : ""}
      </div>
    </div>`;
}

type TaxedLine = {
  taxName1?: string | null;
  taxRate1?: number;
  taxAmount1: number;
  taxName2?: string | null;
  taxRate2?: number;
  taxAmount2: number;
};

/**
 * Group line taxes by name and rate so each tax gets its own labelled total row, with the tax's
 * registration number when it has one (`numbers`, by tax name).
 */
function taxGroups(
  lines: TaxedLine[],
  currency: string,
  numbers: Record<string, string> = {},
): Array<{ label: string; amount: number }> {
  const map = new Map<string, { label: string; amount: number }>();
  const add = (name: string | null | undefined, rate: number | undefined, amount: number) => {
    if (!amount) return;
    const label = name ? taxLabel(name, rate, numbers[name.trim()]) : taxLabel(R.t("tax"), rate);
    const cur = map.get(label) ?? { label, amount: 0 };
    cur.amount = sumMoneyRows([cur.amount, amount], currency);
    map.set(label, cur);
  };
  for (const l of lines) {
    add(l.taxName1, l.taxRate1, l.taxAmount1);
    add(l.taxName2, l.taxRate2, l.taxAmount2);
  }
  return Array.from(map.values());
}

function taxRowsHtml(
  lines: TaxedLine[],
  currency: string,
  numbers: Record<string, string> = {},
): string {
  return taxGroups(lines, currency, numbers)
    .map(
      (t) => `<tr>
                <td class="label">${esc(t.label)}</td>
                <td class="val">${esc(fmtMoney(t.amount, currency))}</td>
              </tr>`,
    )
    .join("");
}

/**
 * The client's tax ID line ("VAT: GB123456789"): the document's own copy first, then the client's.
 * FreshBooks prints it under the client's address.
 */
function clientTaxIdLine(
  doc: { vatName?: string | null; vatNumber?: string | null },
  client?: { vatName?: string | null; vatNumber?: string | null },
): string {
  const number = doc.vatNumber?.trim() || client?.vatNumber?.trim() || "";
  if (!number) return "";
  const name = (doc.vatNumber?.trim() ? doc.vatName : client?.vatName)?.trim() || "VAT";
  return `${name}: ${number}`;
}

/** Find a document by source id, falling back to its document number. Never returns an unrelated row. */
/** Tax percent of a raw (JSON) line: explicit taxPercentN/taxRateN first, then the FreshBooks taxAmountN percent. */
function rawLineTaxPercent(l: Record<string, unknown>, slot: 1 | 2): number {
  return num(l[`taxPercent${slot}`] ?? l[`taxRate${slot}`] ?? l[`taxAmount${slot}`]);
}

function findInvoice(db: DatabaseClient, id: string) {
  return (
    db.select().from(invoices).where(eq(invoices.sourceId, id)).get() ??
    db.select().from(invoices).where(eq(invoices.invoiceNumber, id)).get() ??
    null
  );
}

function findEstimate(db: DatabaseClient, id: string) {
  return (
    db.select().from(estimates).where(eq(estimates.sourceId, id)).get() ??
    db.select().from(estimates).where(eq(estimates.estimateNumber, id)).get() ??
    null
  );
}

function findClient(db: DatabaseClient, id: string) {
  return db.select().from(clients).where(eq(clients.sourceId, id)).get() ?? null;
}

/**
 * The only script allowed in document pages (by hash, via the CSP below). It wires the print button and
 * auto-print, so no inline event handlers are needed and injected markup can't run script.
 */
const DOC_SCRIPT =
  'document.addEventListener("DOMContentLoaded",function(){var b=document.getElementById("print-btn");if(b)b.addEventListener("click",function(){window.print()});if(document.body.getAttribute("data-autoprint")==="1"){setTimeout(function(){window.print()},150)}});';
const DOC_SCRIPT_HASH = "sha256-xoKw2+jNhhye1T8XhxToaGF69Rq6lFUO1Svk8wm9CLc=";
export const DOCUMENT_CSP = `default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline'; script-src '${DOC_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;

/** One document's printable parts: what buildPaperDocumentHtml lays out on a sheet. */
export type PaperParts = {
  title: string;
  accentColor: string;
  font?: DocumentFont;
  template?: DocumentTemplate;
  downloadUrl?: string;
  bodyHtml: string;
};

function paperFontStack(font: DocumentFont | undefined): string {
  return font && font !== "sans"
    ? documentFontStack(font)
    : `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;
}

function buildPaperDocumentHtml(opts: {
  title: string;
  accentColor: string;
  font?: DocumentFont;
  template?: DocumentTemplate;
  autoPrint?: boolean;
  downloadUrl?: string;
  bodyHtml: string;
  /**
   * Several documents on one printable page (bulk Print), each on its own sheet with its own accent,
   * font and template. `bodyHtml` is then unused, and there's no single PDF to download.
   */
  papers?: PaperParts[];
}): string {
  const { title, accentColor, autoPrint, downloadUrl, bodyHtml, papers } = opts;
  const fontStack = paperFontStack(opts.font);
  const dlHref = downloadUrl || "?download=1";
  return `<!DOCTYPE html>
<html lang="${esc(R.lang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${esc(DOCUMENT_CSP)}" />
  <title>${esc(title)}</title>
  <style>
    :root {
      --accent: ${esc(accentColor || "#334155")};
      --ink: #1e293b;
      --muted: #64748b;
      --border: #e2e8f0;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: #f1f5f9;
      color: var(--ink);
      font-family: ${fontStack};
      font-size: 13px;
      line-height: 1.5;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-toolbar {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      max-width: 820px;
      margin: 0 auto 16px auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 16px;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
    }
    .print-toolbar .doc-label {
      font-weight: 700;
      font-size: 14px;
      color: var(--ink);
    }
    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .print-btn {
      background: var(--accent);
      color: #ffffff;
      border: none;
      border-radius: 6px;
      padding: 8px 16px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .print-btn.secondary {
      background: #0f172a;
    }
    .print-btn:hover { opacity: 0.92; }
    .paper {
      max-width: 820px;
      margin: 0 auto;
      background: #ffffff;
      border-radius: 4px;
      box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08);
      padding: 48px 52px;
    }
    .top-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 24px;
      margin-bottom: 36px;
    }
    .logo-wrap img {
      max-height: 76px;
      max-width: 240px;
      object-fit: contain;
      display: block;
    }
    .sender-info {
      text-align: right;
      color: #334155;
      font-size: 12.5px;
      line-height: 1.45;
    }
    .sender-info .company-name {
      font-weight: 700;
      font-size: 15px;
      color: var(--ink);
      margin-bottom: 2px;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: 1.4fr 1fr 1fr 1.2fr;
      gap: 20px;
      margin-bottom: 28px;
      align-items: start;
    }
    .meta-label {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 4px;
    }
    .meta-value {
      font-size: 13px;
      color: var(--ink);
      font-weight: 500;
    }
    .meta-sub {
      margin-top: 12px;
    }
    .amount-due-box {
      text-align: right;
    }
    .amount-due-box .big-amount {
      font-size: 26px;
      font-weight: 800;
      color: var(--ink);
      letter-spacing: -0.02em;
    }
    .accent-rule {
      border: 0;
      border-top: 3px solid var(--accent);
      margin: 8px 0 0 0;
    }
    table.line-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 24px;
    }
    table.line-table thead th {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 12px 8px;
      text-align: left;
      border-bottom: 1px solid var(--border);
    }
    table.line-table thead th.num,
    table.line-table tbody td.num {
      text-align: right;
      white-space: nowrap;
    }
    table.line-table tbody td {
      padding: 14px 8px;
      border-bottom: 1px solid #f1f5f9;
      vertical-align: top;
    }
    .line-name {
      font-weight: 600;
      color: var(--ink);
    }
    .line-desc {
      color: #475569;
      white-space: pre-wrap;
      margin-top: 2px;
    }
    .totals-wrap {
      display: flex;
      justify-content: flex-end;
      margin-top: 12px;
      margin-bottom: 36px;
    }
    .totals-table {
      width: 320px;
      border-collapse: collapse;
    }
    .totals-table td {
      padding: 6px 8px;
      font-size: 13px;
    }
    .totals-table td.label {
      text-align: right;
      color: #475569;
    }
    .totals-table td.val {
      text-align: right;
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
    }
    .totals-table tr.total-row td {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      font-weight: 700;
    }
    .totals-table tr.amount-due-row td {
      border-top: 1px solid var(--ink);
      border-bottom: 3px double var(--ink);
      padding-top: 10px;
      padding-bottom: 10px;
      font-size: 15px;
      font-weight: 800;
      color: var(--ink);
    }
    .footer-section {
      margin-top: 28px;
      page-break-inside: avoid;
    }
    .footer-heading {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 6px;
    }
    .footer-text {
      color: #334155;
      white-space: pre-wrap;
      font-size: 12.5px;
    }
    /* Proposal sections: sanitised rich text (src/shared/rich-text.ts). */
    .rich-text { white-space: normal; line-height: 1.6; }
    .rich-text p, .rich-text ul, .rich-text ol, .rich-text blockquote { margin: 0 0 8px; }
    .rich-text h2, .rich-text h3 { color: var(--ink); margin: 12px 0 6px; font-size: 14px; }
    .rich-text h3 { font-size: 13px; }
    .rich-text blockquote { border-left: 3px solid var(--accent); padding-left: 10px; color: var(--muted); }
    .rich-text img { display: block; max-width: 100%; height: auto; margin: 8px 0; }
    .rich-text a { color: var(--accent); }
    /* Classic: a framed letterhead with a thin accent rule; Simple: no accent fills, ink headings. */
    .tpl-classic .paper { border-top: 6px solid var(--accent); }
    .tpl-classic .accent-rule { border-top-width: 1px; }
    .tpl-classic .meta-label, .tpl-classic table.line-table thead th, .tpl-classic .footer-heading { letter-spacing: 0.08em; }
    .tpl-classic .sender-info .company-name { color: var(--accent); }
    .tpl-simple .accent-rule { border-top: 1px solid var(--border); }
    .tpl-simple .meta-label, .tpl-simple table.line-table thead th, .tpl-simple .footer-heading { color: var(--muted); }
    .sheet + .sheet { margin-top: 24px; }
    @media print {
      body {
        background: #ffffff;
        padding: 0;
      }
      .sheet + .sheet { margin-top: 0; break-before: page; page-break-before: always; }
      .no-print {
        display: none !important;
      }
      .paper {
        box-shadow: none;
        padding: 20px;
        max-width: 100%;
      }
    }
  </style>
</head>
<body class="${papers ? "multi" : `tpl-${esc(opts.template ?? "modern")}`}" data-autoprint="${autoPrint ? "1" : "0"}">
  <div class="print-toolbar no-print">
    <span class="doc-label">${esc(title)}</span>
    <div class="toolbar-actions">
      ${papers ? "" : `<a class="print-btn secondary" href="${esc(dlHref)}" download>⬇ ${esc(R.t("downloadPdf"))}</a>`}
      <button class="print-btn" id="print-btn" type="button">🖨 ${esc(R.t("print"))}</button>
    </div>
  </div>
  ${
    papers
      ? papers
          .map(
            (p) => `<div class="sheet tpl-${esc(p.template ?? "modern")}">
    <div class="paper" style="--accent: ${esc(p.accentColor || "#334155")}; font-family: ${esc(paperFontStack(p.font))}">
      ${p.bodyHtml}
    </div>
  </div>`,
          )
          .join("\n  ")
      : `<div class="paper">
    ${bodyHtml}
  </div>`
  }
  <script>${DOC_SCRIPT}</script>
</body>
</html>`;
}

export function renderInvoicePdfHtml(
  db: DatabaseClient,
  sourceId: string,
  opts?: { print?: boolean },
): string | null {
  R = freshRenderState();
  const parts = invoicePaperParts(db, sourceId);
  return parts ? buildPaperDocumentHtml({ ...parts, autoPrint: opts?.print }) : null;
}

/**
 * Several invoices on one printable page, each on its own sheet (Invoices → Bulk Actions → Print).
 * Invoices that don't exist are left out; null when none do.
 */
export function renderInvoicesPrintHtml(
  db: DatabaseClient,
  sourceIds: string[],
  opts?: { print?: boolean },
): string | null {
  R = freshRenderState();
  const papers = sourceIds
    .map((id) => invoicePaperParts(db, id))
    .filter((p): p is PaperParts => p !== null);
  if (papers.length === 0) return null;
  return buildPaperDocumentHtml({
    ...papers[0],
    title: papers.length === 1 ? papers[0].title : `${papers.length} invoices`,
    papers,
    autoPrint: opts?.print,
  });
}

function invoicePaperParts(db: DatabaseClient, sourceId: string): PaperParts | null {
  const inv = findInvoice(db, sourceId);
  if (!inv) return null;

  const effectiveSourceId = inv.sourceId;
  const sender = withDocumentAccent(getSenderInfo(db), inv.rawJson);
  const client = inv.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, effectiveSourceId))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all();

  const rawObj = (typeof inv.rawJson === "object" && inv.rawJson ? inv.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = inv.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(inv.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(inv.amount ?? subtotal - discountTotal + taxTotal);
  const paidAmount = num(inv.paidAmount ?? totalAmount - num(inv.outstanding));
  const paidSplit = splitInvoicePayments(paidAmount, totalAmount);
  const outstandingAmount = num(inv.outstanding ?? Math.max(0, totalAmount - paidAmount));

  const clientOrg = inv.organization || client?.organization || "";
  const clientPerson = [inv.firstName || client?.firstName, inv.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(inv, client), R.locale);
  const clientTaxId = clientTaxIdLine(inv, client);

  const invPayments = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.invoiceSourceId, effectiveSourceId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all();

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(R.t("billedTo"))}</div>
        <div class="meta-value">
          ${clientOrg ? `<div><strong>${esc(clientOrg)}</strong></div>` : ""}
          ${clientPerson ? `<div>${esc(clientPerson)}</div>` : ""}
          ${addressLinesHtml(billedToLines)}
          ${clientTaxId ? `<div>${esc(clientTaxId)}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(R.t("dateOfIssue"))}</div>
        <div class="meta-value">${esc(fmtDate(inv.createDate))}</div>
        <div class="meta-sub">
          <div class="meta-label">${esc(R.t("dueDate"))}</div>
          <div class="meta-value">${esc(fmtDate(inv.dueDate || inv.createDate))}</div>
        </div>
        ${
          paymentTermsText(inv)
            ? `<div class="meta-sub">
          <div class="meta-label">${esc(R.t("paymentTermsLabel"))}</div>
          <div class="meta-value">${esc(paymentTermsText(inv)!)}</div>
        </div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(R.t("invoiceNumber"))}</div>
        <div class="meta-value">${esc(inv.invoiceNumber || inv.sourceId)}</div>
        ${
          inv.poNumber
            ? `<div class="meta-sub"><div class="meta-label">${esc(R.t("poNumber"))}</div><div class="meta-value">${esc(inv.poNumber)}</div></div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(R.t("amountDue"))} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(outstandingAmount, currency))}</div>
      </div>
    </div>

    <hr class="accent-rule" />
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 52%;">${esc(R.t("description"))}</th>
          <th class="num" style="width: 16%;">${esc(R.t("rate"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("qty"))}</th>
          <th class="num" style="width: 20%;">${esc(R.t("lineTotal"))}</th>
        </tr>
      </thead>
      <tbody>
        ${lines
          .map(
            (l) => `
          <tr>
            <td>
              ${l.name ? `<div class="line-name">${esc(l.name)}</div>` : ""}
              ${l.description ? `<div class="line-desc">${esc(l.description)}</div>` : ""}
            </td>
            <td class="num">${esc(fmtRate(l.unitCost, currency))}</td>
            <td class="num">${esc(l.qty)}</td>
            <td class="num">${esc(fmtMoney(l.amount, currency))}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(R.t("subtotal"))}</td>
          <td class="val">${esc(fmtMoney(subtotal, currency))}</td>
        </tr>
        ${
          discountTotal > 0
            ? `<tr>
                <td class="label">${esc(discountLabel(R.t, inv.discountValue))}</td>
                <td class="val">-${esc(fmtMoney(discountTotal, currency))}</td>
              </tr>`
            : ""
        }
        ${taxTotal > 0 ? taxRowsHtml(lines, currency, sender.taxNumbers) : ""}
        <tr class="total-row">
          <td class="label">${esc(R.t("total"))}</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        ${(() => {
          const d = depositOf(rawObj, totalAmount);
          return d
            ? `<tr>
                <td class="label">${esc(depositLabel(d))}</td>
                <td class="val">${esc(fmtMoney(d.amount, currency))}</td>
              </tr>`
            : "";
        })()}
        <tr>
          <td class="label">${esc(R.t("amountPaid"))}</td>
          <td class="val">${esc(fmtMoney(paidSplit.applied, currency))}</td>
        </tr>
        ${
          paidSplit.overpaid > 0
            ? `<tr>
                <td class="label">${esc(R.t("overpaid"))}</td>
                <td class="val">${esc(fmtMoney(paidSplit.overpaid, currency))}</td>
              </tr>`
            : ""
        }
        <tr class="amount-due-row">
          <td class="label">${esc(R.t("amountDue"))} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(outstandingAmount, currency))}</td>
        </tr>
      </table>
    </div>

    ${(() => {
      const rows = scheduleTextLines(db, inv, currency);
      return rows.length
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("paymentSchedule"))}</div>
            <div class="footer-text">${rows.map(esc).join("\n")}</div>
          </div>`
        : "";
    })()}

    ${
      invPayments.length > 0
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("paymentsRecorded"))}</div>
            <div class="footer-text">${invPayments
              .map(
                (p) =>
                  `${esc(fmtDate(p.date))} — ${esc(p.type || R.t("payment"))}: ${esc(fmtMoney(p.amount, p.currencyCode || currency))}${p.note ? ` (${esc(p.note)})` : ""}`,
              )
              .join("\n")}</div>
          </div>`
        : ""
    }

    ${
      inv.notes
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("notes"))}</div>
            <div class="footer-text">${esc(inv.notes)}</div>
          </div>`
        : ""
    }

    ${
      inv.terms
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("terms"))}</div>
            <div class="footer-text">${esc(inv.terms)}</div>
          </div>`
        : ""
    }
  `;

  return {
    title: `${R.t("invoiceNo", { number: inv.invoiceNumber || inv.sourceId })}${sender.companyName ? ` — ${sender.companyName}` : ""}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    downloadUrl: `/api/invoices/${encodeURIComponent(effectiveSourceId)}/pdf?download=1`,
    bodyHtml,
  };
}

export function renderEstimatePdfHtml(
  db: DatabaseClient,
  sourceId: string,
  opts?: { print?: boolean },
): string | null {
  R = freshRenderState();
  const est = findEstimate(db, sourceId);
  if (!est) return null;

  const effectiveSourceId = est.sourceId;
  const sender = withDocumentAccent(getSenderInfo(db), est.rawJson);
  const client = est.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, est.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(estimateLines)
    .where(eq(estimateLines.estimateSourceId, effectiveSourceId))
    .orderBy(asc(estimateLines.position), asc(estimateLines.id))
    .all();

  const rawObj = (typeof est.rawJson === "object" && est.rawJson ? est.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = est.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(est.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(est.amount ?? subtotal - discountTotal + taxTotal);

  const clientOrg = est.organization || client?.organization || "";
  const clientPerson = [est.firstName || client?.firstName, est.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(est, client), R.locale);
  const clientTaxId = clientTaxIdLine(est, client);
  const isProposal = isProposalRaw(rawObj);
  const docNo = R.t(isProposal ? "proposalNo" : "estimateNo", {
    number: est.estimateNumber || est.sourceId,
  });
  const numberLabel = R.t(isProposal ? "proposalNumber" : "estimateNumber");
  const totalLabel = R.t(isProposal ? "proposalTotal" : "estimateTotal");
  const validUntil = estimateValidUntil(rawObj);
  const sectionsHtml = proposalSectionsOf(rawObj)
    .map(
      (sec) => `<div class="footer-section">
            <div class="footer-heading">${esc(proposalSectionTitle(sec, R.t))}</div>
            <div class="footer-text rich-text">${sanitizeRichText(sec.content, { imageSrc: (id) => `/api/files/${encodeURIComponent(id)}/content` })}</div>
          </div>`,
    )
    .join("");
  const estDeposit = depositOf(rawObj, totalAmount);

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(R.t("preparedFor"))}</div>
        <div class="meta-value">
          ${clientOrg ? `<div><strong>${esc(clientOrg)}</strong></div>` : ""}
          ${clientPerson ? `<div>${esc(clientPerson)}</div>` : ""}
          ${addressLinesHtml(billedToLines)}
          ${clientTaxId ? `<div>${esc(clientTaxId)}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(R.t("dateOfIssue"))}</div>
        <div class="meta-value">${esc(fmtDate(est.createDate))}</div>
        ${
          validUntil
            ? `<div class="meta-sub"><div class="meta-label">${esc(R.t("validUntil"))}</div><div class="meta-value">${esc(fmtDate(validUntil))}</div></div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(numberLabel)}</div>
        <div class="meta-value">${esc(est.estimateNumber || est.sourceId)}</div>
        ${
          est.poNumber
            ? `<div class="meta-sub"><div class="meta-label">${esc(R.t("poNumber"))}</div><div class="meta-value">${esc(est.poNumber)}</div></div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(totalLabel)} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(totalAmount, currency))}</div>
      </div>
    </div>

    <hr class="accent-rule" />
    ${sectionsHtml}
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 52%;">${esc(R.t("description"))}</th>
          <th class="num" style="width: 16%;">${esc(R.t("rate"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("qty"))}</th>
          <th class="num" style="width: 20%;">${esc(R.t("lineTotal"))}</th>
        </tr>
      </thead>
      <tbody>
        ${lines
          .map(
            (l) => `
          <tr>
            <td>
              ${l.name ? `<div class="line-name">${esc(l.name)}</div>` : ""}
              ${l.description ? `<div class="line-desc">${esc(l.description)}</div>` : ""}
            </td>
            <td class="num">${esc(fmtRate(l.unitCost, currency))}</td>
            <td class="num">${esc(l.qty)}</td>
            <td class="num">${esc(fmtMoney(l.amount, currency))}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(R.t("subtotal"))}</td>
          <td class="val">${esc(fmtMoney(subtotal, currency))}</td>
        </tr>
        ${
          discountTotal > 0
            ? `<tr>
                <td class="label">${esc(discountLabel(R.t, est.discountValue))}</td>
                <td class="val">-${esc(fmtMoney(discountTotal, currency))}</td>
              </tr>`
            : ""
        }
        ${taxTotal > 0 ? taxRowsHtml(lines, currency, sender.taxNumbers) : ""}
        <tr class="amount-due-row">
          <td class="label">${esc(totalLabel)} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        ${
          estDeposit
            ? `<tr>
                <td class="label">${esc(depositLabel(estDeposit))}</td>
                <td class="val">${esc(fmtMoney(estDeposit.amount, currency))}</td>
              </tr>`
            : ""
        }
      </table>
    </div>

    ${
      est.notes
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("notes"))}</div>
            <div class="footer-text">${esc(est.notes)}</div>
          </div>`
        : ""
    }

    ${
      est.terms
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("terms"))}</div>
            <div class="footer-text">${esc(est.terms)}</div>
          </div>`
        : ""
    }
  `;

  return buildPaperDocumentHtml({
    title: `${docNo}${sender.companyName ? ` — ${sender.companyName}` : ""}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/estimates/${encodeURIComponent(effectiveSourceId)}/pdf?download=1`,
    bodyHtml,
  });
}

/** The client's statement for the period: invoices, payments and credits in the client's currency. */
export function loadClientStatement(
  db: DatabaseClient,
  clientSourceId: string,
  currency: string,
  opts?: { start?: string | null; end?: string | null },
): ClientStatement {
  return loadClientStatements(db, clientSourceId, currency, opts)[0];
}

/**
 * The client's statements for the period, one per currency: the client's own currency first, then
 * each other currency they were invoiced, paid or credited in.
 */
export function loadClientStatements(
  db: DatabaseClient,
  clientSourceId: string,
  currency: string,
  opts?: { start?: string | null; end?: string | null },
): ClientStatement[] {
  const rows = <T extends { clientSourceId: unknown; visibilityState: unknown }>(table: any) =>
    db
      .select()
      .from(table)
      .where(and(eq(table.clientSourceId, clientSourceId), sql`${table.visibilityState} IS NOT 1`))
      .all() as T[];
  return computeClientStatements({
    currency,
    start: opts?.start,
    end: opts?.end,
    invoices: rows<typeof invoices.$inferSelect>(invoices),
    payments: rows<typeof payments.$inferSelect>(payments),
    credits: rows<typeof creditNotes.$inferSelect>(creditNotes),
  });
}

/** "Jan 1, 2026 – Dec 31, 2026"; open ends show as "…". */
function statementPeriodText(st: ClientStatement): string | null {
  if (!st.start && !st.end) return null;
  return `${st.start ? fmtDate(st.start) : "…"} – ${st.end ? fmtDate(st.end) : "…"}`;
}

export function renderClientStatementHtml(
  db: DatabaseClient,
  clientSourceId: string,
  opts?: { start?: string; end?: string; print?: boolean },
): string | null {
  R = freshRenderState();
  const client = findClient(db, clientSourceId);
  if (!client) return null;

  const effectiveClientId = client.sourceId;
  const sender = getSenderInfo(db);
  applyClientLanguage(sender, client);
  const currency = client.currencyCode || sender.currency;

  const [st, ...others] = loadClientStatements(db, effectiveClientId, currency, opts);
  const L = statementLabelsFor(R.t);
  // Minor units of the statement's currency: cents, or fils for KWD (#481).
  const fromMinorNum = (m: number, cur: string) => Number(formatCurrencyMinor(m, cur));
  const totalInvoiced = fromMinorNum(st.invoicedMinor, st.currency);
  const totalPaid = fromMinorNum(st.paidMinor, st.currency);
  const balanceDue = fromMinorNum(st.closingMinor, st.currency);
  const periodText = statementPeriodText(st);

  const clientName =
    client.organization ||
    [client.firstName, client.lastName].filter(Boolean).join(" ") ||
    client.sourceId;
  const statementAddress = addressLines(clientAddress(client), R.locale);

  // One currency's rows and totals: the client's own currency, then each other one.
  const sectionHtml = (x: ClientStatement) => `
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 14%;">${esc(R.t("date"))}</th>
          <th style="width: 22%;">${esc(R.t("document"))}</th>
          <th style="width: 28%;">${esc(R.t("description"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("amount"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("paymentCredit"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("balance"))}</th>
        </tr>
      </thead>
      <tbody>
        ${
          x.start
            ? `<tr>
            <td>${esc(fmtDate(x.start))}</td>
            <td colspan="4"><div class="line-name">${esc(R.t("openingBalance"))}</div></td>
            <td class="num">${esc(fmtMoney(fromMinorNum(x.openingMinor, x.currency), x.currency))}</td>
          </tr>`
            : ""
        }
        ${
          x.rows.length > 0
            ? x.rows
                .map(
                  (r) => `
          <tr>
            <td>${esc(fmtDate(r.date))}</td>
            <td><div class="line-name">${esc(statementRowLabel(r, L))}</div></td>
            <td><div class="line-desc">${esc(statementRowDescription(r, L))}</div></td>
            <td class="num">${r.chargeMinor > 0 ? esc(fmtMoney(fromMinorNum(r.chargeMinor, x.currency), x.currency)) : "—"}</td>
            <td class="num">${r.creditMinor > 0 ? esc(fmtMoney(fromMinorNum(r.creditMinor, x.currency), x.currency)) : r.infoMinor > 0 ? `(${esc(fmtMoney(fromMinorNum(r.infoMinor, x.currency), x.currency))})` : "—"}</td>
            <td class="num">${esc(fmtMoney(fromMinorNum(r.balanceMinor, x.currency), x.currency))}</td>
          </tr>`,
                )
                .join("")
            : `<tr><td colspan="6" style="text-align:center;color:#64748b;padding:24px;">${esc(R.t("noActivity"))}</td></tr>`
        }
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        ${
          x.start
            ? `<tr>
          <td class="label">${esc(R.t("openingBalance"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.openingMinor, x.currency), x.currency))}</td>
        </tr>`
            : ""
        }
        <tr>
          <td class="label">${esc(R.t("totalInvoiced"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.invoicedMinor, x.currency), x.currency))}</td>
        </tr>
        <tr>
          <td class="label">${esc(R.t("totalPaymentsReceived"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.paidMinor, x.currency), x.currency))}</td>
        </tr>
        ${
          x.creditedMinor !== 0
            ? `<tr>
          <td class="label">${esc(R.t("creditNote"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.creditedMinor, x.currency), x.currency))}</td>
        </tr>`
            : ""
        }
        <tr class="amount-due-row">
          <td class="label">${esc(R.t("balanceDue"))} (${esc(x.currency)})</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.closingMinor, x.currency), x.currency))}</td>
        </tr>
      </table>
    </div>
  `;

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(R.t("statementFor"))}</div>
        <div class="meta-value">
          <div><strong>${esc(clientName)}</strong></div>
          ${addressLinesHtml(statementAddress)}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(R.t("statementDate"))}</div>
        <div class="meta-value">${esc(fmtDate(todayISO(sender.timezone)))}</div>
        ${
          periodText
            ? `<div class="meta-sub">
          <div class="meta-label">${esc(R.t("period"))}</div>
          <div class="meta-value">${esc(periodText)}</div>
        </div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(R.t("totalInvoiced"))}</div>
        <div class="meta-value">${esc(fmtMoney(totalInvoiced, currency))}</div>
        <div class="meta-sub">
          <div class="meta-label">${esc(R.t("totalPaid"))}</div>
          <div class="meta-value">${esc(fmtMoney(totalPaid, currency))}</div>
        </div>
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(R.t("balanceDue"))} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(balanceDue, currency))}</div>
      </div>
    </div>

    <hr class="accent-rule" />
    ${sectionHtml(st)}
    ${others
      .map(
        (o) => `
    <h2 class="statement-currency" style="margin:28px 0 6px;font-size:15px;">${esc(R.t("statementOfAccount"))} (${esc(o.currency)}): ${esc(R.t("balanceDue"))} ${esc(fmtMoney(fromMinorNum(o.closingMinor, o.currency), o.currency))}</h2>
    ${sectionHtml(o)}`,
      )
      .join("")}

    ${
      sender.taxNumber
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("taxRegistration"))}</div>
            <div class="footer-text">${esc(`${sender.taxName || R.t("tax")} # ${sender.taxNumber}`)}</div>
          </div>`
        : ""
    }
  `;

  return buildPaperDocumentHtml({
    title: `${R.t("statementOfAccount")} — ${clientName}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/clients/${encodeURIComponent(effectiveClientId)}/statement?${new URLSearchParams({ download: "1", ...(st.start ? { start: st.start } : {}), ...(st.end ? { end: st.end } : {}) })}`,
    bodyHtml,
  });
}

// ============================================================================
// REAL BINARY %PDF-1.7 GENERATOR ENGINE (tagged, #413)
// ============================================================================

/** Windows-1252 code points for the characters outside Latin-1 that WinAnsiEncoding supports. */
const WIN_ANSI_EXTRA: Record<string, number> = {
  "€": 0x80,
  "‚": 0x82,
  ƒ: 0x83,
  "„": 0x84,
  "…": 0x85,
  "†": 0x86,
  "‡": 0x87,
  ˆ: 0x88,
  "‰": 0x89,
  Š: 0x8a,
  "‹": 0x8b,
  Œ: 0x8c,
  Ž: 0x8e,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
  "—": 0x97,
  "˜": 0x98,
  "™": 0x99,
  š: 0x9a,
  "›": 0x9b,
  œ: 0x9c,
  ž: 0x9e,
  Ÿ: 0x9f,
};

/** True when every character can be drawn with the WinAnsi-encoded standard fonts. */
function isWinAnsiEncodable(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x202f || code === 0x2009) continue; // narrow/thin spaces are mapped to a space
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || ch in WIN_ANSI_EXTRA)
      continue;
    return false;
  }
  return true;
}

/**
 * Which fonts the PDF being rendered uses. Documents are first laid out with the WinAnsi fonts (the
 * metrics of Helvetica, Times or Courier, smallest file). When that run meets text they can't draw but
 * the embedded Noto Sans can (Greek, Cyrillic, "ő", "ș", "₽", …), the document is rendered again
 * with Noto Sans.
 */

/** True when the current PDF's fonts can draw every character of `text`. */
function canDraw(text: string): boolean {
  return R.unicode ? embeddedFontCanDraw(text) : isWinAnsiEncodable(text);
}

/**
 * The CJK fallback fonts pdfWithFonts loaded for the render it is about to run: set and cleared
 * synchronously around that one render, never across an await.
 */
let NEXT_CJK_FONTS: TrueTypeFont[] = [];

/** Notes text the standard fonts can't draw but the embedded font can (see R.unicode). */
function noteUnicode(text: string): void {
  if (isWinAnsiEncodable(text)) return;
  for (const ch of text) if (isCjkChar(ch) && !embeddedFontCanDraw(ch)) R.cjkWanted.add(ch);
  for (const [base] of text.matchAll(EMOJI_SEQUENCE_RE)) {
    const ch = String.fromCodePoint(base.codePointAt(0) ?? 0);
    if (!embeddedFontCanDraw(ch)) R.emojiWanted.add(ch);
  }
  if (R.unicode || R.needsUnicode) return;
  for (const ch of withoutEmoji(text.normalize("NFC"), embeddedFontCanDraw)) {
    if (!isWinAnsiEncodable(ch) && !(ch in PUNCTUATION_FALLBACK) && embeddedFontCanDraw(ch)) {
      R.needsUnicode = true;
      return;
    }
  }
}

/**
 * Renders a PDF with the standard fonts, or again with the embedded font when the document has text
 * the standard fonts can't draw.
 */
function withPdfFonts<A extends unknown[]>(
  render: (...args: A) => Buffer | null,
): (...args: A) => Buffer | null {
  return (...args) => {
    R = freshRenderState();
    setDocumentCjkFonts(NEXT_CJK_FONTS);
    try {
      const standard = render(...args);
      if (!standard || !R.needsUnicode) return standard;
      R.unicode = true;
      return render(...args);
    } finally {
      R.unicode = false;
      R.needsUnicode = false;
      setDocumentCjkFonts([]);
    }
  };
}

/**
 * Runs a PDF render (generateInvoicePdfBuffer and the others) and, when the document has Japanese,
 * Chinese or Korean text or emoji, loads the CJK or emoji fallback fonts (static assets, see
 * pdf-font.ts) and renders it again with them. Without those fonts (not deployed, or unreachable)
 * CJK characters print as "?" and emoji are left out, and a warning is logged.
 */
export async function pdfWithFonts<T>(render: () => T): Promise<T> {
  NEXT_CJK_FONTS = [];
  const first = render();
  if ((R.cjkWanted.size === 0 && R.emojiWanted.size === 0) || !first) return first;
  const emojiWanted = [...R.emojiWanted];
  const fonts = R.cjkWanted.size ? await loadCjkFonts([...R.cjkWanted]) : [];
  const emoji = await loadEmojiFont(emojiWanted);
  if (emoji) fonts.push(emoji);
  if (fonts.length === 0) return first;
  NEXT_CJK_FONTS = fonts;
  try {
    return render();
  } finally {
    NEXT_CJK_FONTS = [];
  }
}

const EMOJI_RE =
  /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]|\u{200D}|\u{FE0E}|\u{FE0F}|\u{20E3}/gu;
const PUNCTUATION_FALLBACK: Record<string, string> = {
  "\u2010": "-",
  "\u2011": "-",
  "\u2012": "-",
  "\u2212": "-",
  "\u2032": "'",
  "\u2033": '"',
  "\u2044": "/",
  "\u2190": "<-",
  "\u2192": "->",
  "\u2264": "<=",
  "\u2265": ">=",
  "\u2260": "!=",
  "\u2713": "",
  "\u2714": "",
};

/**
 * An emoji with its variation selector, skin tone and keycap marks, and the emoji joined to it (a
 * ZWJ sequence such as 👩‍💻). The PDF draws single code points only, so a sequence prints as its
 * first (base) emoji.
 */
const EMOJI_MARK = String.raw`(?:\u{FE0E}|\u{FE0F}|\u{20E3}|[\u{1F3FB}-\u{1F3FF}])`;
const EMOJI_SEQUENCE_RE = new RegExp(
  String.raw`\p{Extended_Pictographic}${EMOJI_MARK}*(?:\u{200D}\p{Extended_Pictographic}${EMOJI_MARK}*)*`,
  "gu",
);

/**
 * `text` without the emoji the fonts can't draw, and without joiners, variation selectors, skin
 * tones and flag letters. An emoji the fonts draw (the emoji fallback font, or ©, ® and ™ as text)
 * is kept; of a sequence only its base emoji is kept.
 */
function withoutEmoji(text: string, draw: (text: string) => boolean = canDraw): string {
  return text
    .replaceAll(EMOJI_SEQUENCE_RE, (m) => {
      const base = String.fromCodePoint(m.codePointAt(0) ?? 0);
      return draw(base) ? base : "";
    })
    .replaceAll(EMOJI_RE, (m) => (/^\p{Extended_Pictographic}$/u.test(m) && draw(m) ? m : ""));
}

/**
 * The text the PDF's fonts can draw (the standard fonts, or Noto Sans when the document embeds it).
 * Emoji print with the emoji fallback font when pdfWithFonts loaded it (a sequence as its base
 * emoji) and are otherwise left out, accented letters the fonts lack lose their accent ("ő" → "o"
 * in the standard fonts), a few symbols get an ASCII stand-in, and anything else is dropped, so
 * without the emoji font "Maple 🍁 Studio" prints as "Maple Studio" instead of "Maple ? Studio". Text in a script the fonts don't have at all (e.g. Japanese) keeps
 * "?" placeholders rather than vanishing.
 */
export function pdfDisplayText(value: unknown): string {
  const text = String(value ?? "").normalize("NFC");
  if (canDraw(text)) return text;
  let out = "";
  let dropped = false;
  for (const ch of withoutEmoji(text)) {
    if (canDraw(ch) || ch === "\n" || ch === "\r" || ch === "\t") {
      out += ch;
      continue;
    }
    if (ch in PUNCTUATION_FALLBACK) {
      out += PUNCTUATION_FALLBACK[ch];
      continue;
    }
    const base = ch.normalize("NFD").replaceAll(/\p{M}+/gu, "");
    if (base && base !== ch && canDraw(base)) {
      out += base;
      continue;
    }
    // Japanese, Chinese or Korean without the CJK fonts: a visible "?" rather than nothing.
    if (isCjkChar(ch)) {
      out += "?";
      continue;
    }
    dropped = true;
  }
  // Nothing readable left (a name written only in another script): fall back to placeholders.
  if (dropped && !/[\p{L}\p{N}]/u.test(out))
    return withoutEmoji(text).replaceAll(/[^\u0020-\u007e\u00a0-\u00ff]/g, "?");
  return out.replaceAll(/ {2,}/g, " ").replaceAll(/^ +| +$/g, (m) => (out.trim() ? "" : m));
}

/**
 * Text for the WinAnsi fonts (Latin-1 plus the Windows-1252 extras, see standardFont), so accented
 * names like "Société Générale" render correctly. Characters those fonts can't draw become "?"
 * instead of silently disappearing.
 */
function winAnsiText(value: unknown): string {
  if (value === undefined || value === null) return "";
  let out = "";
  for (const ch of String(value).normalize("NFC")) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || ch === "\r" || ch === "\t" || code === 0x202f || code === 0x2009) out += " ";
    else if (
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0xa0 && code <= 0xff) ||
      ch in WIN_ANSI_EXTRA
    )
      out += ch;
    else out += "?";
  }
  return out;
}

/** A unit price for the binary PDF (up to 4 decimals), with the same ISO-code fallback as pdfMoney. */
function pdfRate(amount: unknown, currency = R.currency): string {
  const formatted = fmtRate(amount, currency);
  noteUnicode(formatted);
  return canDraw(formatted) ? formatted : pdfMoney(amount, currency);
}

/** Money for the binary PDF: falls back to the ISO code when the currency symbol can't be encoded (e.g. ₹). */
function pdfMoney(amount: unknown, currency = R.currency): string {
  const formatted = fmtMoney(amount, currency);
  noteUnicode(formatted);
  if (canDraw(formatted)) return formatted;
  try {
    return new Intl.NumberFormat(R.locale, {
      style: "currency",
      currency,
      currencyDisplay: "code",
      ...moneyFractionDigits(currency),
    }).format(num(amount));
  } catch {
    return formatted;
  }
}

// Advance widths (1/1000 em) of the standard Helvetica and Helvetica-Bold fonts for ASCII 32..126,
// from the Adobe core font metrics, so right-aligned and wrapped text lines up.
// prettier-ignore
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
// prettier-ignore
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
// Times-Roman and Times-Bold (Adobe core font metrics), ASCII 32..126. Courier is fixed pitch (600).
// The embedded WinAnsi fonts (standardFont) have these same advances; a test checks.
// prettier-ignore
const TIMES_WIDTHS = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
];
// prettier-ignore
const TIMES_BOLD_WIDTHS = [
  250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
  611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
  333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
  556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
];

/** The layout widths of ASCII 32..126, by font family and weight [regular, bold] (for tests). */
export const STANDARD_WIDTHS = {
  sans: [HELVETICA_WIDTHS, HELVETICA_BOLD_WIDTHS],
  serif: [TIMES_WIDTHS, TIMES_BOLD_WIDTHS],
  mono: [Array<number>(95).fill(600), Array<number>(95).fill(600)],
} as const;

/**
 * The brand font maps to one of three embedded WinAnsi fonts with the metrics of the standard PDF
 * fonts (see standardFont): Modern (sans) and the editor's "Classic" (Trebuchet) → Helvetica, Classic
 * (Georgia serif) → Times, Mono → Courier. Set at the start of every (synchronous) render. A document
 * with text those fonts can't draw (Greek, Cyrillic, "ș", …) is set in the embedded Noto Sans instead,
 * whatever the brand font (see R.unicode).
 */
type PdfFontFamily = "helvetica" | "times" | "courier";
const PDF_FONT_FILES = { helvetica: "sans", times: "serif", courier: "mono" } as const;
function pdfFontFor(font: DocumentFont | undefined): PdfFontFamily {
  return font === "serif" ? "times" : font === "mono" ? "courier" : "helvetica";
}

function glyphWidth(ch: string, bold: boolean): number {
  if (R.unicode) return embeddedGlyphWidth(ch === "\t" ? " " : ch, bold) ?? 0;
  if (R.font === "courier") return 600;
  const table =
    R.font === "times"
      ? bold
        ? TIMES_BOLD_WIDTHS
        : TIMES_WIDTHS
      : bold
        ? HELVETICA_BOLD_WIDTHS
        : HELVETICA_WIDTHS;
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 32 && code <= 126) return table[code - 32];
  // Everything else as drawn: the embedded font's advance for the WinAnsi character (or "?").
  return (
    embeddedGlyphWidth(winAnsiText(ch), bold, standardFont(PDF_FONT_FILES[R.font], bold)) ?? 556
  );
}

/** Width in points of `text` in the current PDF font (Helvetica unless the brand font or the text says otherwise) at `fontSize`. */
export function pdfTextWidth(text: string, fontSize: number, bold = false): number {
  let units = 0;
  for (const ch of String(text ?? "")) units += glyphWidth(ch, bold);
  return (units / 1000) * fontSize;
}

/**
 * `text` as lines no wider than `maxWidthPt` (in the bold font with `bold`), broken between words. A
 * single word wider than that stays whole: draw it with drawText's `maxWidth` so it shrinks to fit.
 */
function wrapPdfText(text: string, maxWidthPt: number, fontSize: number, bold = false): string[] {
  return wrapPdfWords(text, maxWidthPt, fontSize, bold);
}

/** A word wider than `maxWidthPt` in pieces that fit, each but the last ending in a hyphen. */
function hyphenatePdfWord(word: string, maxWidthPt: number, fontSize: number, bold: boolean) {
  const out: string[] = [];
  // By grapheme, so an accented letter is never split from its accent.
  let rest = Array.from(new Intl.Segmenter().segment(word), (g) => g.segment);
  while (rest.length > 1 && pdfTextWidth(rest.join(""), fontSize, bold) > maxWidthPt) {
    let n = rest.length - 1;
    while (n > 1 && pdfTextWidth(`${rest.slice(0, n).join("")}-`, fontSize, bold) > maxWidthPt) n--;
    out.push(`${rest.slice(0, n).join("")}-`);
    rest = rest.slice(n);
  }
  out.push(rest.join(""));
  return out;
}

/**
 * A header label wrapped to its column at its own size: between words, and a single word wider than
 * the column (a German or Swedish compound) is hyphenated rather than shrunk.
 */
function wrapPdfLabel(text: string, maxWidthPt: number, fontSize: number): string[] {
  return wrapPdfText(text, maxWidthPt, fontSize, true).flatMap((line) =>
    pdfTextWidth(line, fontSize, true) > maxWidthPt
      ? hyphenatePdfWord(line, maxWidthPt, fontSize, true)
      : [line],
  );
}

function wrapPdfWords(text: string, maxWidthPt: number, fontSize: number, bold: boolean): string[] {
  const rawLines = (text || "").split(/\r?\n/);
  const result: string[] = [];
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      result.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (pdfTextWidth(candidate, fontSize, bold) <= maxWidthPt || !current) {
        current = candidate;
      } else {
        result.push(current);
        current = word;
      }
    }
    if (current) result.push(current);
  }
  return result.length > 0 ? result : [""];
}

/**
 * Tagged PDF (#413, PDF/UA): every text run and figure is marked content (BDC … EMC with an MCID)
 * that belongs to a structure element, so screen readers get headings, paragraphs and tables in
 * reading order. Rules, boxes and running headers and footers are artifacts.
 */
type StructKid = StructElem | { page: number; mcid: number };
type StructElem = {
  /** Standard structure type: Document, H1, P, Table, TR, TH, TD, Figure, L, LI, … */
  type: string;
  kids: StructKid[];
  parent: StructElem | null;
  /** Alternate description (Figure). */
  alt?: string;
  /** Attribute dictionary (/A), e.g. a header cell's scope. */
  attrs?: string;
};

/** Structure types that hold other elements, never text of their own. */
const GROUPING_TYPES = new Set(["Document", "Sect", "Div", "Table", "TR", "L", "LI"]);
/** Elements kept even when empty, so every table row keeps all its cells. */
const KEEP_EMPTY = new Set(["TH", "TD"]);

/** The attribute dictionary of a table header cell. */
function thScope(scope: "Column" | "Row"): string {
  return `<< /O /Table /Scope /${scope} >>`;
}
/** A totals row's label: the header of its row. */
const ROW_HEADER = thScope("Row");

/** A PDF text string: a literal for printable ASCII, else UTF-16BE with a byte order mark. */
function pdfTextString(value: string): string {
  if (/^[\u0020-\u007e]*$/.test(value)) return `(${value.replaceAll(/[\\()]/g, String.raw`\$&`)})`;
  let hex = "FEFF";
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

class PdfDocumentBuilder {
  private pages: string[][] = [[]];
  private images: PdfImage[] = [];
  /**
   * The regular (/F1) and bold (/F2) fonts, both embedded: Noto Sans for text WinAnsi can't hold
   * (R.unicode), else the WinAnsi stand-ins for Helvetica, Times or Courier.
   */
  private readonly unicode = R.unicode;
  private readonly embedded = [false, true].map(
    (bold) =>
      new EmbeddedFontUse(
        R.unicode ? embeddedFont(bold) : standardFont(PDF_FONT_FILES[R.font], bold),
        R.unicode ? documentFallbackFonts() : [],
      ),
  );
  private currentY = 740;
  /** Root of the structure tree; `current` is the element new content goes into. */
  private readonly root: StructElem = { type: "Document", kids: [], parent: null };
  private current: StructElem = this.root;
  /** Per page, the structure element of each MCID (the page's entry in the ParentTree). */
  private readonly mcids: StructElem[][] = [[]];
  /** Open begin() calls: whether each one made an element (it doesn't inside an artifact). */
  private readonly open: boolean[] = [];
  /** Inside artifact(): content is drawn as an artifact of this type, not tagged. */
  private artifactType: string | null = null;
  /** Document title (Info /Title, XMP dc:title); viewers show it instead of the file name. */
  title = "";
  /** Document label repeated at the top of every continuation page ("Invoice #0001"). */
  runningTitle = "";
  /** Redraws the line-item table header on a continuation page while line items are being drawn. */
  tableHeader: ((pdf: PdfDocumentBuilder) => void) | null = null;

  get y(): number {
    return this.currentY;
  }

  set y(val: number) {
    this.currentY = val;
  }

  /** Opens a structure element inside the current one; close it with end(). */
  begin(type: string, opts?: { alt?: string; attrs?: string }) {
    if (this.artifactType) {
      this.open.push(false);
      return;
    }
    const el: StructElem = { type, kids: [], parent: this.current, ...opts };
    this.current.kids.push(el);
    this.current = el;
    this.open.push(true);
  }

  end() {
    if (this.open.pop()) this.current = this.current.parent ?? this.root;
  }

  /** Runs `draw` inside a new structure element. */
  tag(type: string, draw: () => void, opts?: { alt?: string; attrs?: string }) {
    this.begin(type, opts);
    try {
      draw();
    } finally {
      this.end();
    }
  }

  /** Runs `draw` with its content marked as an artifact (running headers, decorations). */
  artifact(draw: () => void, type = "Pagination") {
    const before = this.artifactType;
    this.artifactType = before ?? type;
    try {
      draw();
    } finally {
      this.artifactType = before;
    }
  }

  /**
   * `content` as marked content: an artifact, or tagged with an MCID in the current structure
   * element. Text drawn straight into a grouping element (a table row, the document) gets a P.
   */
  private mark(content: string): string {
    if (this.artifactType) return `/Artifact <</Type /${this.artifactType}>> BDC ${content} EMC`;
    let el = this.current;
    if (GROUPING_TYPES.has(el.type)) {
      el = { type: "P", kids: [], parent: el };
      this.current.kids.push(el);
    }
    const page = this.pages.length - 1;
    const mcid = this.mcids[page].push(el) - 1;
    el.kids.push({ page, mcid });
    return `/${el.type} <</MCID ${mcid}>> BDC ${content} EMC`;
  }

  /** `text` as a PDF string in the font /F1 (regular) or /F2 (bold). */
  private encodeText(text: string, bold: boolean): string {
    return this.embedded[bold ? 1 : 0].encode(this.unicode ? text : winAnsiText(text));
  }

  private pushCmd(cmd: string) {
    this.pages[this.pages.length - 1].push(cmd);
  }

  newPage() {
    this.pages.push([]);
    this.mcids.push([]);
    this.currentY = 748;
    // The running title and the repeated table header are pagination artifacts.
    this.artifact(() => {
      if (this.runningTitle) {
        this.drawText(R.t("continued", { title: this.runningTitle }), 48, this.currentY, {
          fontSize: 9,
          bold: true,
          color: [0.392, 0.455, 0.545],
        });
        this.currentY -= 22;
      }
      this.tableHeader?.(this);
    });
  }

  /** Draws wrapped lines, starting a new page whenever the next line doesn't fit. */
  drawParagraph(
    lines: string[],
    x: number,
    opts: { fontSize: number; color: [number, number, number]; lineHeight: number },
  ) {
    for (const line of lines) {
      this.ensureSpace(opts.lineHeight);
      if (line)
        this.drawText(line, x, this.currentY, { fontSize: opts.fontSize, color: opts.color });
      this.currentY -= opts.lineHeight;
    }
  }

  /**
   * `text` wrapped to `width` from (x, y) down, `lineHeight` apart, at its own size: only a word
   * wider than the column shrinks to fit. With align "right", x is the right edge. Returns the
   * baseline after the last line.
   */
  drawWrapped(
    text: string,
    x: number,
    y: number,
    width: number,
    opts: {
      fontSize: number;
      lineHeight: number;
      bold?: boolean;
      color?: [number, number, number];
      align?: "left" | "right";
    },
  ): number {
    let lineY = y;
    for (const line of wrapPdfText(text, width, opts.fontSize, opts.bold)) {
      if (line) this.drawText(line, x, lineY, { ...opts, maxWidth: width });
      lineY -= opts.lineHeight;
    }
    return lineY;
  }

  ensureSpace(heightNeeded: number) {
    if (this.currentY - heightNeeded < 64) {
      this.newPage();
    }
  }

  drawText(
    text: string,
    x: number,
    y: number,
    opts?: {
      fontSize?: number;
      bold?: boolean;
      color?: [number, number, number];
      align?: "left" | "right" | "center";
      /** Shrink the font (down to 6pt) so the text fits this width, e.g. a translated label in a narrow column. */
      maxWidth?: number;
      /** Tag the run as its own structure element of this type (a table cell, a heading). */
      tag?: string;
      /** Attributes of that element (thScope). */
      attrs?: string;
    },
  ) {
    const bold = Boolean(opts?.bold);
    let fontSize = opts?.fontSize ?? 10;
    if (opts?.maxWidth) {
      const width = pdfTextWidth(String(text ?? ""), fontSize, bold);
      if (width > opts.maxWidth) fontSize = Math.max(6, (fontSize * opts.maxWidth) / width);
    }
    const [r, g, b] = opts?.color ?? [0.118, 0.161, 0.231];
    noteUnicode(String(text ?? ""));
    const clean = pdfDisplayText(text);
    let drawX = x;
    if (opts?.align === "right") {
      drawX = x - pdfTextWidth(clean, fontSize, bold);
    } else if (opts?.align === "center") {
      drawX = x - pdfTextWidth(clean, fontSize, bold) / 2;
    }
    const fontRef = bold ? "/F2" : "/F1";
    if (opts?.tag) this.begin(opts.tag, opts.attrs ? { attrs: opts.attrs } : undefined);
    this.pushCmd(
      this.mark(
        `BT ${fontRef} ${fontSize.toFixed(1)} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${drawX.toFixed(2)} ${y.toFixed(2)} Td ${this.encodeText(clean, bold)} Tj ET`,
      ),
    );
    if (opts?.tag) this.end();
  }

  /**
   * Draws an image with its bottom-left corner at (x, y), scaled to w × h points. With `alt` it is a
   * Figure with that alternate text; without, a decorative artifact.
   */
  drawImage(img: PdfImage, x: number, y: number, w: number, h: number, alt?: string) {
    let idx = this.images.indexOf(img);
    if (idx < 0) idx = this.images.push(img) - 1;
    const cmd = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im${idx + 1} Do Q`;
    const description = alt?.trim();
    if (!description || this.artifactType) {
      this.pushCmd(`/Artifact BMC ${cmd} EMC`);
      return;
    }
    const bbox = [x, y, x + w, y + h].map((v) => v.toFixed(2)).join(" ");
    this.tag("Figure", () => this.pushCmd(this.mark(cmd)), {
      alt: description,
      attrs: `<< /O /Layout /BBox [${bbox}] /Placement /Block >>`,
    });
  }

  drawRect(x: number, y: number, w: number, h: number, color: [number, number, number]) {
    const [r, g, b] = color;
    this.pushCmd(
      `/Artifact BMC ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f EMC`,
    );
  }

  drawLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    lineWidth = 1,
    color: [number, number, number] = [0.886, 0.91, 0.941],
  ) {
    const [r, g, b] = color;
    this.pushCmd(
      `/Artifact BMC ${lineWidth.toFixed(2)} w ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S EMC`,
    );
  }

  toBuffer(): Buffer {
    // Object 1: Catalog
    // Object 2: Pages
    // Object 3: Font /F1 (regular)
    // Object 4: Font /F2 (bold)
    const objects: string[] = [];
    const pageObjIds: number[] = [];

    // "Page n of m" footer on multi-page documents.
    if (this.pages.length > 1) {
      const total = this.pages.length;
      this.pages.forEach((cmds, i) => {
        const label = R.t("pageOf", { page: i + 1, total });
        const x = 564 - pdfTextWidth(label, 8);
        cmds.push(
          `/Artifact <</Type /Pagination /Subtype /Footer>> BDC BT /F1 8.0 Tf 0.392 0.455 0.545 rg ${x.toFixed(2)} 36.00 Td ${this.encodeText(label, false)} Tj ET EMC`,
        );
      });
    }

    // Reserve 1..4
    objects.push(""); // 1: Catalog
    objects.push(""); // 2: Pages
    // 3 and 4: the embedded (Type0) fonts; the objects they refer to follow.
    objects.push("", "");
    this.embedded.forEach((use, i) => {
      const { type0, rest } = use.objects(objects.length + 1);
      objects[2 + i] = type0;
      objects.push(...rest);
    });

    // Image XObjects (the logo). Stream bytes go in as a "binary" string, one char per byte.
    const imageRefs: string[] = [];
    for (const [i, img] of this.images.entries()) {
      let bin = "";
      for (let off = 0; off < img.data.length; off += 0x8000) {
        bin += String.fromCharCode(...img.data.subarray(off, off + 0x8000));
      }
      objects.push(
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${img.colorSpace} /BitsPerComponent 8 /Filter ${img.filter}${img.extra ? ` ${img.extra}` : ""} /Length ${img.data.length} >>\nstream\n${bin}\nendstream`,
      );
      imageRefs.push(`/Im${i + 1} ${objects.length} 0 R`);
    }
    const xobjects = imageRefs.length ? ` /XObject << ${imageRefs.join(" ")} >>` : "";

    for (const [pageIndex, pageCmds] of this.pages.entries()) {
      const streamContent = pageCmds.join("\n");
      const streamByteLen = Buffer.byteLength(streamContent, "latin1");
      const pageObjId = objects.length + 1;
      const streamObjId = objects.length + 2;
      pageObjIds.push(pageObjId);

      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjects} >> /Contents ${streamObjId} 0 R /StructParents ${pageIndex} /Tabs /S >>`,
      );
      objects.push(`<< /Length ${streamByteLen} >>\nstream\n${streamContent}\nendstream`);
    }

    // The structure tree: StructTreeRoot → Document → headings, paragraphs, tables, figures.
    const ids = new Map<StructElem, number>();
    const keep = (el: StructElem): boolean =>
      KEEP_EMPTY.has(el.type) ||
      el.type === "Document" ||
      el.kids.some((k) => !("type" in k) || keep(k));
    const number = (el: StructElem) => {
      ids.set(el, objects.length + ids.size + 2); // +1 for the StructTreeRoot, numbered first
      for (const kid of el.kids) if ("type" in kid && keep(kid)) number(kid);
    };
    number(this.root);
    const structRootId = objects.length + 1;
    const elems: string[] = [];
    const firstPage = (el: StructElem): number | null => {
      for (const kid of el.kids) {
        if (!("type" in kid)) return kid.page;
      }
      return null;
    };
    for (const [el, id] of ids) {
      const page = firstPage(el);
      const kids = el.kids.flatMap((kid) => {
        if ("type" in kid) return ids.has(kid) ? [`${ids.get(kid)} 0 R`] : [];
        if (kid.page === page) return [String(kid.mcid)];
        return [`<< /Type /MCR /Pg ${pageObjIds[kid.page]} 0 R /MCID ${kid.mcid} >>`];
      });
      const parentId = el.parent ? ids.get(el.parent) : structRootId;
      elems[id - structRootId - 1] =
        `<< /Type /StructElem /S /${el.type} /P ${parentId} 0 R${page === null ? "" : ` /Pg ${pageObjIds[page]} 0 R`} /K [${kids.join(" ")}]${el.alt ? ` /Alt ${pdfTextString(el.alt)}` : ""}${el.attrs ? ` /A ${el.attrs}` : ""} >>`;
    }
    const parentTree = this.mcids
      .map((list, i) => `${i} [${list.map((el) => `${ids.get(el)} 0 R`).join(" ")}]`)
      .join(" ");
    objects.push(
      `<< /Type /StructTreeRoot /K [${ids.get(this.root)} 0 R] /ParentTree << /Nums [${parentTree}] >> /ParentTreeNextKey ${this.pages.length} >>`,
    );
    objects.push(...elems);

    // Document information and XMP metadata: the title, language and the PDF/UA identification
    // (every font is embedded, as PDF/UA requires).
    const title = this.title.trim() || this.runningTitle || "Document";
    const lang = R.lang || "en";
    const xmp = [
      '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/">',
      `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xmlEscape(title)}</rdf:li></rdf:Alt></dc:title>`,
      `<dc:language><rdf:Bag><rdf:li>${xmlEscape(lang)}</rdf:li></rdf:Bag></dc:language>`,
      "<pdf:Producer>Freshbos</pdf:Producer>",
      "<pdfuaid:part>1</pdfuaid:part>",
      "</rdf:Description>",
      "</rdf:RDF>",
      "</x:xmpmeta>",
      '<?xpacket end="r"?>',
    ]
      .filter(Boolean)
      .join("\n");
    const xmpBytes = Buffer.from(xmp, "utf-8").toString("latin1");
    objects.push(
      `<< /Type /Metadata /Subtype /XML /Length ${xmpBytes.length} >>\nstream\n${xmpBytes}\nendstream`,
    );
    const metadataId = objects.length;
    objects.push(`<< /Title ${pdfTextString(title)} /Producer (Freshbos) >>`);
    const infoId = objects.length;

    objects[0] = `<< /Type /Catalog /Pages 2 0 R /Lang ${pdfTextString(lang)} /MarkInfo << /Marked true >> /StructTreeRoot ${structRootId} 0 R /ViewerPreferences << /DisplayDocTitle true >> /Metadata ${metadataId} 0 R >>`;
    objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageObjIds.length} >>`;

    const chunks: string[] = ["%PDF-1.7\n%âãÏÓ\n"];
    const offsets: number[] = [0];
    let currentOffset = Buffer.byteLength(chunks[0], "binary");

    for (let i = 0; i < objects.length; i++) {
      offsets.push(currentOffset);
      const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
      chunks.push(objStr);
      currentOffset += Buffer.byteLength(objStr, "binary");
    }

    const xrefOffset = currentOffset;
    const xrefLines: string[] = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "];
    for (let i = 1; i <= objects.length; i++) {
      xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
    }
    xrefLines.push(
      "trailer",
      `<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoId} 0 R >>`,
      "startxref",
      String(xrefOffset),
      "%%EOF\n",
    );

    chunks.push(xrefLines.join("\n"));
    return Buffer.from(chunks.join(""), "binary");
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.2, 0.255, 0.333];
  const n = Number.parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const INK_RGB: [number, number, number] = [0.118, 0.161, 0.231]; // #1e293b
const MUTED_RGB: [number, number, number] = [0.392, 0.455, 0.545]; // #64748b
const BORDER_RGB: [number, number, number] = [0.886, 0.91, 0.941]; // #e2e8f0

/** A builder in the document's font (set before the builder is created: it picks its font objects then). */
function startPdf(sender: SenderInfo): PdfDocumentBuilder {
  R.font = pdfFontFor(sender.font);
  return new PdfDocumentBuilder();
}

/** The sender header's two sides: the name on the left ends here, the address block starts here. */
const SENDER_LEFT_RIGHT = 330;
const SENDER_RIGHT_LEFT = 342;

function drawSenderHeader(pdf: PdfDocumentBuilder, sender: SenderInfo, docLabel: string) {
  R.accent = hexToRgb(sender.primaryColor);
  const name = sender.companyName;
  const template = sender.template ?? "modern";
  pdf.title = name ? `${docLabel} — ${name}` : docLabel;
  let leftBottom = 718;
  if (template === "classic") {
    // Classic: a full-width accent band along the top edge of the page.
    pdf.drawRect(0, 780, 612, 12, R.accent);
  }
  if (sender.logoImage) {
    // The logo (Settings → Brand → Show Logo), fitted in a 160 × 56 pt box at the top left.
    const img = sender.logoImage;
    const scale = Math.min(160 / img.width, 56 / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    pdf.drawImage(img, 48, 752 - h, w, h, name || "Logo");
    leftBottom = 752 - h - 18;
    pdf.drawText(docLabel.toLocaleUpperCase(R.locale), 48, leftBottom, {
      fontSize: 10,
      bold: true,
      color: template === "simple" ? MUTED_RGB : R.accent,
      tag: "H1",
    });
  } else if (name && template === "modern") {
    // Modern: company initial monogram in the brand colour.
    pdf.drawRect(48, 718, 34, 34, R.accent);
    const initial = pdfDisplayText(name).trim().charAt(0).toUpperCase();
    // The monogram repeats the name next to it: decoration, not content.
    pdf.artifact(
      () =>
        pdf.drawText(initial, 65, 728, {
          fontSize: 20,
          bold: true,
          color: [1, 1, 1],
          align: "center",
        }),
      "Layout",
    );
    // A long name wraps beside the monogram rather than running into the address on the right.
    const below = pdf.drawWrapped(name, 92, 738, SENDER_LEFT_RIGHT - 92, {
      fontSize: 16,
      lineHeight: 18,
      bold: true,
      color: R.accent,
    });
    leftBottom = below + 2;
    pdf.drawText(docLabel.toLocaleUpperCase(R.locale), 92, leftBottom, {
      fontSize: 10,
      bold: true,
      color: MUTED_RGB,
      maxWidth: SENDER_LEFT_RIGHT - 92,
      tag: "H1",
    });
  } else if (name) {
    const below = pdf.drawWrapped(name, 48, 738, SENDER_LEFT_RIGHT - 48, {
      fontSize: 16,
      lineHeight: 18,
      bold: true,
      color: template === "simple" ? INK_RGB : R.accent,
    });
    leftBottom = below + 2;
    pdf.drawText(docLabel.toLocaleUpperCase(R.locale), 48, leftBottom, {
      fontSize: 10,
      bold: true,
      color: MUTED_RGB,
      maxWidth: SENDER_LEFT_RIGHT - 48,
      tag: "H1",
    });
  } else {
    pdf.drawText(docLabel.toLocaleUpperCase(R.locale), 48, 732, {
      fontSize: 16,
      bold: true,
      color: R.accent,
      maxWidth: SENDER_LEFT_RIGHT - 48,
      tag: "H1",
    });
  }

  // Right sender address block: only the fields that are configured.
  let sy = 742;
  const addressLines = [
    sender.ownerName,
    sender.street,
    sender.street2,
    senderCityLine(sender),
    sender.country,
    [sender.phone, sender.email].filter(Boolean).join("  |  "),
    sender.taxNumber ? `${sender.taxName || R.t("tax")} #${sender.taxNumber}` : "",
  ].filter(Boolean);
  // The address block keeps to the right of the page (from SENDER_RIGHT_LEFT), wrapping long lines.
  const rightWidth = 564 - SENDER_RIGHT_LEFT;
  pdf.tag("P", () => {
    if (name) {
      sy = pdf.drawWrapped(name, 564, sy, rightWidth, {
        fontSize: 11,
        lineHeight: 14,
        bold: true,
        color: INK_RGB,
        align: "right",
      });
    }
    for (const line of addressLines) {
      sy = pdf.drawWrapped(line, 564, sy, rightWidth, {
        fontSize: 9.5,
        lineHeight: 13,
        color: MUTED_RGB,
        align: "right",
      });
    }
  });

  pdf.y = Math.min(648, sy - 10, leftBottom - 24);
}

/**
 * The header grid under the sender block: column 1 (who it's for, 48–220), columns 2 and 3 (label
 * and value pairs) and column 4 (the big amount, right-aligned at 564). Each column has a fixed band
 * with a 12pt gap to the next, so a long translated label or a 999,999,999.99 amount can't run into
 * its neighbour: labels wrap at their own size, values and the big amount shrink to their band.
 */
const META_COLUMN_1: [number, number] = [48, 172];
const META_COLUMN_2: [number, number] = [232, 106];
const META_COLUMN_3: [number, number] = [350, 94];
const META_AMOUNT_WIDTH = 108;
const META_LABEL_SIZE = 8.5;
const META_LABEL_LEAD = 10;

type MetaCell = { label: string; value: string; bold?: boolean; fontSize?: number };

/** Column 1 of the header grid: its label, then each line wrapped to the column. Returns the y below. */
function drawMetaParty(
  pdf: PdfDocumentBuilder,
  top: number,
  label: string,
  lines: Array<{ text: string; fontSize: number; bold?: boolean; color: [number, number, number] }>,
): number {
  const [x, width] = META_COLUMN_1;
  pdf.begin("P");
  let y = pdf.drawWrapped(label, x, top, width, {
    fontSize: META_LABEL_SIZE,
    lineHeight: META_LABEL_LEAD,
    bold: true,
    color: R.accent,
  });
  y -= 14 - META_LABEL_LEAD;
  for (const line of lines) {
    if (!line.text) continue;
    y = pdf.drawWrapped(line.text, x, y, width, { ...line, lineHeight: 13 });
  }
  pdf.end();
  return y;
}

/**
 * Columns 2–4 of the header grid: rows of label/value cells in columns 2 and 3, and the big amount
 * with its label in column 4. The values of a row line up below its tallest (wrapped) label.
 * Returns the lowest y the grid uses.
 */
function drawMetaGrid(
  pdf: PdfDocumentBuilder,
  top: number,
  rows: Array<[MetaCell | null, MetaCell | null]>,
  amount: { label: string; value: string },
): number {
  const columns = [META_COLUMN_2, META_COLUMN_3];
  const wrapLabel = (text: string, width: number) => wrapPdfLabel(text, width, META_LABEL_SIZE);
  const amountLabel = wrapLabel(amount.label, META_AMOUNT_WIDTH);
  // Where each row starts and how far its labels push its values down.
  const layout: Array<{ top: number; extra: number }> = [];
  let rowTop = top;
  for (const [i, row] of rows.entries()) {
    if (!row[0] && !row[1]) continue;
    const heights = row.map((cell, c) => (cell ? wrapLabel(cell.label, columns[c][1]).length : 1));
    const lines = Math.max(...heights, i === 0 ? amountLabel.length : 1);
    const extra = (lines - 1) * META_LABEL_LEAD;
    layout.push({ top: rowTop, extra });
    rowTop -= 36 + extra;
  }
  let bottom = top;
  for (const [c, [x, width]] of columns.entries()) {
    let r = 0;
    for (const row of rows) {
      if (!row[0] && !row[1]) continue;
      const cell = row[c];
      const { top: y, extra } = layout[r++];
      bottom = Math.min(bottom, y - extra - 28);
      if (!cell) continue;
      pdf.begin("P");
      for (const [j, line] of wrapLabel(cell.label, width).entries()) {
        pdf.drawText(line, x, y - j * META_LABEL_LEAD, {
          fontSize: META_LABEL_SIZE,
          bold: true,
          color: R.accent,
          maxWidth: width,
        });
      }
      pdf.drawText(cell.value, x, y - 14 - extra, {
        fontSize: cell.fontSize ?? 10,
        bold: cell.bold,
        color: INK_RGB,
        maxWidth: width,
      });
      pdf.end();
    }
  }
  const extra = layout[0]?.extra ?? (amountLabel.length - 1) * META_LABEL_LEAD;
  pdf.begin("P");
  for (const [j, line] of amountLabel.entries()) {
    pdf.drawText(line, 564, top - j * META_LABEL_LEAD, {
      fontSize: META_LABEL_SIZE,
      bold: true,
      color: R.accent,
      align: "right",
      maxWidth: META_AMOUNT_WIDTH,
    });
  }
  pdf.drawText(amount.value, 564, top - 22 - extra, {
    fontSize: 20,
    bold: true,
    color: INK_RGB,
    align: "right",
    maxWidth: META_AMOUNT_WIDTH,
  });
  pdf.end();
  return Math.min(bottom, top - 50 - extra);
}

/**
 * The line-item table's columns: the description's left edge and width, and each number column's
 * right edge and width (with a gap between), so a long name wraps and a 999,999,999.99 amount
 * shrinks rather than running into the next column.
 */
const LINE_COLUMNS = {
  description: [48, 270],
  rate: [410, 84],
  qty: [468, 50],
  total: [564, 88],
} as const satisfies Record<string, readonly [number, number]>;

/** Line-item table header; also redrawn at the top of each continuation page. */
function drawLineTableHeader(pdf: PdfDocumentBuilder) {
  const th = { fontSize: 8.5, bold: true, color: R.accent, tag: "TH", attrs: thScope("Column") };
  const right = (key: "rate" | "qty" | "total") => ({
    ...th,
    align: "right" as const,
    maxWidth: LINE_COLUMNS[key][1],
  });
  pdf.tag("TR", () => {
    pdf.drawText(upper("description"), 48, pdf.y, { ...th, maxWidth: LINE_COLUMNS.description[1] });
    pdf.drawText(upper("rate"), LINE_COLUMNS.rate[0], pdf.y, right("rate"));
    pdf.drawText(upper("qty"), LINE_COLUMNS.qty[0], pdf.y, right("qty"));
    pdf.drawText(upper("lineTotal"), LINE_COLUMNS.total[0], pdf.y, right("total"));
  });
  pdf.y -= 8;
  pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
  pdf.y -= 14;
}

/** A headed block of wrapped text (notes, terms, proposal sections) that can flow across pages. */
function drawTextSection(pdf: PdfDocumentBuilder, heading: string, text: string) {
  const lines = wrapPdfText(text, 510, 9);
  pdf.ensureSpace(Math.min(lines.length, 3) * 12 + 24);
  pdf.drawText(heading.toLocaleUpperCase(R.locale), 48, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: R.accent,
    tag: "H2",
  });
  pdf.y -= 13;
  pdf.tag("P", () =>
    pdf.drawParagraph(lines, 48, { fontSize: 9, color: MUTED_RGB, lineHeight: 12 }),
  );
  pdf.y -= 10;
}

/**
 * A proposal section: its rich text (src/shared/rich-text.ts) as headings, paragraphs, list items
 * and images. Inline formatting isn't drawn; images are fitted to the text width (and to a page).
 */
function drawRichTextSection(
  pdf: PdfDocumentBuilder,
  heading: string,
  content: string,
  images: Map<string, PdfImage> | null,
) {
  pdf.ensureSpace(48);
  pdf.drawText(heading.toLocaleUpperCase(R.locale), 48, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: R.accent,
    tag: "H2",
  });
  pdf.y -= 14;
  drawRichTextBody(pdf, content, images);
}

/**
 * Rich text (src/shared/rich-text.ts) as headings, paragraphs, list items and images, tagged as H3,
 * P, L (LI → Lbl + LBody), BlockQuote and Figure.
 */
function drawRichTextBody(
  pdf: PdfDocumentBuilder,
  content: string,
  images: Map<string, PdfImage> | null,
) {
  let inList = false;
  for (const block of richTextBlocks(content)) {
    if (block.kind === "listItem" && !inList) pdf.begin("L");
    else if (block.kind !== "listItem" && inList) pdf.end();
    inList = block.kind === "listItem";
    if (block.kind === "image") {
      const img = images?.get(block.fileId);
      if (!img) {
        // An image the PDF can't draw (a GIF, a WebP, a missing file) is never dropped silently:
        // a note stands in its place, with its alt text.
        const note = block.alt ? `${R.t("imageNotShown")}: ${block.alt}` : R.t("imageNotShown");
        pdf.tag("P", () =>
          pdf.drawParagraph(wrapPdfText(`[${note}]`, 510, 9), 48, {
            fontSize: 9,
            color: MUTED_RGB,
            lineHeight: 12,
          }),
        );
        pdf.y -= 4;
        continue;
      }
      const scale = Math.min(1, 516 / img.width, 420 / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      pdf.ensureSpace(h + 8);
      // An image without alt text is decorative (an artifact), as alt="" is in HTML.
      pdf.drawImage(img, 48, pdf.y - h + 8, w, h, block.alt);
      pdf.y -= h + 14;
      continue;
    }
    if (block.kind === "heading") {
      const lines = wrapPdfText(block.text, 510, 10.5);
      pdf.ensureSpace(lines.length * 14 + 4);
      pdf.tag("H3", () => {
        for (const line of lines) {
          pdf.drawText(line, 48, pdf.y, { fontSize: 10.5, bold: true, color: INK_RGB });
          pdf.y -= 14;
        }
      });
      pdf.y -= 2;
      continue;
    }
    if (block.kind === "listItem") {
      const indent = 48 + block.depth * 14;
      const lines = wrapPdfText(block.text, 510 - (indent - 48) - 14, 9);
      pdf.ensureSpace(12);
      pdf.tag("LI", () => {
        pdf.drawText(block.marker, indent, pdf.y, { fontSize: 9, color: MUTED_RGB, tag: "Lbl" });
        pdf.tag("LBody", () =>
          pdf.drawParagraph(lines, indent + 14, { fontSize: 9, color: MUTED_RGB, lineHeight: 12 }),
        );
      });
      pdf.y -= 2;
      continue;
    }
    const x = block.kind === "quote" ? 60 : 48;
    pdf.tag(block.kind === "quote" ? "BlockQuote" : "P", () =>
      pdf.drawParagraph(wrapPdfText(block.text, 510 - (x - 48), 9), x, {
        fontSize: 9,
        color: MUTED_RGB,
        lineHeight: 12,
      }),
    );
    pdf.y -= 6;
  }
  if (inList) pdf.end();
  pdf.y -= 6;
}

const SCHEDULE_STATUS: Record<InstallmentStatus, DocumentStringKey> = {
  paid: "badgePaid",
  partial: "badgePartial",
  due: "badgeDue",
  overdue: "badgeOverdue",
};

/**
 * An invoice's payment schedule as text lines, one per installment ("1 of 3 · Jan 15, 2027 · $500.00 ·
 * Paid"), in the client's language. Empty without a schedule.
 */
function scheduleTextLines(
  db: DatabaseClient,
  inv: typeof invoices.$inferSelect,
  currency: string,
): string[] {
  const schedule = invoiceSchedule(db, inv);
  if (!schedule) return [];
  const count = schedule.installments.length;
  return schedule.installments.map((i) => {
    const status = R.t(SCHEDULE_STATUS[i.status]);
    const left =
      i.paidMinor > 0 && i.dueMinor > 0
        ? ` (${fmtMoney(formatCurrencyMinor(i.dueMinor, currency), currency)} ${R.t("remaining").toLocaleLowerCase(R.locale)})`
        : "";
    return `${R.t("installment")} ${R.t("installmentOf", { n: i.position, count })} · ${fmtDate(i.dueDate)} · ${fmtMoney(formatCurrencyMinor(i.amountMinor, currency), currency)} · ${status}${left}`;
  });
}

/** Deposit requested on a document (amount, or percent of the total), if any. */
function depositOf(
  raw: Record<string, unknown>,
  total: number,
): { amount: number; percent: number } | null {
  const percent = num(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent);
  let amount = num(raw.depositAmount ?? raw.deposit_amount);
  if (amount <= 0 && percent > 0) amount = Math.round(total * percent) / 100;
  // Never more than the total, as Checkout charges it (shared/deposit.ts).
  amount = Math.min(amount, Math.max(0, total));
  return amount > 0 ? { amount, percent } : null;
}

function depositLabel(d: { percent: number }): string {
  return `${R.t("depositRequested")}${d.percent > 0 ? ` (${d.percent}%)` : ""}`;
}

/** Valid-until date of an estimate, from whichever field the document was saved with. */
function estimateValidUntil(raw: Record<string, unknown>): string {
  const v = raw.dueDate ?? raw.due_date ?? raw.expiryDate ?? raw.expiry_date ?? raw.validUntil;
  return typeof v === "string" ? v : "";
}

/** Proposal sections (array of {title, content}, or the legacy {overview, scope, timeline} object). */
export function proposalSectionsOf(
  raw: Record<string, unknown>,
): Array<{ title: string; content: string; type?: string }> {
  const src = raw.proposalSections ?? raw.proposal_sections;
  if (Array.isArray(src)) {
    return (
      src
        .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        // The type is kept so proposalSectionTitle can translate a default title.
        .map((x) => ({
          title: String(x.title ?? ""),
          content: String(x.content ?? ""),
          type: typeof x.type === "string" ? x.type : undefined,
        }))
        .filter((x) => x.title.trim() || x.content.trim())
    );
  }
  if (src && typeof src === "object") {
    const titles: Record<string, string> = {
      overview: "Overview",
      scope: "Scope",
      timeline: "Timeline",
    };
    return Object.entries(src as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string" && v.trim())
      .map(([k, v]) => ({ title: titles[k] ?? k, content: String(v), type: k }));
  }
  return [];
}

function isProposalRaw(raw: Record<string, unknown>): boolean {
  return raw.documentType === "proposal" || raw.type === "proposal" || Boolean(raw.rich_proposal);
}

function renderInvoicePdfBuffer(
  db: DatabaseClient,
  sourceId: string,
  options: PdfOptions = {},
): Buffer | null {
  const inv = findInvoice(db, sourceId);
  if (!inv) return null;

  const effectiveSourceId = inv.sourceId;
  const sender = withLogo(withDocumentAccent(getSenderInfo(db), inv.rawJson), options);
  const client = inv.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, effectiveSourceId))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all();

  const rawObj = (typeof inv.rawJson === "object" && inv.rawJson ? inv.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = inv.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(inv.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(inv.amount ?? subtotal - discountTotal + taxTotal);
  const paidAmount = num(inv.paidAmount ?? totalAmount - num(inv.outstanding));
  const paidSplit = splitInvoicePayments(paidAmount, totalAmount);
  const outstandingAmount = num(inv.outstanding ?? Math.max(0, totalAmount - paidAmount));

  const clientOrg = inv.organization || client?.organization || "";
  const clientPerson = [inv.firstName || client?.firstName, inv.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(inv, client), R.locale);
  const clientTaxId = clientTaxIdLine(inv, client);

  const pdf = startPdf(sender);
  const docNo = R.t("invoiceNo", { number: inv.invoiceNumber || inv.sourceId });
  drawSenderHeader(pdf, sender, docNo);
  pdf.runningTitle = docNo;

  // Meta grid
  const metaTop = pdf.y;
  const cy = drawMetaParty(pdf, metaTop, upper("billedTo"), [
    { text: clientOrg, fontSize: 10.5, bold: true, color: INK_RGB },
    { text: clientPerson, fontSize: 9.5, color: INK_RGB },
    ...billedToLines.map((text) => ({ text, fontSize: 9.5, color: MUTED_RGB })),
    { text: clientTaxId, fontSize: 9.5, color: MUTED_RGB },
  ]);
  const gridBottom = drawMetaGrid(
    pdf,
    metaTop,
    [
      [
        { label: upper("dateOfIssue"), value: fmtDate(inv.createDate) },
        { label: upper("invoiceNumber"), value: inv.invoiceNumber || inv.sourceId, bold: true },
      ],
      [
        { label: upper("dueDate"), value: fmtDate(inv.dueDate || inv.createDate) },
        inv.poNumber ? { label: upper("poNumber"), value: inv.poNumber } : null,
      ],
      [
        paymentTermsText(inv)
          ? { label: upper("paymentTermsLabel"), value: paymentTermsText(inv)! }
          : null,
        null,
      ],
    ],
    {
      label: `${upper("amountDue")} (${currency})`,
      value: pdfMoney(outstandingAmount, currency),
    },
  );

  pdf.y = Math.min(cy, gridBottom) - 10;

  // Accent divider bar
  pdf.drawRect(48, pdf.y, 516, 2.5, R.accent);
  pdf.y -= 18;

  // Table header
  pdf.begin("Table");
  drawLineTableHeader(pdf);
  pdf.tableHeader = drawLineTableHeader;

  // Line items
  for (const line of lines) {
    const [descX, descWidth] = LINE_COLUMNS.description;
    const nameLines = line.name ? wrapPdfText(line.name, descWidth, 10, true) : [];
    const descLines = wrapPdfText(line.description || "", descWidth, 9.5);
    const rowHeight =
      (nameLines.length ? nameLines.length * 13 + 1 : 0) + descLines.length * 12 + 10;
    pdf.ensureSpace(rowHeight + 20);

    const rowTop = pdf.y;
    pdf.begin("TR");
    pdf.tag("TD", () => {
      for (const nl of nameLines) {
        pdf.drawText(nl, descX, pdf.y, {
          fontSize: 10,
          bold: true,
          color: INK_RGB,
          maxWidth: descWidth,
        });
        pdf.y -= 13;
      }
      for (const dl of descLines) {
        if (dl) {
          pdf.drawText(dl, descX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, maxWidth: descWidth });
          pdf.y -= 12;
        }
      }
    });

    pdf.drawText(pdfRate(line.unitCost, currency), LINE_COLUMNS.rate[0], rowTop, {
      fontSize: 9.5,
      color: INK_RGB,
      align: "right",
      maxWidth: LINE_COLUMNS.rate[1],
      tag: "TD",
    });
    pdf.drawText(String(line.qty), LINE_COLUMNS.qty[0], rowTop, {
      fontSize: 9.5,
      color: INK_RGB,
      align: "right",
      maxWidth: LINE_COLUMNS.qty[1],
      tag: "TD",
    });
    pdf.drawText(pdfMoney(line.amount, currency), LINE_COLUMNS.total[0], rowTop, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      maxWidth: LINE_COLUMNS.total[1],
      tag: "TD",
    });
    pdf.end();

    pdf.y -= 4;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.5, BORDER_RGB);
    pdf.y -= 14;
  }
  pdf.tableHeader = null;
  pdf.end();

  // Totals block
  pdf.ensureSpace(130);
  pdf.y -= 4;
  const labelX = 450;
  const valX = 564;
  pdf.begin("Table");

  pdf.begin("TR");
  pdf.drawText(R.t("subtotal"), labelX, pdf.y, {
    fontSize: 9.5,
    color: MUTED_RGB,
    align: "right",
    tag: "TH",
    attrs: ROW_HEADER,
  });
  pdf.drawText(pdfMoney(subtotal, currency), valX, pdf.y, {
    fontSize: 9.5,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TD",
  });
  pdf.end();
  pdf.y -= 15;

  if (discountTotal > 0) {
    pdf.begin("TR");
    pdf.drawText(discountLabel(R.t, inv.discountValue), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(`-${pdfMoney(discountTotal, currency)}`, valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 15;
  }

  for (const tax of taxTotal > 0 ? taxGroups(lines, currency, sender.taxNumbers) : []) {
    pdf.begin("TR");
    pdf.drawText(tax.label, labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(pdfMoney(tax.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 15;
  }

  pdf.drawLine(320, pdf.y + 8, 564, pdf.y + 8, 0.75, BORDER_RGB);
  pdf.begin("TR");
  pdf.drawText(R.t("total"), labelX, pdf.y - 4, {
    fontSize: 10,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TH",
    attrs: ROW_HEADER,
  });
  pdf.drawText(pdfMoney(totalAmount, currency), valX, pdf.y - 4, {
    fontSize: 10,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TD",
  });
  pdf.end();
  pdf.y -= 19;

  const invDeposit = depositOf(rawObj, totalAmount);
  if (invDeposit) {
    pdf.begin("TR");
    pdf.drawText(depositLabel(invDeposit), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(pdfMoney(invDeposit.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 15;
  }

  pdf.begin("TR");
  pdf.drawText(R.t("amountPaid"), labelX, pdf.y, {
    fontSize: 9.5,
    color: MUTED_RGB,
    align: "right",
    tag: "TH",
    attrs: ROW_HEADER,
  });
  pdf.drawText(pdfMoney(paidSplit.applied, currency), valX, pdf.y, {
    fontSize: 9.5,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TD",
  });
  pdf.end();
  pdf.y -= 12;
  // Paid above the total became the client's credit (FreshBooks shows the total as paid).
  if (paidSplit.overpaid > 0) {
    pdf.y -= 3;
    pdf.begin("TR");
    pdf.drawText(R.t("overpaid"), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(pdfMoney(paidSplit.overpaid, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 12;
  }

  // Amount Due row with top rule + double underline
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.y -= 15;
  pdf.begin("TR");
  pdf.drawText(`${R.t("amountDue")} (${currency})`, labelX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TH",
    attrs: ROW_HEADER,
  });
  pdf.drawText(pdfMoney(outstandingAmount, currency), valX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TD",
  });
  pdf.end();
  pdf.y -= 6;
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.drawLine(320, pdf.y - 2.5, 564, pdf.y - 2.5, 1.0, INK_RGB);
  pdf.y -= 24;
  pdf.end();

  // Payment schedule, then Notes & Terms
  const scheduleRows = scheduleTextLines(db, inv, currency);
  if (scheduleRows.length) drawTextSection(pdf, R.t("paymentSchedule"), scheduleRows.join("\n"));
  if (inv.notes) drawTextSection(pdf, R.t("notes"), inv.notes);
  if (inv.terms) drawTextSection(pdf, R.t("terms"), inv.terms);

  return pdf.toBuffer();
}

function renderEstimatePdfBuffer(
  db: DatabaseClient,
  sourceId: string,
  options: PdfOptions = {},
): Buffer | null {
  const est = findEstimate(db, sourceId);
  if (!est) return null;

  const effectiveSourceId = est.sourceId;
  const sender = withLogo(withDocumentAccent(getSenderInfo(db), est.rawJson), options);
  const client = est.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, est.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(estimateLines)
    .where(eq(estimateLines.estimateSourceId, effectiveSourceId))
    .orderBy(asc(estimateLines.position), asc(estimateLines.id))
    .all();

  const rawObj = (typeof est.rawJson === "object" && est.rawJson ? est.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = est.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(est.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(est.amount ?? subtotal - discountTotal + taxTotal);

  const clientOrg = est.organization || client?.organization || "";
  const clientPerson = [est.firstName || client?.firstName, est.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(est, client), R.locale);

  const isProposal = isProposalRaw(rawObj);
  const docNo = R.t(isProposal ? "proposalNo" : "estimateNo", {
    number: est.estimateNumber || est.sourceId,
  });
  const numberLabel = R.t(isProposal ? "proposalNumber" : "estimateNumber");
  const totalLabel = R.t(isProposal ? "proposalTotal" : "estimateTotal");
  const validUntil = estimateValidUntil(rawObj);
  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, docNo);
  pdf.runningTitle = docNo;

  const metaTop = pdf.y;
  const cy = drawMetaParty(pdf, metaTop, upper("preparedFor"), [
    { text: clientOrg, fontSize: 10.5, bold: true, color: INK_RGB },
    { text: clientPerson, fontSize: 9.5, color: INK_RGB },
    ...billedToLines.map((text) => ({ text, fontSize: 9.5, color: MUTED_RGB })),
    { text: clientTaxIdLine(est, client), fontSize: 9.5, color: MUTED_RGB },
  ]);
  const gridBottom = drawMetaGrid(
    pdf,
    metaTop,
    [
      [
        { label: upper("dateOfIssue"), value: fmtDate(est.createDate) },
        {
          label: numberLabel.toLocaleUpperCase(R.locale),
          value: est.estimateNumber || est.sourceId,
          bold: true,
        },
      ],
      [validUntil ? { label: upper("validUntil"), value: fmtDate(validUntil) } : null, null],
    ],
    {
      label: `${totalLabel.toLocaleUpperCase(R.locale)} (${currency})`,
      value: pdfMoney(totalAmount, currency),
    },
  );

  pdf.y = Math.min(cy, gridBottom) - 10;
  pdf.drawRect(48, pdf.y, 516, 2.5, R.accent);
  pdf.y -= 18;

  for (const section of proposalSectionsOf(rawObj)) {
    drawRichTextSection(
      pdf,
      proposalSectionTitle(section, R.t),
      section.content,
      options.proposalImages ?? null,
    );
  }

  pdf.begin("Table");
  drawLineTableHeader(pdf);
  pdf.tableHeader = drawLineTableHeader;

  for (const line of lines) {
    const [descX, descWidth] = LINE_COLUMNS.description;
    const nameLines = line.name ? wrapPdfText(line.name, descWidth, 10, true) : [];
    const descLines = wrapPdfText(line.description || "", descWidth, 9.5);
    const rowHeight =
      (nameLines.length ? nameLines.length * 13 + 1 : 0) + descLines.length * 12 + 10;
    pdf.ensureSpace(rowHeight + 20);

    const rowTop = pdf.y;
    pdf.begin("TR");
    pdf.tag("TD", () => {
      for (const nl of nameLines) {
        pdf.drawText(nl, descX, pdf.y, {
          fontSize: 10,
          bold: true,
          color: INK_RGB,
          maxWidth: descWidth,
        });
        pdf.y -= 13;
      }
      for (const dl of descLines) {
        if (dl) {
          pdf.drawText(dl, descX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, maxWidth: descWidth });
          pdf.y -= 12;
        }
      }
    });

    pdf.drawText(pdfRate(line.unitCost, currency), LINE_COLUMNS.rate[0], rowTop, {
      fontSize: 9.5,
      color: INK_RGB,
      align: "right",
      maxWidth: LINE_COLUMNS.rate[1],
      tag: "TD",
    });
    pdf.drawText(String(line.qty), LINE_COLUMNS.qty[0], rowTop, {
      fontSize: 9.5,
      color: INK_RGB,
      align: "right",
      maxWidth: LINE_COLUMNS.qty[1],
      tag: "TD",
    });
    pdf.drawText(pdfMoney(line.amount, currency), LINE_COLUMNS.total[0], rowTop, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      maxWidth: LINE_COLUMNS.total[1],
      tag: "TD",
    });
    pdf.end();

    pdf.y -= 4;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.5, BORDER_RGB);
    pdf.y -= 14;
  }
  pdf.tableHeader = null;
  pdf.end();

  pdf.ensureSpace(100);
  const labelX = 450;
  const valX = 564;
  pdf.begin("Table");

  pdf.begin("TR");
  pdf.drawText(R.t("subtotal"), labelX, pdf.y, {
    fontSize: 9.5,
    color: MUTED_RGB,
    align: "right",
    tag: "TH",
    attrs: ROW_HEADER,
  });
  pdf.drawText(pdfMoney(subtotal, currency), valX, pdf.y, {
    fontSize: 9.5,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TD",
  });
  pdf.end();
  pdf.y -= 15;

  if (discountTotal > 0) {
    pdf.begin("TR");
    pdf.drawText(discountLabel(R.t, est.discountValue), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(`-${pdfMoney(discountTotal, currency)}`, valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 15;
  }

  for (const tax of taxTotal > 0 ? taxGroups(lines, currency, sender.taxNumbers) : []) {
    pdf.begin("TR");
    pdf.drawText(tax.label, labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(pdfMoney(tax.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 15;
  }

  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.y -= 15;
  pdf.begin("TR");
  pdf.drawText(`${totalLabel} (${currency})`, labelX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TH",
    attrs: ROW_HEADER,
  });
  pdf.drawText(pdfMoney(totalAmount, currency), valX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
    tag: "TD",
  });
  pdf.end();
  pdf.y -= 6;
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.drawLine(320, pdf.y - 2.5, 564, pdf.y - 2.5, 1.0, INK_RGB);
  pdf.y -= 24;

  const estDeposit = depositOf(rawObj, totalAmount);
  if (estDeposit) {
    pdf.begin("TR");
    pdf.drawText(depositLabel(estDeposit), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(pdfMoney(estDeposit.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 24;
  }
  pdf.end();

  if (est.notes) drawTextSection(pdf, R.t("notes"), est.notes);
  if (est.terms) drawTextSection(pdf, R.t("terms"), est.terms);

  return pdf.toBuffer();
}

function renderClientStatementPdfBuffer(
  db: DatabaseClient,
  clientSourceId: string,
  opts?: { start?: string; end?: string },
  options: PdfOptions = {},
): Buffer | null {
  const client = findClient(db, clientSourceId);
  if (!client) return null;

  const effectiveClientId = client.sourceId;
  const sender = withLogo(getSenderInfo(db), options);
  applyClientLanguage(sender, client);
  const currency = client.currencyCode || sender.currency;

  const [st, ...others] = loadClientStatements(db, effectiveClientId, currency, opts);
  const L = statementLabelsFor(R.t);
  // Minor units of the statement's currency: cents, or fils for KWD (#481).
  const fromMinorNum = (m: number, cur: string) => Number(formatCurrencyMinor(m, cur));
  const totalInvoiced = fromMinorNum(st.invoicedMinor, st.currency);
  const totalPaid = fromMinorNum(st.paidMinor, st.currency);
  const balanceDue = fromMinorNum(st.closingMinor, st.currency);
  const periodText = statementPeriodText(st);
  const clientName =
    client.organization ||
    [client.firstName, client.lastName].filter(Boolean).join(" ") ||
    client.sourceId;

  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, R.t("statementOfAccount"));
  pdf.runningTitle = R.t("statementOfAccount");

  const metaTop = pdf.y;
  const cy = drawMetaParty(pdf, metaTop, upper("statementFor"), [
    { text: clientName, fontSize: 10.5, bold: true, color: INK_RGB },
    ...addressLines(clientAddress(client), R.locale).map((text) => ({
      text,
      fontSize: 9.5,
      color: MUTED_RGB,
    })),
  ]);
  const gridBottom = drawMetaGrid(
    pdf,
    metaTop,
    [
      [
        { label: upper("statementDate"), value: fmtDate(todayISO(sender.timezone)) },
        { label: upper("totalInvoiced"), value: pdfMoney(totalInvoiced, currency) },
      ],
      [
        periodText ? { label: upper("period"), value: periodText, fontSize: 9 } : null,
        { label: upper("totalPaid"), value: pdfMoney(totalPaid, currency) },
      ],
    ],
    { label: `${upper("balanceDue")} (${currency})`, value: pdfMoney(balanceDue, currency) },
  );

  pdf.y = Math.min(cy - 10, gridBottom - 4);
  pdf.drawRect(48, pdf.y, 516, 2.5, R.accent);
  pdf.y -= 18;

  // One currency's rows and balance: the client's own currency, then each other one.
  const drawSection = (x: ClientStatement) => {
    const th = {
      fontSize: 8.5,
      bold: true,
      color: R.accent,
      tag: "TH",
      attrs: thScope("Column"),
    };
    // Each column's edge (left for date and document, right for the amounts) and width, 8pt apart.
    const col = {
      date: [48, 64],
      document: [118, 202],
      amount: [410, 82],
      payment: [485, 67],
      balance: [564, 71],
    } as const;
    pdf.begin("Table");
    pdf.tag("TR", () => {
      pdf.drawText(upper("date"), col.date[0], pdf.y, { ...th, maxWidth: col.date[1] });
      pdf.drawText(upper("document"), col.document[0], pdf.y, {
        ...th,
        maxWidth: col.document[1],
      });
      for (const key of ["amount", "payment", "balance"] as const) {
        pdf.drawText(upper(key), col[key][0], pdf.y, {
          ...th,
          align: "right",
          maxWidth: col[key][1],
        });
      }
    });
    pdf.y -= 8;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
    pdf.y -= 14;

    const drawRow = (
      date: string,
      label: string,
      charge: string,
      credit: string,
      balance: number,
    ) => {
      pdf.ensureSpace(26);
      pdf.tag("TR", () => {
        pdf.drawText(date, col.date[0], pdf.y, {
          fontSize: 9,
          color: MUTED_RGB,
          maxWidth: col.date[1],
          tag: "TD",
        });
        pdf.drawText(label.slice(0, 40), col.document[0], pdf.y, {
          fontSize: 9.5,
          bold: true,
          color: INK_RGB,
          maxWidth: col.document[1],
          tag: "TD",
        });
        pdf.drawText(charge, col.amount[0], pdf.y, {
          fontSize: 9,
          color: INK_RGB,
          align: "right",
          maxWidth: col.amount[1],
          tag: "TD",
        });
        pdf.drawText(credit, col.payment[0], pdf.y, {
          fontSize: 9,
          color: INK_RGB,
          align: "right",
          maxWidth: col.payment[1],
          tag: "TD",
        });
        pdf.drawText(pdfMoney(balance, x.currency), col.balance[0], pdf.y, {
          fontSize: 9.5,
          bold: true,
          color: INK_RGB,
          align: "right",
          maxWidth: col.balance[1],
          tag: "TD",
        });
      });
      pdf.y -= 6;
      pdf.drawLine(48, pdf.y, 564, pdf.y, 0.5, BORDER_RGB);
      pdf.y -= 13;
    };
    if (x.start) {
      drawRow(
        fmtDate(x.start),
        R.t("openingBalance"),
        "",
        "",
        fromMinorNum(x.openingMinor, x.currency),
      );
    }
    if (x.rows.length === 0) {
      pdf.ensureSpace(26);
      pdf.tag("TR", () =>
        pdf.drawText(R.t("noActivity"), 48, pdf.y, {
          fontSize: 9.5,
          color: MUTED_RGB,
          tag: "TD",
          attrs: "<< /O /Table /ColSpan 5 >>",
        }),
      );
      pdf.y -= 19;
    }
    for (const r of x.rows) {
      drawRow(
        fmtDate(r.date),
        statementRowLabel(r, L),
        r.chargeMinor > 0 ? pdfMoney(fromMinorNum(r.chargeMinor, x.currency), x.currency) : "-",
        r.creditMinor > 0
          ? pdfMoney(fromMinorNum(r.creditMinor, x.currency), x.currency)
          : r.infoMinor > 0
            ? `(${pdfMoney(fromMinorNum(r.infoMinor, x.currency), x.currency)})`
            : "-",
        fromMinorNum(r.balanceMinor, x.currency),
      );
    }

    pdf.end();

    pdf.ensureSpace(80);
    pdf.y -= 6;
    const labelX = 450;
    const valX = 564;
    pdf.begin("Table");
    pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
    pdf.y -= 15;
    pdf.begin("TR");
    pdf.drawText(`${R.t("balanceDue")} (${x.currency})`, labelX, pdf.y, {
      fontSize: 11,
      bold: true,
      color: INK_RGB,
      align: "right",
      maxWidth: labelX - 48,
      tag: "TH",
      attrs: ROW_HEADER,
    });
    pdf.drawText(pdfMoney(fromMinorNum(x.closingMinor, x.currency), x.currency), valX, pdf.y, {
      fontSize: 11,
      bold: true,
      color: INK_RGB,
      align: "right",
      maxWidth: valX - labelX - 8,
      tag: "TD",
    });
    pdf.end();
    pdf.y -= 6;
    pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
    pdf.drawLine(320, pdf.y - 2.5, 564, pdf.y - 2.5, 1.0, INK_RGB);
    pdf.y -= 24;
    pdf.end();
  };
  drawSection(st);
  for (const o of others) {
    pdf.ensureSpace(120);
    pdf.drawText(
      `${R.t("statementOfAccount")} (${o.currency}): ${R.t("balanceDue")} ${pdfMoney(fromMinorNum(o.closingMinor, o.currency), o.currency)}`,
      48,
      pdf.y,
      { fontSize: 11, bold: true, color: INK_RGB, tag: "H2" },
    );
    pdf.y -= 20;
    drawSection(o);
  }

  if (sender.taxNumber) {
    pdf.tag("P", () => {
      pdf.drawText(upper("taxRegistration"), 48, pdf.y, {
        fontSize: 8.5,
        bold: true,
        color: R.accent,
      });
      pdf.y -= 13;
      pdf.drawText(`${sender.taxName || R.t("tax")} # ${sender.taxNumber}`, 48, pdf.y, {
        fontSize: 9,
        color: MUTED_RGB,
      });
    });
  }

  return pdf.toBuffer();
}

/** The invoice (or credit note) as a binary PDF, or null when there is no such invoice. */
export const generateInvoicePdfBuffer = withPdfFonts(renderInvoicePdfBuffer);
/** The estimate (or proposal) as a binary PDF, or null when there is no such estimate. */
export const generateEstimatePdfBuffer = withPdfFonts(renderEstimatePdfBuffer);
/** The client's statement of account as a binary PDF, or null when there is no such client. */
export const generateClientStatementPdfBuffer = withPdfFonts(renderClientStatementPdfBuffer);

// ---------------------------------------------------------------------------
// Agreements (#361): the agreement, its signatures and an audit trail page
// ---------------------------------------------------------------------------

export type AgreementPdfSignature = {
  name: string;
  email?: string | null;
  /** When they signed (ISO), or null when they haven't. */
  signedAt: string | null;
  type: "typed" | "drawn" | null;
  text: string | null;
  /** The drawn signature, decoded (parsePng). */
  image: PdfImage | null;
};

export type AgreementPdfInput = {
  sourceId: string;
  number: string;
  title: string;
  /** The frozen, sanitised HTML every signer saw. */
  contentHtml: string;
  /** SHA-256 of the content (agreementHashInput), hex. */
  contentHash: string | null;
  /** The document language (the client's). */
  language: string | null;
  clientName: string | null;
  effectiveDate: string | null;
  signers: AgreementPdfSignature[];
  countersign: AgreementPdfSignature | null;
  /** The audit trail, oldest first. Times are ISO (UTC). */
  events: Array<{ at: string; text: string; details: string }>;
  /** The PNG and JPEG images the text shows, decoded, by file id (#409). */
  images?: Map<string, PdfImage> | null;
};

/** A date as the agreement text writes it ("January 1, 2027", "1 janvier 2027"), in the document's locale. */
function fmtLongDate(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!m) return dateStr;
  try {
    return new Intl.DateTimeFormat(R.locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
  } catch {
    return dateStr.slice(0, 10);
  }
}

/** An ISO time as "YYYY-MM-DD HH:MM:SS" in UTC, for the audit trail. */
function utcStamp(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 19).replace("T", " ");
}

function renderAgreementPdfBuffer(
  db: DatabaseClient,
  input: AgreementPdfInput,
  options: PdfOptions = {},
): Buffer | null {
  const sender = withLogo(getSenderInfo(db), options);
  applyClientLanguage(sender, { language: input.language });
  const at = agreementTranslator(input.language);
  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, at("agreement"));
  pdf.runningTitle = at("agreementNo", { number: input.number });
  pdf.title = `${input.title} — ${pdf.runningTitle}`;

  pdf.tag("H2", () => {
    for (const line of wrapPdfText(input.title, 516, 16)) {
      pdf.ensureSpace(20);
      pdf.drawText(line, 48, pdf.y, { fontSize: 16, bold: true, color: INK_RGB });
      pdf.y -= 20;
    }
  });
  const facts = [
    at("agreementNo", { number: input.number }),
    input.clientName ? at("labelValue", { label: at("preparedFor"), value: input.clientName }) : "",
    input.effectiveDate
      ? at("labelValue", { label: at("effectiveDate"), value: fmtLongDate(input.effectiveDate) })
      : "",
  ].filter(Boolean);
  for (const fact of facts) {
    pdf.y = pdf.drawWrapped(fact, 48, pdf.y, 516, {
      fontSize: 9.5,
      lineHeight: 13,
      color: MUTED_RGB,
    });
  }
  pdf.y -= 4;
  pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
  pdf.y -= 18;

  drawRichTextBody(pdf, input.contentHtml, input.images ?? null);

  // Signatures: each signer, then the business's countersignature.
  pdf.y -= 8;
  pdf.ensureSpace(110);
  pdf.drawText(at("signatures").toLocaleUpperCase(R.locale), 48, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: R.accent,
    tag: "H2",
  });
  pdf.y -= 18;
  const blocks = [
    ...input.signers.map((s) => ({ s, label: "" })),
    ...(input.countersign
      ? [{ s: input.countersign, label: at("countersignedBy", { business: sender.companyName }) }]
      : []),
  ];
  for (const { s, label } of blocks) {
    pdf.ensureSpace(96);
    pdf.begin("Div");
    const top = pdf.y;
    if (label) {
      pdf.drawText(label, 48, top, { fontSize: 8.5, color: MUTED_RGB });
      pdf.y -= 12;
    }
    const lineY = pdf.y - 46;
    if (s.signedAt && s.type === "drawn" && s.image) {
      const scale = Math.min(220 / s.image.width, 44 / s.image.height);
      pdf.drawImage(
        s.image,
        48,
        lineY + 2,
        s.image.width * scale,
        s.image.height * scale,
        `${s.name}: ${at("signedOn", { date: `${utcStamp(s.signedAt)} UTC` })}`,
      );
    } else if (s.signedAt && s.text) {
      pdf.drawText(s.text, 52, lineY + 8, { fontSize: 18, color: INK_RGB, maxWidth: 260 });
    }
    pdf.drawLine(48, lineY, 300, lineY, 0.75, INK_RGB);
    pdf.y = lineY - 13;
    pdf.y = pdf.drawWrapped(s.name, 48, pdf.y, 516, {
      fontSize: 10,
      lineHeight: 12,
      bold: true,
      color: INK_RGB,
    });
    const meta = [
      s.email ?? "",
      s.signedAt ? at("signedOn", { date: `${utcStamp(s.signedAt)} UTC` }) : at("notSigned"),
    ].filter(Boolean);
    pdf.y = pdf.drawWrapped(meta.join("  ·  "), 48, pdf.y, 516, {
      fontSize: 8.5,
      lineHeight: 11,
      color: MUTED_RGB,
    });
    pdf.y -= 15;
    pdf.end();
  }

  // The audit trail, on its own page.
  pdf.newPage();
  pdf.drawText(at("auditTrail").toLocaleUpperCase(R.locale), 48, pdf.y, {
    fontSize: 11,
    bold: true,
    color: R.accent,
    tag: "H2",
  });
  pdf.y -= 20;
  const kv = (k: string, v: string) =>
    pdf.tag("P", () => {
      // The key wraps in its own column (48–156) when a translation is long.
      const keyBottom = pdf.drawWrapped(k, 48, pdf.y, 108, {
        fontSize: 9,
        lineHeight: 12,
        bold: true,
        color: INK_RGB,
      });
      for (const line of wrapPdfText(v, 400, 9)) {
        pdf.drawText(line, 164, pdf.y, { fontSize: 9, color: INK_RGB, maxWidth: 400 });
        pdf.y -= 12;
      }
      pdf.y = Math.min(pdf.y, keyBottom);
    });
  kv(at("agreement"), `${input.number} · ${input.title}`);
  kv(at("agreementId"), input.sourceId);
  kv(at("documentHash"), input.contentHash ?? "—");
  pdf.y -= 2;
  pdf.tag("P", () =>
    pdf.drawParagraph(wrapPdfText(`${at("hashNote")} ${at("timesUtc")}`, 516, 8.5), 48, {
      fontSize: 8.5,
      color: MUTED_RGB,
      lineHeight: 11,
    }),
  );
  pdf.y -= 10;
  const header = () => {
    const th = { fontSize: 8, bold: true, color: R.accent, tag: "TH", attrs: thScope("Column") };
    pdf.tag("TR", () => {
      pdf.drawText(at("colTime").toLocaleUpperCase(R.locale), 48, pdf.y, th);
      pdf.drawText(at("colEvent").toLocaleUpperCase(R.locale), 150, pdf.y, th);
      pdf.drawText(at("colDetails").toLocaleUpperCase(R.locale), 340, pdf.y, th);
    });
    pdf.y -= 7;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
    pdf.y -= 12;
  };
  pdf.begin("Table");
  header();
  pdf.tableHeader = header;
  for (const ev of input.events) {
    const what = wrapPdfText(ev.text, 180, 8.5);
    const details = wrapPdfText(ev.details, 224, 8);
    const rows = Math.max(what.length, details.length, 1);
    pdf.ensureSpace(rows * 11 + 4);
    const y = pdf.y;
    pdf.tag("TR", () => {
      pdf.drawText(utcStamp(ev.at), 48, y, { fontSize: 8.5, color: INK_RGB, tag: "TD" });
      pdf.tag("TD", () =>
        what.forEach((line, i) =>
          pdf.drawText(line, 150, y - i * 11, { fontSize: 8.5, color: INK_RGB }),
        ),
      );
      pdf.tag("TD", () =>
        details.forEach((line, i) =>
          pdf.drawText(line, 340, y - i * 11, { fontSize: 8, color: MUTED_RGB }),
        ),
      );
    });
    pdf.y = y - rows * 11 - 5;
  }
  pdf.tableHeader = null;
  pdf.end();
  return pdf.toBuffer();
}

/** The agreement as a PDF: its text, the signatures and an audit trail page. */
export const generateAgreementPdfBuffer = withPdfFonts(renderAgreementPdfBuffer);
