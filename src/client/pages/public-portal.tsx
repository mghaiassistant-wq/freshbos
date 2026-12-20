// Client-facing pages: shared invoice and estimate links, and checkout links.
// These pages are public. They only call the public endpoints (by unguessable token or slug), never
// the authenticated /api/resources/* APIs, never collect card data, and never record payments
// themselves: online payment goes through a hosted Stripe Checkout redirect created by the server.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  currencyMinor,
  formatCurrencyMinor,
  moneyDecimals,
  moneyFractionDigits,
  moneyText,
  normalizeMoney,
} from "../../shared/money";
import {
  cardAmountProblem,
  chargeStepMinor,
  MAX_TIP,
  splitCardStep,
  stripeCardCharge,
} from "../../shared/gateway-amounts";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { Download, FileText, Image as ImageIcon, Paperclip } from "lucide-react";
import { usePageTitle } from "../lib/page-title";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { todayISO } from "../../shared/business";
import { checkoutLinkTotalsMinor, checkoutMinorNumber } from "../../shared/checkout-link-pricing";
import { documentTranslator } from "../../shared/document-i18n";
import type { DocumentLocale, Translate } from "../../shared/document-i18n";
import { DocumentStatusBanner, PaperDocumentSheet, CompanyLogo } from "../components/kit";
import type {
  PaperCompanyInfo,
  PaperDocumentData,
  PaperScheduleRow,
} from "../components/kit/PaperDocument";
import { Loading } from "../components/ui";
import { formatDate, formatFileSize, money } from "../lib/format";
import { ClientComments } from "./documents/client-comments";
import {
  clientPayError,
  PublicFetchError,
  businessTaxNumbers,
  businessToCompany,
  clientPortalHref,
  documentClient,
  documentLines,
  isProposalDocument,
  isRecord,
  num,
  parseMaybeJson,
  proposalSections,
  publicGet,
  publicPost,
  str,
} from "./documents/portal-data";
import type { Raw } from "./documents/portal-data";
import { documentDeposit, documentStyle } from "./documents/line-taxes";
import { payWithSavedMethod, savedMethodName, useSavedMethod } from "./documents/saved-method-pay";
import { storedDocumentTotals } from "./documents/totals";
import { DecimalInput } from "../components/decimal-input";

/** Subtotal, discount, taxes and total for PaperDocumentSheet from the stored line rows and document. */
function storedSheetTotals(lines: unknown, doc: Raw, business?: unknown) {
  const rows = Array.isArray(lines) ? (lines as Raw[]) : [];
  const t = storedDocumentTotals(
    rows,
    { discountTotal: doc.discountTotal, amount: doc.amount },
    businessTaxNumbers(business),
  );
  const discountPercent = num(doc.discountValue);
  // No stored line rows (older imports): let the sheet work the lines out, but keep the stored total.
  if (rows.length === 0) return { discountAmount: t.discountAmount, total: t.total };
  return {
    subtotal: t.subtotal,
    discountAmount: t.discountAmount,
    discountPercent: discountPercent > 0 ? discountPercent : undefined,
    taxes: t.taxes,
    total: t.total,
  };
}

// ============================ Shared layout ============================

function PortalFooter({ t }: { t?: Translate }) {
  const onClientPortal =
    typeof window !== "undefined" &&
    (window.location.pathname === "/portal" || window.location.pathname.startsWith("/portal/"));
  return (
    <footer
      style={{
        textAlign: "center",
        fontSize: 12,
        color: "var(--text-faint)",
        padding: "28px 0 36px",
      }}
    >
      {onClientPortal ? null : (
        <>
          <a href={clientPortalHref()} style={{ color: "inherit" }}>
            {t ? t("signInToSeeAll") : "Sign in to see all your documents"}
          </a>{" "}
          ·{" "}
        </>
      )}
      {t ? t("poweredBy", { name: APP_NAME }) : `Powered by ${APP_NAME}`} ·{" "}
      <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer" style={{ color: "inherit" }}>
        {t ? t("feedback") : "Feedback"}
      </a>
    </footer>
  );
}

export function PortalShell({
  company,
  actions,
  children,
  title,
  t,
  ownHeading = false,
}: {
  /** The client's language, for the footer. */
  t?: Translate;
  /** The page draws its own visible <h1>, so the shell leaves out its hidden one. */
  ownHeading?: boolean;
  company?: PaperCompanyInfo;
  actions?: ReactNode;
  children: ReactNode;
  /** Tab title, e.g. "Invoice 0042 from Acme Inc.". */
  title?: string;
}) {
  usePageTitle(title);
  return (
    <div style={{ minHeight: "100vh", background: "var(--surface-muted)" }}>
      <header
        className="no-print"
        style={{
          background: "var(--surface)",
          borderBottom: "1px solid var(--border)",
          padding: "12px 24px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
          {company?.logoUrl ? (
            <img
              src={company.logoUrl}
              alt={company.name}
              style={{ maxHeight: 36, maxWidth: 140, objectFit: "contain" }}
            />
          ) : null}
          <strong style={{ fontSize: 16, color: "var(--text)" }}>{company?.name}</strong>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{actions}</div>
      </header>
      <main style={{ maxWidth: 920, margin: "0 auto", padding: "24px 16px 0" }}>
        {title && !ownHeading ? <h1 className="sr-only">{title}</h1> : null}
        {children}
      </main>
      <PortalFooter t={t} />
    </div>
  );
}

function PortalMessage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <PortalShell>
      <div
        className="card pad"
        style={{ textAlign: "center", padding: "48px 32px", maxWidth: 560, margin: "48px auto" }}
      >
        <h1 style={{ marginTop: 0, fontSize: 24, color: "var(--text)" }}>{title}</h1>
        {children ? (
          <div className="muted" style={{ maxWidth: 440, margin: "8px auto 0" }}>
            {children}
          </div>
        ) : null}
      </div>
    </PortalShell>
  );
}

function errorTitle(err: unknown, what: string): string {
  if (err instanceof PublicFetchError && (err.status === 404 || err.status === 410))
    return `${what} not found`;
  return `We couldn't load this ${what.toLowerCase()}`;
}

function contactLine(company: PaperCompanyInfo, t: Translate): ReactNode {
  const name = company.name || t("theSender");
  if (!company.email && !company.phone) return t("contactSender", { name });
  return (
    <>
      {t("contactSenderAt", { name })}{" "}
      {company.email ? <a href={`mailto:${company.email}`}>{company.email}</a> : null}
      {company.email && company.phone ? " · " : ""}
      {company.phone ?? ""}
    </>
  );
}

/** The client's language and locale, sent by the server with the document. */
function portalLocale(payload: { documentLocale?: DocumentLocale } | undefined) {
  const documentLocale = payload?.documentLocale;
  const locale = documentLocale?.locale;
  return {
    documentLocale,
    t: documentTranslator(documentLocale?.language, documentLocale),
    fmtMoney: (v: number, currency?: string) => money(v, currency, locale),
    fmtDate: (v: string) => formatDate(v, locale),
  };
}

function useToken(param: "invoiceId" | "estimateId" | "slug"): string {
  const params = useParams({ strict: false }) as Record<string, string | undefined>;
  return params[param] ?? "";
}

function searchParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

// ============================ Invoice portal ============================

type PublicInvoicePayload = {
  invoice?: Raw;
  lines?: unknown[];
  client?: unknown;
  payments?: Raw[];
  business?: Raw;
  /** Payment instructions configured by the business (shown when online payment isn't available). */
  paymentInstructions?: string;
  /** False when the server knows online payment isn't configured. */
  checkoutEnabled?: boolean;
  /** A finished Stripe Checkout whose payment isn't recorded yet. */
  checkoutPending?: boolean;
  /** The gateways the client can pay with (Stripe: card or bank; PayPal). */
  onlinePayment?: {
    available?: boolean;
    providers?: Array<"stripe" | "paypal">;
    /** Why card payment isn't offered: the Stripe account can't charge this currency (#461). */
    cardUnavailable?: { code: "currency_unsupported"; currency: string } | null;
  };
  /** The saved card being charged automatically ("Visa ending 4242"), or null. */
  autoBillCharging?: string | null;
  autoBillMethod?: "card" | "bank" | null;
  /** Settings → Payment Options (with the invoice's own override), the smallest partial amount, and the deposit. */
  paymentOptions?: PortalPaymentOptions;
  /** Token-scoped PDF URL, when the server provides one. */
  pdfUrl?: string;
  /** The invoice's payment schedule, with each installment's progress (null without one). */
  paymentSchedule?: PaperScheduleRow[] | null;
  /** The client's language and locale for the document. */
  documentLocale?: DocumentLocale;
  attachments?: PortalAttachment[];
};

/** A file the business attached to the document; `url` only works with this page's token. */
type PortalAttachment = {
  id: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  url: string;
};

/** The document's attachments, downloadable by the client (FreshBooks: invoice attachments). */
function PortalAttachments({
  attachments,
  t = documentTranslator("en"),
}: {
  attachments?: PortalAttachment[];
  t?: Translate;
}) {
  if (!attachments?.length) return null;
  return (
    <section
      className="card pad doc-attachments no-print"
      style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
      aria-label="Attachments"
    >
      <h2 style={{ marginTop: 0, fontSize: "1.17em" }}>
        <Paperclip size={16} aria-hidden="true" />{" "}
        {t("attachmentsCount", { count: attachments.length })}
      </h2>
      <ul className="doc-attachments-list">
        {attachments.map((a) => (
          <li key={a.id}>
            <a href={a.url} target="_blank" rel="noopener noreferrer" download={a.filename}>
              {a.mediaType.startsWith("image/") ? <ImageIcon size={15} /> : <FileText size={15} />}
              <span className="doc-attachments-name">{a.filename}</span>
              {a.byteLength ? (
                <span className="doc-attachments-size">{formatFileSize(a.byteLength)}</span>
              ) : null}
            </a>
            <a className="btn sm" href={a.url} download={a.filename}>
              <Download size={14} /> {t("download")}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

type PortalDeposit = { amount: string; due: string; status: "due" | "partial" | "paid" };
type PortalPaymentOptions = {
  allowPartialPayments?: boolean;
  allowTips?: boolean;
  minimum?: string;
  outstanding?: string;
  deposit?: PortalDeposit | null;
  /** A payment schedule's next installment: its number, how many there are, its due date and what's owed. */
  installment?: { position: number; count: number; dueDate: string; due: string } | null;
  /** The installments still owed on, from the next: the client may tick several to pay at once. */
  openInstallments?: Array<{ position: number; dueDate: string; due: string }>;
  /** Why a card charge differs from the balance (KWD is charged in steps of 0.010; #523). */
  cardChargeNote?: string | null;
  paypalChargeNote?: string | null;
};

/**
 * What ticking installments in the portal charges: the first `through` of the open installments (the
 * next one and those after it, in order), never more than the balance.
 */
export function selectedInstallmentsDue(
  open: Array<{ due: string }>,
  through: number,
  outstanding: number,
): number {
  // In thousandths: exact for cents and for KWD's fils (#460).
  const mills = open
    .slice(0, Math.max(1, through))
    .reduce((sum, i) => sum + Math.round(Number(i.due) * 1000), 0);
  return Math.min(mills, Math.round(outstanding * 1000)) / 1000;
}

function invoiceStatus(
  inv: Raw,
  today: string,
): "Paid" | "Partially paid" | "Overdue" | "Due" | "Draft" {
  const status = str(inv.v3Status ?? inv.displayStatus ?? inv.status).toLowerCase();
  if (status === "draft") return "Draft";
  const total = num(inv.amount);
  const outstanding = inv.outstanding != null ? num(inv.outstanding) : total;
  if (status === "paid" || (total > 0 && outstanding <= 0)) return "Paid";
  const due = str(inv.dueDate).slice(0, 10);
  if (due && due < today) return "Overdue";
  if (outstanding < total) return "Partially paid";
  return "Due";
}

/** Tell the server the client opened the document (it marks a sent invoice or estimate as viewed), once per load. */
/**
 * Back from Stripe Checkout or PayPal with the browser's Back button, the page can come back from the
 * back/forward cache as it was left ("Opening secure checkout…", disabled): `reset` puts it right
 * (#701).
 */
function useResetOnBack(reset: () => void) {
  const latest = useRef(reset);
  useEffect(() => {
    latest.current = reset;
  }, [reset]);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) latest.current();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
}

function useMarkViewed(kind: "invoices" | "estimates", token: string, loaded: boolean) {
  const sent = useRef(false);
  useEffect(() => {
    if (!loaded || !token || sent.current) return;
    sent.current = true;
    void publicPost(`/api/public/${kind}/${encodeURIComponent(token)}/viewed`, {}).catch(
      () => undefined,
    );
  }, [kind, token, loaded]);
}

/** The deposit banner's words: "pay the deposit now" only when the client can pay online here. */
export function depositBannerKey(
  canPayOnline: boolean,
  status: string,
): "depositDueOfflineBanner" | "depositPartialBanner" | "depositDueBanner" {
  if (!canPayOnline) return "depositDueOfflineBanner";
  return status === "partial" ? "depositPartialBanner" : "depositDueBanner";
}

export function PublicInvoicePortalPage() {
  const token = useToken("invoiceId");
  const q = useQuery({
    enabled: Boolean(token),
    queryKey: ["public-invoice", token],
    queryFn: () =>
      publicGet<{ data?: PublicInvoicePayload }>(
        `/api/public/invoices/${encodeURIComponent(token)}`,
      ),
    retry: false,
  });
  const [payState, setPayState] = useState<"idle" | "redirecting" | "unavailable" | "error">(
    "idle",
  );
  const [payError, setPayError] = useState("");
  // Payment Options: the amount to pay ("" = the full balance) and an optional tip.
  const [payAmount, setPayAmount] = useState("");
  const [tipAmount, setTipAmount] = useState("");
  // Why the amount or tip field refuses what was typed or pasted: Pay stays off until it's fixed (#701).
  const [amountRefused, setAmountRefused] = useState<string | null>(null);
  const [tipRefused, setTipRefused] = useState<string | null>(null);
  // How many of the open installments are ticked, from the next (FreshBooks: pay several at once).
  const [installmentsThrough, setInstallmentsThrough] = useState(1);
  // Stripe (card or bank) or PayPal, when both are on.
  const [provider, setProvider] = useState<"stripe" | "paypal" | null>(null);
  // Signed in to the client portal as this invoice's client: pay with the saved card (#553).
  const [savedVersion, setSavedVersion] = useState(0);
  const [payingSaved, setPayingSaved] = useState(false);
  const [savedNotice, setSavedNotice] = useState<{ paid: boolean; message: string } | null>(null);
  const savedMethod = useSavedMethod(Boolean(token), token, savedVersion);
  useMarkViewed("invoices", token, Boolean(q.data?.data?.invoice));
  useResetOnBack(() => {
    setPayState((state) => (state === "redirecting" ? "idle" : state));
    setPayingSaved(false);
  });
  // Back from PayPal (?paypal=return&token=<order id>): capture the approved order, then reload.
  const paypalOrder = searchParam("paypal") === "return" ? searchParam("token") : null;
  const capture = useQuery({
    enabled: Boolean(token && paypalOrder),
    queryKey: ["paypal-capture", token, paypalOrder],
    queryFn: async () => {
      const res = await publicPost<{ status?: string; amount?: string; currency?: string }>(
        `/api/public/invoices/${encodeURIComponent(token)}/paypal-capture`,
        { orderId: paypalOrder },
      );
      // The new balance first, so "payment received" shows what's still due.
      await q.refetch().catch(() => undefined);
      return res;
    },
    retry: false,
    staleTime: Infinity,
  });

  if (!token) return <PortalMessage title="Invoice not found" />;
  if (q.isLoading) return <Loading />;
  // Paid while the invoice was being withdrawn: the money is the client's credit, not lost.
  const paidAsCredit =
    q.error instanceof PublicFetchError && q.error.details.code === "paid_as_credit"
      ? (q.error.details.paidAsCredit as Raw | undefined)
      : undefined;
  if (paidAsCredit) {
    const amount = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: str(paidAsCredit.currency) || "USD",
      ...moneyFractionDigits(str(paidAsCredit.currency) || "USD"),
    }).format(num(paidAsCredit.amount));
    const business = str(paidAsCredit.business) || "The business";
    return (
      <PortalMessage title="Payment received: applied as credit to your account">
        Thank you. Your payment of {amount} was received. Invoice {str(paidAsCredit.invoiceNumber)}{" "}
        was withdrawn while you were paying, so {business} has added the payment to your account as
        credit, to be used for your next invoices. A receipt is on its way by email.
      </PortalMessage>
    );
  }
  if (q.isError || !q.data?.data?.invoice) {
    return (
      <PortalMessage title={errorTitle(q.error, "Invoice")}>
        This link may have expired or been revoked. Contact the sender for a new link.
      </PortalMessage>
    );
  }

  const payload = q.data.data;
  const { documentLocale, t, fmtMoney, fmtDate } = portalLocale(payload);
  const inv = payload.invoice as Raw;
  const raw = parseMaybeJson(inv.rawJson);
  const company = businessToCompany(payload.business);
  const timezone = str(payload.business?.timezone) || "UTC";
  const today = todayISO(timezone);
  const currency = str(inv.currencyCode) || str(payload.business?.currency) || undefined;
  const total = num(inv.amount);
  const outstanding = inv.outstanding != null ? num(inv.outstanding) : total;
  const paid = Math.max(0, num(inv.paidAmount ?? inv.paid ?? total - outstanding));
  const status = invoiceStatus(inv, today);
  const number = str(inv.invoiceNumber) || "";
  const returnedFromCheckout =
    searchParam("checkout") === "success" ||
    (capture.data?.ok === true && capture.data.data.status === "pending");
  // Back from Stripe with the payment already recorded (its webhook came first): say it arrived and
  // what's still due, not "being processed".
  const lastPayment = Array.isArray(payload.payments) ? payload.payments.at(-1) : undefined;
  const checkoutReceived =
    searchParam("checkout") === "success" &&
    payload.checkoutPending === false &&
    lastPayment &&
    outstanding > 0
      ? t("paymentReceivedPartial", {
          amount: fmtMoney(num(lastPayment.amount), str(lastPayment.currencyCode) || currency),
          remaining: fmtMoney(outstanding, currency),
        })
      : "";
  const providers: Array<"stripe" | "paypal"> = payload.onlinePayment?.providers?.length
    ? payload.onlinePayment.providers
    : ["stripe"];
  const payProvider = provider && providers.includes(provider) ? provider : providers[0];
  // Back from PayPal or Stripe without paying (the client cancelled there).
  const cancelledPayment =
    (searchParam("paypal") === "cancelled" || searchParam("checkout") === "cancelled") &&
    status !== "Paid";
  // A PayPal payment that left a balance: say it arrived, and what's still due.
  const partialReceived =
    capture.data?.ok === true &&
    capture.data.data.status === "paid" &&
    capture.data.data.amount &&
    status !== "Paid" &&
    outstanding > 0
      ? t("paymentReceivedPartial", {
          amount: fmtMoney(num(capture.data.data.amount), capture.data.data.currency || currency),
          remaining: fmtMoney(outstanding, currency),
        })
      : "";
  const paypalError =
    capture.data && !capture.data.ok
      ? clientPayError(t, capture.data)
      : capture.isError
        ? t("payError")
        : "";
  const instructions = str(payload.paymentInstructions);
  const cardUnavailable = payload.onlinePayment?.cardUnavailable ?? null;
  const onlineOffered =
    outstanding > 0 && payload.checkoutEnabled !== false && payState !== "unavailable";
  const autoBillCard = outstanding > 0 ? str(payload.autoBillCharging) : "";
  const allowPartial = Boolean(payload.paymentOptions?.allowPartialPayments);
  const allowTips = Boolean(payload.paymentOptions?.allowTips);
  const minimum = Math.min(num(payload.paymentOptions?.minimum ?? 0.01) || 0.01, outstanding);
  const deposit = payload.paymentOptions?.deposit ?? null;
  const depositDue = deposit ? num(deposit.due) : 0;
  const installment = payload.paymentOptions?.installment ?? null;
  const openInstallments = installment ? (payload.paymentOptions?.openInstallments ?? []) : [];
  const ticked = Math.min(Math.max(1, installmentsThrough), Math.max(1, openInstallments.length));
  const installmentDue = !installment
    ? 0
    : openInstallments.length > 1
      ? selectedInstallmentsDue(openInstallments, ticked, outstanding)
      : num(installment.due);
  const chosenTip = allowTips && tipAmount.trim() ? Number(tipAmount) : 0;
  // Each field's text, read as is: 75.555 is never charged as 75.56, nor as the balance (#701).
  const typedDecimals = (text: string) => /\.(\d*)$/.exec(text.trim())?.[1]?.length ?? 0;
  const tipToAdd = Number.isFinite(chosenTip) && chosenTip > 0 ? chosenTip : 0;
  // A card is charged in the steps Stripe takes (KWD 0.010s), PayPal in whole HUF and TWD: a partial
  // amount is typed in them, and each button shows what is charged, the tip taking the rounding
  // (#523, #535).
  const byCard = payProvider !== "paypal";
  const gateway = byCard ? "stripe" : "paypal";
  const cardStep = chargeStepMinor(currency, gateway);
  // A balance the gateway can't charge exactly (a pre-#459 ¥798.50, a ¥0.50 left): it can't be paid
  // online, so the client is told to contact the business, not offered a Pay button that fails (#701).
  const outstandingMinor = currencyMinor(outstanding, currency);
  const balanceBlocked =
    onlineOffered &&
    cardAmountProblem(outstandingMinor, outstandingMinor, currency ?? "USD", gateway)?.status ===
      409;
  // With partial payments on, the whole units of such a balance (¥798 of ¥798.50) can still be paid
  // online: the amount starts there, and the client is told the business settles the rest (#701).
  const { wholeMinor, fractionMinor } = splitCardStep(outstandingMinor, currency ?? "USD", gateway);
  const payableWhole = Number(formatCurrencyMinor(wholeMinor, currency));
  const wholePartOnline =
    balanceBlocked && allowPartial && wholeMinor > 0 && payableWhole >= minimum - 1e-9;
  const canPayOnline = onlineOffered && (!balanceBlocked || wholePartOnline);
  // The most that can be paid online: the balance, or its whole units.
  const maxPayable = wholePartOnline ? payableWhole : outstanding;
  // Rounded to the cent once, the way the server reads it: the button shows what is charged.
  const chosenAmount =
    allowPartial && payAmount.trim()
      ? Number(normalizeMoney(payAmount, moneyDecimals(currency)))
      : maxPayable;
  const amountDecimals =
    cardStep > 1 && moneyDecimals(currency) === 3
      ? 2
      : cardStep >= 100 && moneyDecimals(currency) === 2
        ? 0
        : moneyDecimals(currency);
  const charged = (amount: number) =>
    Number(
      formatCurrencyMinor(
        stripeCardCharge(
          currencyMinor(amount, currency),
          currencyMinor(tipToAdd, currency),
          currency,
          gateway,
        ).chargeMinor,
        currency,
      ),
    );
  const offStep =
    cardStep > 1 &&
    Math.abs(chosenAmount - outstanding) > 1e-9 &&
    currencyMinor(chosenAmount, currency) % cardStep !== 0;
  // A field's text it refused (a pasted 75.555 is kept, refused), or more decimals than it's charged
  // in: Pay waits until it's fixed, never charging the balance or a rounded amount instead (#701).
  const amountTextBad =
    allowPartial && (Boolean(amountRefused) || typedDecimals(payAmount) > amountDecimals);
  const tipTextBad =
    allowTips && (Boolean(tipRefused) || typedDecimals(tipAmount) > moneyDecimals(currency));
  // The tip goes on every Pay button (deposit, installment, in full): a bad one turns them all off.
  const tipProblem =
    tipTextBad || !Number.isFinite(chosenTip) || chosenTip < 0
      ? t("enterValidTip")
      : chosenTip > MAX_TIP
        ? t("enterTipUpTo", { max: fmtMoney(MAX_TIP, currency) })
        : "";
  const amountProblem =
    amountTextBad ||
    !Number.isFinite(chosenAmount) ||
    chosenAmount < minimum - 1e-9 ||
    chosenAmount <= 0 ||
    chosenAmount > maxPayable + 1e-9 ||
    offStep
      ? t("enterAmountBetween", {
          min: fmtMoney(minimum, currency),
          max: fmtMoney(maxPayable, currency),
        })
      : tipProblem;
  const cardChargeNote = str(
    byCard ? payload.paymentOptions?.cardChargeNote : payload.paymentOptions?.paypalChargeNote,
  );

  const docData: PaperDocumentData = {
    type: "invoice",
    documentNumber: number,
    issueDate: str(inv.createDate),
    dueDate: str(inv.dueDate) || undefined,
    poNumber: str(inv.poNumber ?? raw.po_number) || undefined,
    currencyCode: currency,
    client: documentClient(inv, payload.client),
    company,
    lines: documentLines(payload.lines, inv),
    // The totals the server stored (same as the PDF and the business's own view).
    ...storedSheetTotals(payload.lines, inv, payload.business),
    ...documentDeposit(inv, total), // the server sends the deposit; raw JSON stays private
    ...(deposit ? { depositStatus: deposit.status } : {}),
    ...(payload.paymentSchedule?.length ? { paymentSchedule: payload.paymentSchedule } : {}),
    amountPaid: paid,
    amountDue: outstanding,
    notes: str(inv.notes),
    terms: str(inv.terms),
    ...documentStyle(isRecord(inv.style) ? inv.style : raw),
  };

  /**
   * Starts Stripe Checkout. `pay` "deposit" charges the deposit still due, "installment" the payment
   * schedule's next installment, "full" the whole balance; otherwise the amount entered (partial
   * payments), else the balance. A tip, when entered, goes on top.
   */
  const startCheckout = async (pay?: "deposit" | "installment" | "full") => {
    setPayState("redirecting");
    setPayError("");
    const amount =
      pay === "deposit"
        ? moneyText(depositDue, currency)
        : pay === "installment"
          ? moneyText(installmentDue, currency)
          : pay !== "full" && allowPartial && (payAmount.trim() || wholePartOnline)
            ? moneyText(chosenAmount, currency)
            : undefined;
    try {
      const res = await publicPost<{ url?: string }>(
        `/api/public/invoices/${encodeURIComponent(token)}/${payProvider === "paypal" ? "paypal" : "checkout"}`,
        {
          ...(amount ? { amount } : {}),
          ...(allowTips && chosenTip > 0 ? { tipAmount: moneyText(chosenTip, currency) } : {}),
        },
      );
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
      if (res.status === 501 || res.status === 404) {
        setPayState("unavailable");
        return;
      }
      setPayState("error");
      setPayError(clientPayError(t, res));
    } catch {
      setPayState("error");
      setPayError(t("payError"));
    }
  };

  const canPaySaved =
    canPayOnline &&
    !autoBillCard &&
    payProvider === "stripe" &&
    Boolean(savedMethod) &&
    tipToAdd === 0 &&
    !amountProblem;
  const payWithSaved = async () => {
    if (!savedMethod) return;
    setPayError("");
    setSavedNotice(null);
    setPayingSaved(true);
    const outcome = await payWithSavedMethod(t, savedMethod, {
      token,
      amount:
        allowPartial && (payAmount.trim() || wholePartOnline)
          ? moneyText(chosenAmount, currency)
          : undefined,
      formatAmount: (amount) => fmtMoney(num(amount), currency),
    });
    setPayingSaved(false);
    if (outcome.kind === "confirm") {
      // The bank wants the cardholder to confirm the payment: Stripe Checkout asks them.
      await startCheckout();
      return;
    }
    setSavedVersion((v) => v + 1);
    if (outcome.kind === "error") {
      setPayState("error");
      setPayError(outcome.message);
      return;
    }
    setSavedNotice({ paid: outcome.kind === "paid", message: outcome.message });
    setPayAmount("");
    await q.refetch().catch(() => undefined);
  };

  const actions = (
    <>
      {/* FreshBooks puts a link to the client's other outstanding invoices at the top of an emailed
          invoice (#344). The count stays private to whoever has this link: signing in shows it. */}
      <a className="btn" href={clientPortalHref()} data-testid="share-sign-in">
        {t("signInToSeeAll")}
      </a>
      {payload.pdfUrl ? (
        <a className="btn" href={payload.pdfUrl}>
          {t("downloadPdf")}
        </a>
      ) : null}
      <button type="button" className="btn" onClick={() => window.print()}>
        {t("print")}
      </button>
      {canPayOnline ? (
        <button
          type="button"
          className="btn primary"
          disabled={payState === "redirecting" || Boolean(amountProblem)}
          onClick={() => startCheckout()}
        >
          {payState === "redirecting"
            ? t("openingCheckout")
            : amountProblem
              ? // Not an amount it won't charge (UGX 500.5 isn't "Pay UGX 2,501"; #701).
                t("payNoAmount")
              : t("payAmount", { amount: fmtMoney(charged(chosenAmount), currency) })}
        </button>
      ) : null}
      {canPaySaved && savedMethod ? (
        <button
          type="button"
          className="btn"
          disabled={payState === "redirecting" || payingSaved}
          onClick={payWithSaved}
        >
          {payingSaved
            ? t("payingWithSaved", { method: savedMethodName(t, savedMethod) })
            : t("payWithSaved", { method: savedMethodName(t, savedMethod) })}
        </button>
      ) : null}
    </>
  );

  return (
    <PortalShell
      t={t}
      company={company}
      actions={actions}
      title={`Invoice ${number}${company.name ? ` from ${company.name}` : ""}`}
    >
      <div className="no-print" style={{ marginBottom: 14, display: "grid", gap: 10 }}>
        {returnedFromCheckout && status !== "Paid" ? (
          <DocumentStatusBanner
            status={checkoutReceived ? "paid" : "sent"}
            message={checkoutReceived || t("paymentProcessing")}
          />
        ) : null}
        {partialReceived ? <DocumentStatusBanner status="paid" message={partialReceived} /> : null}
        {savedNotice ? (
          <DocumentStatusBanner
            status={savedNotice.paid ? "paid" : "sent"}
            message={savedNotice.message}
          />
        ) : null}
        {cancelledPayment && !partialReceived ? (
          <DocumentStatusBanner status="sent" message={t("paymentCancelled")} />
        ) : null}
        <DocumentStatusBanner
          status={
            status === "Paid"
              ? "paid"
              : status === "Overdue"
                ? "overdue"
                : status === "Partially paid"
                  ? "partial"
                  : "sent"
          }
          message={
            status === "Paid"
              ? t("invoicePaidInFull")
              : status === "Overdue"
                ? t("invoiceOverdue", {
                    date: fmtDate(str(inv.dueDate)),
                    amount: fmtMoney(outstanding, currency),
                  })
                : installment && num(installment.due) > 0
                  ? // A payment schedule: what's due next is the next open installment, by its date
                    // (the invoice's due date is the first installment's).
                    t("amountDueBy", {
                      amount: fmtMoney(num(installment.due), currency),
                      date: fmtDate(installment.dueDate),
                    })
                  : inv.dueDate
                    ? t("amountDueBy", {
                        amount: fmtMoney(outstanding, currency),
                        date: fmtDate(str(inv.dueDate)),
                      })
                    : t("amountDueNow", { amount: fmtMoney(outstanding, currency) })
          }
        />
        {deposit && status !== "Paid" ? (
          <DocumentStatusBanner
            status={deposit.status === "paid" ? "paid" : "sent"}
            message={
              deposit.status === "paid"
                ? t("depositPaidBanner", {
                    amount: fmtMoney(num(deposit.amount), currency),
                    remaining: fmtMoney(outstanding, currency),
                  })
                : t(depositBannerKey(canPayOnline, deposit.status), {
                    amount: fmtMoney(depositDue, currency),
                    deposit: fmtMoney(num(deposit.amount), currency),
                    total: fmtMoney(outstanding, currency),
                  })
            }
          />
        ) : null}
        {canPayOnline && !autoBillCard && depositDue > 0 ? (
          <div
            className="card pad"
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
          >
            <button
              type="button"
              className="btn primary"
              disabled={payState === "redirecting" || Boolean(tipProblem)}
              onClick={() => startCheckout("deposit")}
            >
              {t("payDeposit", { amount: fmtMoney(charged(depositDue), currency) })}
            </button>
            <button
              type="button"
              className="btn"
              // The whole of a ¥798.50 balance can't be charged (#701).
              disabled={payState === "redirecting" || Boolean(tipProblem) || balanceBlocked}
              onClick={() => startCheckout("full")}
            >
              {t("payInFull", { amount: fmtMoney(charged(outstanding), currency) })}
            </button>
          </div>
        ) : null}
        {installment && installmentDue > 0 && status !== "Paid" ? (
          <DocumentStatusBanner
            status={installment.dueDate < today ? "overdue" : "sent"}
            message={t("installmentDueBanner", {
              n: installment.position,
              count: installment.count,
              amount: fmtMoney(installmentDue, currency),
              date: fmtDate(installment.dueDate),
              total: fmtMoney(outstanding, currency),
            })}
          />
        ) : null}
        {canPayOnline &&
        !autoBillCard &&
        installmentDue > 0 &&
        (installmentDue < outstanding || openInstallments.length > 1) ? (
          <div
            className="card pad"
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
          >
            {openInstallments.length > 1 ? (
              <fieldset
                style={{ border: "none", margin: 0, padding: 0, width: "100%", fontSize: 13.5 }}
              >
                <legend style={{ fontWeight: 600, marginBottom: 6 }}>
                  {t("chooseInstallments")}
                </legend>
                {openInstallments.map((row, i) => (
                  <label
                    key={row.position}
                    style={{ display: "flex", gap: 8, alignItems: "center", padding: "2px 0" }}
                  >
                    <input
                      type="checkbox"
                      // The next one is always paid first; ticking a later one ticks those before it.
                      checked={i < ticked}
                      disabled={i === 0}
                      onChange={(e) => setInstallmentsThrough(e.target.checked ? i + 1 : i)}
                    />
                    <span>
                      {t("installment")}{" "}
                      {t("installmentOf", { n: row.position, count: installment!.count })} ·{" "}
                      {fmtDate(row.dueDate)} · {fmtMoney(num(row.due), currency)}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : null}
            <button
              type="button"
              className="btn primary"
              disabled={payState === "redirecting" || Boolean(tipProblem)}
              onClick={() => startCheckout("installment")}
            >
              {ticked > 1
                ? t("payInstallments", {
                    count: ticked,
                    amount: fmtMoney(charged(installmentDue), currency),
                  })
                : t("payInstallment", { amount: fmtMoney(charged(installmentDue), currency) })}
            </button>
            <button
              type="button"
              className="btn"
              // The whole of a ¥798.50 balance can't be charged (#701).
              disabled={payState === "redirecting" || Boolean(tipProblem) || balanceBlocked}
              onClick={() => startCheckout("full")}
            >
              {t("payInFull", { amount: fmtMoney(charged(outstanding), currency) })}
            </button>
          </div>
        ) : null}
        {payState === "error" ? <DocumentStatusBanner status="overdue" message={payError} /> : null}
        {outstanding > 0 && cardUnavailable && !autoBillCard ? (
          <DocumentStatusBanner
            status="sent"
            message={t("cardCurrencyUnavailable", { currency: cardUnavailable.currency })}
          />
        ) : null}
        {paypalError ? <DocumentStatusBanner status="overdue" message={paypalError} /> : null}
        {onlineOffered && !autoBillCard && providers.length > 1 ? (
          <div
            className="card pad"
            role="radiogroup"
            aria-label={t("payWith")}
            style={{
              display: "flex",
              gap: 16,
              flexWrap: "wrap",
              alignItems: "center",
              fontSize: 13.5,
            }}
          >
            <strong>{t("payWith")}</strong>
            {providers.map((p) => (
              <label key={p} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="radio"
                  name="pay-provider"
                  checked={payProvider === p}
                  onChange={() => setProvider(p)}
                />
                {p === "paypal" ? "PayPal" : t("payByCard")}
              </label>
            ))}
          </div>
        ) : null}
        {canPayOnline && !autoBillCard && (allowPartial || allowTips) ? (
          <div
            className="card pad"
            style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-end" }}
          >
            {allowPartial ? (
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span style={{ fontWeight: 600 }}>{t("amountToPay")}</span>
                <DecimalInput
                  className="input"
                  style={{ width: 160 }}
                  maxDecimals={amountDecimals}
                  currency={currency}
                  placeholder={moneyText(maxPayable, currency)}
                  value={payAmount}
                  keepRefusedPaste
                  onRefusedChange={setAmountRefused}
                  onValueChange={(_, text) => setPayAmount(text)}
                />
              </label>
            ) : null}
            {allowTips ? (
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span style={{ fontWeight: 600 }}>{t("addTip")}</span>
                <DecimalInput
                  className="input"
                  style={{ width: 160 }}
                  maxDecimals={moneyDecimals(currency)}
                  placeholder={moneyText(0, currency)}
                  value={tipAmount}
                  keepRefusedPaste
                  onRefusedChange={setTipRefused}
                  currency={currency}
                  onValueChange={(_, text) => setTipAmount(text)}
                />
              </label>
            ) : null}
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", flexBasis: "100%" }}>
              {amountProblem ||
                (allowPartial
                  ? wholePartOnline
                    ? t("payWholePartNote", {
                        amount: fmtMoney(payableWhole, currency),
                        // Written out: a yen amount is formatted without decimals ("¥1").
                        fraction:
                          `${formatCurrencyMinor(fractionMinor, currency)} ${currency ?? ""}`.trim(),
                      })
                    : t("payFullOrPart", { amount: fmtMoney(outstanding, currency) })
                  : "")}
            </div>
          </div>
        ) : null}
        {(canPayOnline || balanceBlocked) && !wholePartOnline && !autoBillCard && cardChargeNote ? (
          <div className="muted" style={{ fontSize: 12.5 }}>
            {cardChargeNote}
          </div>
        ) : null}
        {autoBillCard ? (
          <DocumentStatusBanner
            status="sent"
            message={t(
              payload.autoBillMethod === "bank" ? "autoBillDebiting" : "autoBillCharging",
              {
                card: autoBillCard,
              },
            )}
          />
        ) : null}
        {outstanding > 0 && !canPayOnline && !autoBillCard ? (
          <div className="card pad" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
            <strong>{t("howToPay")}</strong>
            <div style={{ whiteSpace: "pre-line", marginTop: 4 }}>
              {instructions || (docData.terms ? t("seePaymentTerms") : null)}
            </div>
            <div style={{ marginTop: 4 }}>{contactLine(company, t)}</div>
          </div>
        ) : null}
      </div>

      <PaperDocumentSheet data={docData} documentLocale={documentLocale} />
      <PortalAttachments attachments={payload.attachments} t={t} />
      <ClientComments
        t={t}
        locale={documentLocale?.locale}
        business={company.name || t("theSender")}
        listUrl={`/api/public/invoices/${encodeURIComponent(token)}/comments`}
        postUrl={`/api/public/invoices/${encodeURIComponent(token)}/comments`}
      />
    </PortalShell>
  );
}

// ============================ Estimate / proposal portal ============================

type PublicEstimatePayload = {
  estimate?: Raw;
  lines?: unknown[];
  client?: unknown;
  business?: Raw;
  /** The deposit the estimate asks for: payable once accepted; then on the invoice it became. */
  deposit?: (PortalDeposit & { payable?: boolean; invoiceUrl?: string | null }) | null;
  pdfUrl?: string;
  documentLocale?: DocumentLocale;
  attachments?: PortalAttachment[];
};

export function PublicEstimatePortalPage() {
  const token = useToken("estimateId");
  const qc = useQueryClient();
  const q = useQuery({
    enabled: Boolean(token),
    queryKey: ["public-estimate", token],
    queryFn: () =>
      publicGet<{ data?: PublicEstimatePayload }>(
        `/api/public/estimates/${encodeURIComponent(token)}`,
      ),
    retry: false,
  });
  const formRef = useRef<HTMLDivElement | null>(null);
  const [signerName, setSignerName] = useState("");
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState("");
  useMarkViewed("estimates", token, Boolean(q.data?.data?.estimate));

  const payload = q.data?.data;
  const est = (payload?.estimate ?? {}) as Raw;
  const sections = useMemo(() => proposalSections(est), [est]);

  if (!token) return <PortalMessage title="Estimate not found" />;
  if (q.isLoading) return <Loading />;
  if (q.isError || !payload?.estimate) {
    return (
      <PortalMessage title={errorTitle(q.error, "Estimate")}>
        This link may have expired or been revoked. Contact the sender for a new link.
      </PortalMessage>
    );
  }

  const { documentLocale, t, fmtDate, fmtMoney } = portalLocale(payload);
  const raw = parseMaybeJson(est.rawJson);
  const company = businessToCompany(payload.business);
  const isProposal = isProposalDocument(est);
  const currency = str(est.currencyCode) || str(payload.business?.currency) || undefined;
  const status = str(est.uiStatus ?? est.displayStatus ?? est.status).toLowerCase();
  // The public DTO carries the signature as `acceptedBy`; older payloads kept it in rawJson.
  const signature = isRecord(est.acceptedBy)
    ? est.acceptedBy
    : isRecord(raw.signature)
      ? raw.signature
      : {};
  const isAccepted = Boolean(est.accepted) || status === "accepted" || status === "invoiced";
  // Valid Until (#509); once it has passed the server refuses acceptance (est.expired).
  const validUntil = str(est.validUntil ?? raw.dueDate ?? raw.expiryDate);
  const expired = !isAccepted && est.expired === true;
  // The server decides whether the client may sign (sent, not declined, expired, archived or deleted).
  const canAccept = !isAccepted && !expired && est.acceptable !== false;
  const acceptedBy = str(signature.name ?? raw.acceptedBy);
  const acceptedAt = str(signature.acceptedAt ?? raw.acceptedAt);
  const number = str(est.estimateNumber);

  const docData: PaperDocumentData = {
    type: isProposal ? "proposal" : "estimate",
    documentNumber: number,
    issueDate: str(est.createDate),
    dueDate: validUntil || undefined,
    poNumber: str(est.poNumber ?? raw.po_number) || undefined,
    currencyCode: currency,
    client: documentClient(est, payload.client),
    company,
    lines: documentLines(payload.lines, est),
    ...storedSheetTotals(payload.lines, est, payload.business),
    ...documentDeposit(est, num(est.amount)),
    ...(payload.deposit && payload.deposit.status !== "due"
      ? { depositStatus: payload.deposit.status }
      : {}),
    notes: str(est.notes),
    terms: str(est.terms),
    proposalSections: sections,
    // Images in the sections, through the share token (only images the sections show are served).
    proposalImageSrc: (fileId) =>
      `/api/public/estimates/${encodeURIComponent(token)}/images/${encodeURIComponent(fileId)}`,
    acceptedAt: isAccepted ? acceptedAt || undefined : undefined,
    acceptedBy: isAccepted ? acceptedBy || undefined : undefined,
    ...documentStyle(isRecord(est.style) ? est.style : raw),
  };

  const accept = async () => {
    const name = signerName.trim();
    if (!name || !consent) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await publicPost(`/api/public/estimates/${encodeURIComponent(token)}/accept`, {
        signerName: name,
        // Older servers read signatureName.
        signatureName: name,
      });
      if (!res.ok) {
        // Refused (expired, or no longer open since the page loaded): reload so the page says why.
        if (res.status === 409)
          await qc.invalidateQueries({ queryKey: ["public-estimate", token] });
        setError(t("acceptError"));
        return;
      }
      await qc.invalidateQueries({ queryKey: ["public-estimate", token] });
    } catch {
      setError(t("acceptError"));
    } finally {
      setSubmitting(false);
    }
  };

  const deposit = payload.deposit ?? null;
  const depositDue = deposit ? num(deposit.due) : 0;
  const canPayDeposit = Boolean(deposit?.payable) && depositDue > 0 && isAccepted;

  /** Pays the deposit (or everything): the estimate becomes an invoice and Stripe Checkout opens for it. */
  const payDeposit = async (pay: "deposit" | "full") => {
    setPaying(true);
    setPayError("");
    try {
      const res = await publicPost<{ url?: string }>(
        `/api/public/estimates/${encodeURIComponent(token)}/checkout`,
        { pay },
      );
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
      setPayError(clientPayError(t, res));
    } catch {
      setPayError(t("payError"));
    }
    setPaying(false);
  };

  const actions = (
    <>
      {payload.pdfUrl ? (
        <a className="btn" href={payload.pdfUrl}>
          {t("downloadPdf")}
        </a>
      ) : null}
      <button type="button" className="btn" onClick={() => window.print()}>
        {t("print")}
      </button>
      {canPayDeposit ? (
        <button
          type="button"
          className="btn primary"
          disabled={paying}
          onClick={() => payDeposit("deposit")}
        >
          {paying
            ? t("openingCheckout")
            : t("payDeposit", { amount: fmtMoney(depositDue, currency) })}
        </button>
      ) : null}
      {canAccept ? (
        <button
          type="button"
          className="btn primary"
          onClick={() => formRef.current?.scrollIntoView({ behavior: "smooth", block: "center" })}
        >
          {t("reviewAndAccept")}
        </button>
      ) : null}
    </>
  );

  return (
    <PortalShell
      t={t}
      company={company}
      actions={actions}
      title={`${isProposal ? "Proposal" : "Estimate"} ${number}${company.name ? ` from ${company.name}` : ""}`}
    >
      <div className="no-print" style={{ marginBottom: 14 }}>
        <DocumentStatusBanner
          status={isAccepted ? "accepted" : expired ? "overdue" : "sent"}
          message={
            isAccepted
              ? acceptedAt
                ? acceptedBy
                  ? t("acceptedByOn", { name: acceptedBy, date: fmtDate(acceptedAt) })
                  : t("acceptedOn", { date: fmtDate(acceptedAt) })
                : t("accepted")
              : canAccept
                ? t("reviewToAccept")
                : expired && validUntil
                  ? t("documentExpired", {
                      date: fmtDate(validUntil),
                      name: company.name || t("theSender"),
                    })
                  : t("cannotAcceptOnline", { name: company.name || t("theSender") })
          }
        />
        {deposit ? (
          <div style={{ marginTop: 10 }}>
            <DocumentStatusBanner
              status={deposit.status === "paid" ? "paid" : "sent"}
              message={
                deposit.status === "paid"
                  ? t("depositPaidThanks", { amount: fmtMoney(num(deposit.amount), currency) })
                  : isAccepted
                    ? `${t("depositDue")}: ${fmtMoney(depositDue, currency)}.`
                    : t("depositAfterAccept", { amount: fmtMoney(depositDue, currency) })
              }
            />
          </div>
        ) : null}
        {canPayDeposit ? (
          <div
            className="card pad"
            style={{
              marginTop: 10,
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <button
              type="button"
              className="btn primary"
              disabled={paying}
              onClick={() => payDeposit("deposit")}
            >
              {t("payDeposit", { amount: fmtMoney(depositDue, currency) })}
            </button>
            <button
              type="button"
              className="btn"
              disabled={paying}
              onClick={() => payDeposit("full")}
            >
              {t("payInFull", { amount: fmtMoney(num(est.amount), currency) })}
            </button>
          </div>
        ) : null}
        {deposit?.invoiceUrl ? (
          <div style={{ marginTop: 10, fontSize: 13.5 }}>
            <a href={deposit.invoiceUrl}>{t("viewInvoiceForDocument")}</a>
          </div>
        ) : null}
        {payError ? (
          <div style={{ marginTop: 10 }}>
            <DocumentStatusBanner status="overdue" message={payError} />
          </div>
        ) : null}
      </div>

      <PaperDocumentSheet data={docData} documentLocale={documentLocale} />
      <PortalAttachments attachments={payload.attachments} t={t} />
      <ClientComments
        t={t}
        locale={documentLocale?.locale}
        business={company.name || t("theSender")}
        listUrl={`/api/public/estimates/${encodeURIComponent(token)}/comments`}
        postUrl={`/api/public/estimates/${encodeURIComponent(token)}/comments`}
      />

      {canAccept ? (
        <div
          ref={formRef}
          className="card pad no-print"
          style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
        >
          <h2 style={{ marginTop: 0, fontSize: "1.17em" }}>{t("acceptAndSign")}</h2>
          <p className="muted" style={{ marginTop: 0, fontSize: 13.5 }}>
            {t("signIntro")}
          </p>
          <div className="field" style={{ maxWidth: 360 }}>
            <label className="req" htmlFor="signer-name">
              {t("yourFullName")}
            </label>
            <input
              id="signer-name"
              className="input"
              type="text"
              autoComplete="name"
              placeholder="Jane Doe"
              value={signerName}
              onChange={(e) => setSignerName(e.target.value)}
            />
          </div>
          <label
            style={{
              display: "flex",
              gap: 8,
              alignItems: "flex-start",
              fontSize: 13.5,
              margin: "12px 0",
            }}
          >
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>{t("signConsent")}</span>
          </label>
          {error ? (
            <div
              role="alert"
              style={{ color: "var(--danger-text)", fontSize: 13, marginBottom: 10 }}
            >
              {error}
            </div>
          ) : null}
          <button
            type="button"
            className="btn primary"
            disabled={!signerName.trim() || !consent || submitting}
            onClick={accept}
          >
            {submitting ? t("submitting") : t("acceptAndSign")}
          </button>
        </div>
      ) : null}
    </PortalShell>
  );
}

// ============================ Checkout links ============================

type PublicCheckoutLink = Raw & {
  sourceId?: string;
  name?: string;
  title?: string;
  description?: string;
  amount?: unknown;
  currencyCode?: string;
  active?: boolean;
  tax?: Raw | null;
  business?: Raw;
  /** Settings → Payment Options → Accept tips. */
  allowTips?: boolean;
};

export function PublicCheckoutPage() {
  const slug = useToken("slug");
  const q = useQuery({
    enabled: Boolean(slug),
    queryKey: ["public-checkout-link", slug],
    queryFn: () =>
      publicGet<{ data?: PublicCheckoutLink }>(
        `/api/public/checkout-links/${encodeURIComponent(slug)}`,
      ),
    retry: false,
  });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "redirecting" | "unavailable" | "error">("idle");
  const [error, setError] = useState("");
  const [tip, setTip] = useState("");
  useResetOnBack(() => setState((now) => (now === "redirecting" ? "idle" : now)));

  if (!slug) return <PortalMessage title="Checkout link not found" />;
  if (q.isLoading) return <Loading />;
  const link = q.data?.data;
  if (q.isError || !link || link.active === false) {
    return (
      <PortalMessage
        title={q.isError ? errorTitle(q.error, "Checkout link") : "Checkout link not found"}
      >
        This checkout link may have been turned off. Contact the seller for a new link.
      </PortalMessage>
    );
  }

  const raw = parseMaybeJson(link.rawJson);
  const company = businessToCompany(link.business);
  const title = str(link.name ?? link.title ?? raw.name);
  const description = str(link.description ?? raw.description);
  const currency =
    str(link.currencyCode ?? raw.currencyCode) || str(link.business?.currency) || undefined;
  const price = num(link.amount ?? raw.amount);
  const tax = isRecord(link.tax) ? link.tax : null;
  const taxRate = tax ? num(tax.amount ?? tax.rate) : 0;
  const taxName = tax ? str(tax.name) : "";
  const tipValue = link.allowTips && tip.trim() ? Number(tip) : 0;
  const tipTooLarge = tipValue > MAX_TIP;
  const tipOk = Number.isFinite(tipValue) && tipValue >= 0 && !tipTooLarge;
  // The server's own sums (in the currency's decimals), so the page shows what Stripe is asked for.
  const sums = checkoutLinkTotalsMinor(price, taxRate, tipOk ? tipValue : 0, currency);
  const taxAmount = checkoutMinorNumber(sums.taxMinor, currency);
  // What Stripe charges: KWD in steps of 0.010, the tip taking the rounding (#523).
  const total = checkoutMinorNumber(sums.chargeMinor, currency);
  const tipShown = checkoutMinorNumber(sums.cardTipMinor, currency);
  const cardRounding = checkoutMinorNumber(sums.cardRoundingMinor, currency);
  const returned = searchParam("checkout");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !tipOk) return;
    setState("redirecting");
    setError("");
    const here = `${window.location.origin}${window.location.pathname}`;
    try {
      const res = await publicPost<{ url?: string; checkoutUrl?: string }>(
        `/api/public/checkout-links/${encodeURIComponent(slug)}/checkout`,
        {
          customerName: name.trim(),
          email: email.trim(),
          ...(tipValue > 0 ? { tipAmount: moneyText(tipValue, currency) } : {}),
          successUrl: `${here}?checkout=success`,
          cancelUrl: `${here}?checkout=cancelled`,
        },
      );
      const url = res.data.url ?? res.data.checkoutUrl;
      if (res.ok && url) {
        window.location.assign(url);
        return;
      }
      if (res.status === 501 || res.status === 404) {
        setState("unavailable");
        return;
      }
      setState("error");
      // Never Stripe's own message (the owner finds it in the event log); an amount problem is shown.
      setError(
        res.status === 400 && res.data.error
          ? res.data.error
          : "Checkout couldn't be started. Please try again later.",
      );
    } catch {
      setState("error");
      setError("Checkout couldn't be started. Please try again later.");
    }
  };

  return (
    <PortalShell company={company}>
      <div style={{ display: "grid", gap: 16, maxWidth: 560, margin: "0 auto" }}>
        {returned === "success" ? (
          <DocumentStatusBanner
            status="paid"
            message="Thank you! Your payment was submitted. You'll receive a receipt by email."
          />
        ) : returned === "cancelled" ? (
          <DocumentStatusBanner
            status="sent"
            message="Checkout was cancelled. You haven't been charged."
          />
        ) : null}

        <div className="card pad" style={{ padding: 24 }}>
          {company.logoUrl || company.name ? (
            <div style={{ marginBottom: 12 }}>
              <CompanyLogo logoUrl={company.logoUrl} name={company.name} />
            </div>
          ) : null}
          <h2 style={{ margin: "0 0 6px", color: "var(--text)" }}>{title || "Checkout"}</h2>
          {description ? (
            <p className="muted" style={{ marginTop: 0, whiteSpace: "pre-line" }}>
              {description}
            </p>
          ) : null}
          <div style={{ display: "grid", gap: 6, fontSize: 14, marginTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>Price</span>
              <span>{money(price, currency)}</span>
            </div>
            {taxRate > 0 ? (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>
                  {taxName || "Tax"} ({taxRate}%)
                </span>
                <span>{money(taxAmount, currency)}</span>
              </div>
            ) : null}
            {tipShown > 0 && tipOk ? (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Tip</span>
                <span>{money(tipShown, currency)}</span>
              </div>
            ) : null}
            {cardRounding > 0 ? (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Card rounding</span>
                <span>{money(cardRounding, currency)}</span>
              </div>
            ) : null}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontWeight: 700,
                borderTop: "1px solid var(--border)",
                paddingTop: 6,
              }}
            >
              <span>Total</span>
              <span>{money(total, currency)}</span>
            </div>
          </div>
        </div>

        {state === "unavailable" ? (
          <div className="card pad" style={{ padding: 20, fontSize: 14 }}>
            <strong>Online payment isn't available for this link.</strong>
            <div style={{ marginTop: 6 }}>{contactLine(company, documentTranslator("en"))}</div>
          </div>
        ) : (
          <form className="card pad" style={{ padding: 24 }} onSubmit={submit}>
            <div className="field">
              <label className="req" htmlFor="co-name">
                Full name
              </label>
              <input
                id="co-name"
                className="input"
                autoComplete="name"
                placeholder="Jane Doe"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="req" htmlFor="co-email">
                Email
              </label>
              <input
                id="co-email"
                className="input"
                type="email"
                autoComplete="email"
                placeholder="jane@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            {link.allowTips ? (
              <div className="field">
                <label htmlFor="co-tip">Add a tip (optional)</label>
                <DecimalInput
                  id="co-tip"
                  currency={currency}
                  className="input"
                  maxDecimals={moneyDecimals(currency)}
                  placeholder={moneyText(0, currency)}
                  value={tip}
                  onValueChange={(_, text) => setTip(text)}
                />
                {!tipOk ? (
                  <div style={{ color: "var(--danger-text)", fontSize: 12.5 }}>
                    {tipTooLarge
                      ? `Enter a tip up to ${money(MAX_TIP, currency)}.`
                      : "Enter a tip of 0 or more."}
                  </div>
                ) : null}
              </div>
            ) : null}
            {state === "error" ? (
              <div
                role="alert"
                style={{ color: "var(--danger-text)", fontSize: 13, marginBottom: 10 }}
              >
                {error}
              </div>
            ) : null}
            <button
              type="submit"
              className="btn primary"
              disabled={state === "redirecting" || !tipOk}
              style={{ width: "100%" }}
            >
              {state === "redirecting"
                ? "Opening secure checkout…"
                : `Continue to payment · ${money(total, currency)}`}
            </button>
            <p className="muted" style={{ fontSize: 12, marginBottom: 0, textAlign: "center" }}>
              You'll enter your payment details on a secure page hosted by our payment provider.
            </p>
          </form>
        )}
      </div>
    </PortalShell>
  );
}
