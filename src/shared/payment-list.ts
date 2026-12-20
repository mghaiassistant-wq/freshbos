/**
 * The Payments page's Invoice Payments and Checkout Link Payments lists: what a payment shows (its
 * note, gateway and charge), and the list's filters, search and sort, shared by the page and the
 * server that filters, sorts and pages it (src/server/ops/domain-list-pages.ts).
 */

type Raw = Record<string, unknown>;

export function parseMaybeJson(val: unknown): Raw | null {
  if (!val) return null;
  if (typeof val === "object") return val as Raw;
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return typeof parsed === "object" && parsed !== null ? (parsed as Raw) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** What a payment's note and gateway are read from. */
export type PaymentDisplayFields = {
  note?: string | null;
  gateway?: string | null;
  orderId?: string | number | null;
  transactionId?: string | null;
  orderJson?: unknown;
  rawJson?: unknown;
};

/** The payment's note: its own, else the one in its raw JSON. */
export function paymentNote(p: PaymentDisplayFields): string {
  if (p.note && String(p.note).trim()) return String(p.note).trim();
  const raw = parseMaybeJson(p.rawJson);
  if (raw?.note && String(raw.note).trim()) return String(raw.note).trim();
  if (raw?.notes && String(raw.notes).trim()) return String(raw.notes).trim();
  return "";
}

/** Whether a payment was taken online, through which gateway, and its charge or order number. */
export function paymentGatewayInfo(p: PaymentDisplayFields): {
  isOnline: boolean;
  gatewayName: string | null;
  chargeId: string | null;
} {
  const raw = parseMaybeJson(p.rawJson);
  const order = parseMaybeJson(p.orderJson) ?? parseMaybeJson(raw?.order);
  const gateway =
    p.gateway ||
    (raw?.gateway ? String(raw.gateway) : null) ||
    (order || p.orderId ? "Online" : null);
  const chargeId =
    (order?.order_number ? String(order.order_number) : null) ||
    (p.transactionId ? String(p.transactionId) : null) ||
    (p.orderId ? `Order #${p.orderId}` : null);
  return {
    isOnline: Boolean(gateway || order || p.orderId),
    gatewayName: gateway,
    chargeId,
  };
}

/** Whether a payment came through a checkout link. */
export function isCheckoutLinkPayment(p: PaymentDisplayFields): boolean {
  const raw = parseMaybeJson(p.rawJson);
  return Boolean(
    raw?.checkoutLinkId ||
    raw?.checkout_link_id ||
    (p.note && String(p.note).toLowerCase().includes("checkout link")),
  );
}

/** A payment as the server lists and filters it. */
export type PaymentListRow = {
  sourceId: string;
  invoiceSourceId: string | null;
  clientSourceId: string | null;
  type: string | null;
  amount: string | null;
  currencyCode: string | null;
  date: string | null;
  visibilityState: number | null;
  clientName: string;
  invoiceNumber: string | null;
  note: string;
  gatewayName: string;
  checkout: boolean;
};

export type PaymentListFilters = {
  view?: "active" | "archived" | "deleted";
  q?: string;
  /** Advanced Search: client or invoice number, method, currency, dates. */
  clientOrInvoice?: string;
  method?: string;
  currency?: string;
  dateFrom?: string;
  dateTo?: string;
  /** Only payments through a checkout link (the Checkout Link Payments tab). */
  checkout?: boolean;
  defaultCurrency: string;
};

/** The table's view of a stored visibility: 0 active, 1 deleted, 2 archived (FreshBooks' terms). */
const viewOf = (vis: number | null) => (vis === 1 ? "deleted" : vis === 2 ? "archived" : "active");

export function filterPaymentList(rows: PaymentListRow[], f: PaymentListFilters): PaymentListRow[] {
  const q = f.q?.trim().toLowerCase() ?? "";
  const who = f.clientOrInvoice?.trim().toLowerCase() ?? "";
  return rows.filter((p) => {
    if (viewOf(Number(p.visibilityState ?? 0)) !== (f.view ?? "active")) return false;
    if (f.checkout && !p.checkout) return false;
    const invoice = (p.invoiceNumber ?? p.invoiceSourceId ?? "").toLowerCase();
    if (who && !p.clientName.toLowerCase().includes(who) && !invoice.includes(who)) return false;
    if (f.method && (p.type ?? "").toLowerCase() !== f.method.toLowerCase()) return false;
    if (
      f.currency &&
      (p.currencyCode || f.defaultCurrency).toUpperCase() !== f.currency.toUpperCase()
    )
      return false;
    if (f.dateFrom && !(p.date && p.date >= f.dateFrom)) return false;
    if (f.dateTo && !(p.date && p.date <= f.dateTo)) return false;
    if (q) {
      const fields = [
        p.clientName,
        p.invoiceNumber ?? p.invoiceSourceId ?? "",
        p.type ?? "",
        p.note,
        p.gatewayName,
        p.amount ?? "",
        p.currencyCode ?? "",
      ];
      if (!fields.some((v) => v.toLowerCase().includes(q))) return false;
    }
    return true;
  });
}

export type PaymentListSort = "client_invoice" | "date" | "type_gateway" | "amount";

export function sortPaymentList(
  rows: PaymentListRow[],
  key: PaymentListSort | null | undefined,
  dir: 1 | -1 = -1,
): PaymentListRow[] {
  const value = (p: PaymentListRow): string | number =>
    key === "client_invoice"
      ? p.clientName.toLowerCase()
      : key === "type_gateway"
        ? (p.type ?? "").toLowerCase()
        : key === "amount"
          ? Number(p.amount ?? 0)
          : (p.date ?? "");
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}
