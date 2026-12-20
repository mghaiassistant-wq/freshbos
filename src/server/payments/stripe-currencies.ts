/**
 * The currencies the connected Stripe account can charge (#461).
 *
 * Stripe doesn't list an account's presentment currencies directly: they are the
 * `supported_payment_currencies` of the account's country (GET /v1/account, then
 * GET /v1/country_specs/{country}). They're read when Stripe is connected, again once a day in the
 * Durable Object's alarm, and on the `account.updated` webhook, and cached in Settings → Payments
 * (`payments.stripeAccount`) with when they were fetched.
 *
 * Unknown (never fetched, the fetch failed, or a different key than the one they were read with)
 * never blocks a payment: only a currency known to be missing from the list does.
 */
import { and, isNotNull, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients, invoices } from "../../db/schema";
import { readSettings, writeSettingsSection } from "../settings-store";
import { getStripeAccountCountry, getStripeCountryCurrencies } from "../stripe";
import type { StripeConfig } from "../stripe";

/** A day between refreshes; an hour before trying again after a failed one. */
export const STRIPE_CURRENCIES_REFRESH_MS = 24 * 60 * 60 * 1000;
export const STRIPE_CURRENCIES_RETRY_MS = 60 * 60 * 1000;

export type StripeAccountCurrencies = {
  /** Which key (and API base) the list belongs to: a short non-reversible hash, never the key. */
  keyId: string;
  /** ISO country of the Stripe account, e.g. "US". */
  country: string | null;
  /** Upper-case ISO currency codes the account can charge, or null when not known. */
  currencies: string[] | null;
  /** When the list was last read from Stripe (ms), or null. */
  fetchedAt: number | null;
  /** When it was last tried (ms). */
  checkedAt: number;
  /** Why the last try failed, or null. */
  error: string | null;
};

/** The reason code an invoice can't be paid by card in its currency. */
export const CURRENCY_UNSUPPORTED = "currency_unsupported" as const;

/** FNV-1a of the key and API base: tells a cached list from another account's without storing the key. */
export function stripeKeyId(config: Pick<StripeConfig, "secretKey" | "apiBase">): string {
  const text = `${config.secretKey}|${config.apiBase ?? ""}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function stored(db: DatabaseClient): StripeAccountCurrencies | null {
  const payments = (readSettings(db) as Record<string, any>).payments;
  const s = payments?.stripeAccount;
  if (!s || typeof s !== "object" || typeof s.keyId !== "string") return null;
  return {
    keyId: s.keyId,
    country: typeof s.country === "string" ? s.country : null,
    currencies: Array.isArray(s.currencies)
      ? s.currencies.filter((c: unknown): c is string => typeof c === "string")
      : null,
    fetchedAt: typeof s.fetchedAt === "number" ? s.fetchedAt : null,
    checkedAt: typeof s.checkedAt === "number" ? s.checkedAt : 0,
    error: typeof s.error === "string" ? s.error : null,
  };
}

/** The cached list for this Stripe config, or null when there is none for this key. */
export function stripeAccountCurrencies(
  db: DatabaseClient,
  config: StripeConfig | null,
): StripeAccountCurrencies | null {
  if (!config) return null;
  const s = stored(db);
  return s && s.keyId === stripeKeyId(config) ? s : null;
}

/**
 * False only when the account's currency list is known and doesn't have this currency. True when it
 * does, and when the list isn't known (today's behaviour: let Stripe decide).
 */
export function stripeCanCharge(
  db: DatabaseClient,
  config: StripeConfig | null,
  currency: string | null | undefined,
): boolean {
  const list = stripeAccountCurrencies(db, config)?.currencies;
  const code = String(currency ?? "")
    .trim()
    .toUpperCase();
  if (!list || !code) return true;
  return list.includes(code);
}

/** The owner-facing reason a charge in this currency isn't attempted, or null when it may be. */
export function stripeCurrencyProblem(
  db: DatabaseClient,
  config: StripeConfig | null,
  currency: string | null | undefined,
): string | null {
  if (stripeCanCharge(db, config, currency)) return null;
  const code = String(currency).trim().toUpperCase();
  return `Your Stripe account can't take payments in ${code}. Add the currency in Stripe, or ask the client to pay another way.`;
}

/** What the client sees instead of the card button. */
export function currencyUnsupportedMessage(currency: string): string {
  return `Online payment isn't available for ${currency.toUpperCase()} invoices. Contact the business to pay another way.`;
}

/** Reads the account's country and currencies from Stripe and caches them. Never throws. */
export async function refreshStripeAccountCurrencies(
  db: DatabaseClient,
  config: StripeConfig,
  now = Date.now(),
): Promise<StripeAccountCurrencies> {
  const keyId = stripeKeyId(config);
  const prior = stripeAccountCurrencies(db, config);
  let next: StripeAccountCurrencies;
  try {
    const account = await getStripeAccountCountry(config);
    if (!account.country) throw new Error("Stripe didn't say which country the account is in");
    const currencies = await getStripeCountryCurrencies(config, account.country);
    const list = new Set(currencies.map((c) => c.toUpperCase()));
    if (account.defaultCurrency) list.add(account.defaultCurrency.toUpperCase());
    next = {
      keyId,
      country: account.country.toUpperCase(),
      currencies: [...list].sort(),
      fetchedAt: now,
      checkedAt: now,
      error: null,
    };
  } catch (err) {
    // Keep a list read earlier with the same key: it's still the best answer there is.
    next = {
      keyId,
      country: prior?.country ?? null,
      currencies: prior?.currencies ?? null,
      fetchedAt: prior?.fetchedAt ?? null,
      checkedAt: now,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    };
  }
  writeSettingsSection(db, "payments", { stripeAccount: next });
  return next;
}

/** When the cached list is next due a refresh, or null without Stripe. */
export function stripeCurrenciesPendingAt(
  db: DatabaseClient,
  config: StripeConfig | null,
  now = Date.now(),
): number | null {
  if (!config) return null;
  const s = stripeAccountCurrencies(db, config);
  if (!s) return now;
  if (!s.currencies || s.error) return Math.max(now, s.checkedAt + STRIPE_CURRENCIES_RETRY_MS);
  return Math.max(now, (s.fetchedAt ?? 0) + STRIPE_CURRENCIES_REFRESH_MS);
}

/** The alarm's step: refreshes the list when it's due. Returns when to run next. Never throws. */
export async function runStripeCurrenciesStep(
  db: DatabaseClient,
  config: StripeConfig | null,
  now = Date.now(),
): Promise<number | null> {
  try {
    const due = stripeCurrenciesPendingAt(db, config, now);
    if (due === null || !config) return null;
    if (due <= now) await refreshStripeAccountCurrencies(db, config, now);
    return stripeCurrenciesPendingAt(db, config, now + 1);
  } catch {
    return null;
  }
}

export type StripeCurrencyWarning = {
  /** Currencies of open invoices and clients the account can't charge. */
  currencies: string[];
  openInvoices: number;
  clients: number;
};

/**
 * Settings → Payments: the currencies of open invoices and active clients that the Stripe account
 * can't charge, or null when there are none (or the account's list isn't known).
 */
export function stripeCurrencyWarning(
  db: DatabaseClient,
  config: StripeConfig | null,
  baseCurrency: string,
): StripeCurrencyWarning | null {
  const list = stripeAccountCurrencies(db, config)?.currencies;
  if (!list) return null;
  const supported = new Set(list);
  const base = baseCurrency.toUpperCase();
  const invoiceRows = db
    .select({
      currency: sql<string>`upper(coalesce(nullif(${invoices.currencyCode}, ''), ${base}))`,
      n: sql<number>`count(*)`,
    })
    .from(invoices)
    .where(
      and(
        sql`coalesce(${invoices.visibilityState}, 0) = 0`,
        sql`cast(coalesce(nullif(${invoices.outstanding}, ''), '0') as real) > 0`,
        sql`lower(coalesce(${invoices.v3Status}, '')) <> 'draft'`,
        sql`lower(coalesce(${invoices.displayStatus}, '')) <> 'draft'`,
        sql`coalesce(${invoices.status}, '') <> '1'`,
      ),
    )
    .groupBy(sql`1`)
    .all();
  const clientRows = db
    .select({
      currency: sql<string>`upper(${clients.currencyCode})`,
      n: sql<number>`count(*)`,
    })
    .from(clients)
    .where(
      and(
        isNotNull(clients.currencyCode),
        sql`${clients.currencyCode} <> ''`,
        sql`coalesce(${clients.visibilityState}, 0) = 0`,
      ),
    )
    .groupBy(sql`1`)
    .all();
  const missing = new Set<string>();
  let openInvoices = 0;
  let clientCount = 0;
  for (const r of invoiceRows)
    if (!supported.has(r.currency)) {
      missing.add(r.currency);
      openInvoices += Number(r.n);
    }
  for (const r of clientRows)
    if (!supported.has(r.currency)) {
      missing.add(r.currency);
      clientCount += Number(r.n);
    }
  if (missing.size === 0) return null;
  return { currencies: [...missing].sort(), openInvoices, clients: clientCount };
}
