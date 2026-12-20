import { fromMinor, toMinor } from "./business";
import { moneyDecimals } from "./money";

/**
 * The status shown for an online payment (Online Payments page). A refund recorded against a
 * Stripe or PayPal order sets its status to `refunded` or `partially_refunded` and keeps what was
 * given back in `raw_json.refunded_amount` (src/server/payments/refunds.ts). FreshBooks lists a
 * partly refunded payment as partially refunded, with the refund, not as refunded in full.
 */
export const ONLINE_STATUSES = [
  "All",
  "Succeeded",
  "Declined",
  "Pending",
  "Partially Refunded",
  "Refunded",
] as const;
export type OnlineStatus = Exclude<(typeof ONLINE_STATUSES)[number], "All"> | "Unknown";

/** Normalise a stored gateway/order status. Never invents "Paid" for unknown values. */
export function normalizeOnlineStatus(status: unknown, fallback: OnlineStatus): OnlineStatus {
  const st = String(status ?? "")
    .trim()
    .toLowerCase();
  if (!st) return fallback;
  if (["success", "succeeded", "paid", "complete", "completed", "captured", "settled"].includes(st))
    return "Succeeded";
  if (["declined", "failed", "failure", "error", "canceled", "cancelled"].includes(st))
    return "Declined";
  if (["pending", "processing", "authorized", "requires_action"].includes(st)) return "Pending";
  if (["partially_refunded", "partially refunded", "partial_refund"].includes(st))
    return "Partially Refunded";
  if (["refunded", "refund"].includes(st)) return "Refunded";
  return "Unknown";
}

/** The amount refunded on an order, from its raw JSON; null when none was recorded. */
export function refundedAmountOf(raw: Record<string, unknown> | null | undefined): string | null {
  const value = raw?.refunded_amount;
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? String(value) : null;
}

// ---------------------------------------------------------------------------
// The Online Payments list (GET /api/online-payments/list, src/server/ops/domain-list-pages.ts)
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;

/** One online transaction as the list shows it: a stored gateway order, or a recorded payment with gateway data. */
export type OnlineTx = {
  sourceId: string;
  paymentSourceId: string | null;
  invoiceSourceId: string | null;
  clientSourceId: string | null;
  gateway: string | null;
  chargeId: string | null;
  transactionDate: string | null;
  status: string | null;
  normalizedStatus: OnlineStatus;
  /** What was refunded, when the payment was refunded in full or in part. */
  refundedAmount: string | null;
  amount: string | null;
  feeAmount: string | null;
  netAmount: string | null;
  currencyCode: string | null;
  cardType: string | null;
  clientName: string;
  invoiceNumber: string | null;
  rawJson: Raw;
};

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

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

type Names = { clientName?: string | null; invoiceNumber?: string | null };

/** A stored gateway order (online_payment_orders) as a transaction. Only stored values; nothing is estimated. */
export function onlineTxFromOrder(
  o: {
    sourceId: string;
    paymentSourceId?: string | null;
    invoiceSourceId?: string | null;
    clientSourceId?: string | null;
    gateway?: string | null;
    chargeId?: string | null;
    transactionDate?: string | null;
    status?: string | null;
    amount?: string | null;
    feeAmount?: string | null;
    netAmount?: string | null;
    currencyCode?: string | null;
    cardType?: string | null;
    rawJson?: unknown;
  },
  names: Names = {},
): OnlineTx {
  const raw = parseMaybeJson(o.rawJson) ?? {};
  return {
    sourceId: o.sourceId,
    paymentSourceId: o.paymentSourceId ?? null,
    invoiceSourceId: o.invoiceSourceId ?? null,
    clientSourceId: o.clientSourceId ?? null,
    gateway: str(o.gateway),
    chargeId: str(o.chargeId),
    transactionDate: o.transactionDate ?? null,
    status: o.status ?? null,
    normalizedStatus: normalizeOnlineStatus(o.status, "Unknown"),
    refundedAmount: refundedAmountOf(raw),
    amount: o.amount ?? null,
    feeAmount: str(o.feeAmount),
    netAmount: str(o.netAmount),
    currencyCode: str(o.currencyCode),
    cardType: str(o.cardType) ?? str(raw.card_type) ?? str(raw.brand),
    clientName: names.clientName ?? "",
    invoiceNumber: names.invoiceNumber ?? null,
    rawJson: raw,
  };
}

/** A recorded payment that carries gateway data, as a transaction (books with no stored orders); null otherwise. */
export function onlineTxFromPayment(
  p: {
    sourceId: string;
    invoiceSourceId?: string | null;
    clientSourceId?: string | null;
    gateway?: string | null;
    orderId?: string | null;
    transactionId?: string | null;
    orderJson?: unknown;
    amount?: string | null;
    currencyCode?: string | null;
    date?: string | null;
    rawJson?: unknown;
  },
  names: Names = {},
): OnlineTx | null {
  const raw = parseMaybeJson(p.rawJson);
  const order = parseMaybeJson(p.orderJson) ?? parseMaybeJson(raw?.order);
  const gateway = str(p.gateway) ?? str(raw?.gateway);
  if (!gateway && !p.orderId && !order) return null;
  return {
    sourceId: String(p.orderId ?? order?.orderid ?? p.sourceId),
    paymentSourceId: p.sourceId,
    invoiceSourceId: p.invoiceSourceId ?? null,
    clientSourceId: p.clientSourceId ?? null,
    gateway,
    chargeId: str(order?.order_number) ?? str(p.transactionId),
    transactionDate: p.date ?? str(order?.created_at)?.slice(0, 10) ?? null,
    status: str(order?.status),
    // A recorded payment means the money was received.
    normalizedStatus: normalizeOnlineStatus(order?.status, "Succeeded"),
    refundedAmount: null,
    amount: p.amount ?? null,
    feeAmount: str(order?.fee) ?? str(raw?.fee),
    netAmount: null,
    currencyCode: str(p.currencyCode),
    cardType: str(order?.card_type) ?? str(raw?.card_type),
    clientName: names.clientName ?? "",
    invoiceNumber: names.invoiceNumber ?? null,
    rawJson: (order ?? raw ?? {}) as Raw,
  };
}

export type OnlineTxFilters = {
  /** A status tab ("All" or empty: every status). */
  status?: string;
  currency?: string;
  /** Client name, invoice number or transaction ID. */
  q?: string;
  dateFrom?: string;
  dateTo?: string;
};

/** The transactions the Online Payments list shows for these filters. */
export function filterOnlineTx<T extends OnlineTx>(rows: T[], f: OnlineTxFilters): T[] {
  const q = f.q?.trim().toLowerCase() ?? "";
  return rows.filter((tx) => {
    if (f.status && f.status !== "All" && tx.normalizedStatus !== f.status) return false;
    if (f.currency && tx.currencyCode !== f.currency) return false;
    if (q) {
      const invNum = (tx.invoiceNumber ?? tx.invoiceSourceId ?? "").toLowerCase();
      if (
        !tx.clientName.toLowerCase().includes(q) &&
        !invNum.includes(q) &&
        !(tx.chargeId ?? "").toLowerCase().includes(q)
      )
        return false;
    }
    if (f.dateFrom && (tx.transactionDate ?? "") < f.dateFrom) return false;
    if (f.dateTo && (tx.transactionDate ?? "") > f.dateTo) return false;
    return true;
  });
}

/** By transaction date, newest first unless `asc`. */
export function sortOnlineTx<T extends OnlineTx>(rows: T[], asc = false): T[] {
  return [...rows].sort((a, b) => {
    const da = a.transactionDate ?? "";
    const db = b.transactionDate ?? "";
    return asc ? da.localeCompare(db) : db.localeCompare(da);
  });
}

export type OnlineTxSummary = {
  count: number;
  statusCounts: Record<string, number>;
  currencies: string[];
  gateways: string[];
  /** Collected per currency (succeeded transactions only), summed in minor units. */
  totals: Array<{ currency: string; gross: number; fees: number; hasFees: boolean }>;
};

/** The overview card and the status tabs' counts, over every transaction. */
export function onlineTxSummary(rows: OnlineTx[]): OnlineTxSummary {
  const statusCounts: Record<string, number> = { All: rows.length };
  const currencies = new Set<string>();
  const gateways = new Set<string>();
  const sums = new Map<string, { gross: number; fees: number; hasFees: boolean }>();
  for (const tx of rows) {
    statusCounts[tx.normalizedStatus] = (statusCounts[tx.normalizedStatus] ?? 0) + 1;
    if (tx.currencyCode) currencies.add(tx.currencyCode);
    if (tx.gateway) gateways.add(tx.gateway);
    if (tx.normalizedStatus !== "Succeeded") continue;
    const cur = tx.currencyCode ?? "";
    const d = moneyDecimals(cur);
    const prev = sums.get(cur) ?? { gross: 0, fees: 0, hasFees: false };
    prev.gross += toMinor(tx.amount, d);
    if (tx.feeAmount !== null && tx.feeAmount !== undefined) {
      prev.fees += toMinor(tx.feeAmount, d);
      prev.hasFees = true;
    }
    sums.set(cur, prev);
  }
  return {
    count: rows.length,
    statusCounts,
    currencies: [...currencies].sort(),
    gateways: [...gateways],
    totals: [...sums.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([currency, t]) => ({
        currency,
        gross: fromMinor(t.gross, moneyDecimals(currency)),
        fees: fromMinor(t.fees, moneyDecimals(currency)),
        hasFees: t.hasFees,
      })),
  };
}
