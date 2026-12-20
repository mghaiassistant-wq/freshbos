/**
 * Saving a client's card or bank account without charging it (FreshBooks Advanced Payments: a card
 * on file for AutoPay; the client's "Manage Payments → Update Credit Card",
 * https://support.freshbooks.com/hc/en-us/articles/115003957367).
 *
 * - The client starts it from their client account ("Add a payment method" / "Update payment
 *   method"), or from the link in the "Request card details" email the owner sends
 *   (src/server/ops/card-setup.ts). Either way it's a Stripe Checkout in setup mode
 *   (https://docs.stripe.com/payments/checkout/save-and-reuse): Stripe collects the details and makes
 *   a SetupIntent on the client's Stripe customer; nothing is charged and no card number reaches
 *   Freshbos.
 * - Bank accounts (ACH, Canadian PAD, SEPA Direct Debit) are offered by Checkout when the owner
 *   turned them on in Stripe for the client's currency; the client accepts the mandate on Stripe's
 *   page, and its id is kept with the account. Otherwise it's cards only.
 * - The method is recorded once, as the client's saved method for AutoPay (it replaces the one
 *   before, which is detached in Stripe), from whichever comes first: `checkout.session.completed`,
 *   `setup_intent.succeeded` (a bank account verified by micro-deposits days later), the client's
 *   return to their account page, or the alarm (runCardSetupReconcileStep) when a webhook was missed.
 *   The `setup:<SetupIntent id>` marker makes it once-only.
 */
import { BUSINESS_METADATA_KEY } from "../stripe";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { clients, stripeCardSetups } from "../../db/schema";
import { inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import {
  createStripeCustomer,
  createStripeSetupCheckoutSession,
  getStripeSetupCheckoutSession,
  getStripeSetupIntent,
  savedMethodFromSetupIntent,
} from "../stripe";
import type { StripeConfig } from "../stripe";
import { cardLabel, detachReplacedMethod, getSavedCard, storeSavedCard } from "./saved-cards";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type CardSetupDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  recordEvent: RecordEvent;
};

export const CARD_SETUP_KIND = "card_setup";

/** First look at a new setup in Stripe, if no webhook settled it by then. */
export const CARD_SETUP_FIRST_CHECK_MS = 60 * 60 * 1000;
/** A bank account waiting for micro-deposits is looked at again this often. */
const VERIFYING_CHECK_MS = 6 * 60 * 60 * 1000;
/** After Stripe couldn't be reached. */
const RETRY_CHECK_MS = 60 * 60 * 1000;
/** Stop looking at a bank account that was never verified after this long. */
const VERIFYING_GIVE_UP_MS = 14 * 24 * 60 * 60 * 1000;
const BATCH = 10;

type ClientRow = typeof clients.$inferSelect;

/** The Stripe customer Freshbos already has for the client: its saved method's, or a setup's. */
export function stripeCustomerFor(db: DatabaseClient, clientSourceId: string): string | null {
  const saved = getSavedCard(db, clientSourceId);
  if (saved?.customerId) return saved.customerId;
  const setup = db
    .select({ customerId: stripeCardSetups.customerId })
    .from(stripeCardSetups)
    .where(eq(stripeCardSetups.clientSourceId, clientSourceId))
    .orderBy(desc(stripeCardSetups.createdAt))
    .get();
  return setup?.customerId ?? null;
}

/** A bank account the client saved is still waiting for Stripe to verify it (micro-deposits). */
export function hasVerifyingSetup(db: DatabaseClient, clientSourceId: string): boolean {
  return Boolean(
    db
      .select({ id: stripeCardSetups.sessionId })
      .from(stripeCardSetups)
      .where(
        and(
          eq(stripeCardSetups.clientSourceId, clientSourceId),
          eq(stripeCardSetups.status, "verifying"),
        ),
      )
      .get(),
  );
}

/** A setup the client started this recently, still open in Stripe, is reused for a new click. */
export const CARD_SETUP_REUSE_MS = 30 * 60 * 1000;
/** …as long as Stripe keeps it open at least this much longer. */
const REUSE_MIN_LEFT_MS = 10 * 60 * 1000;

type StartCardSetupInput = {
  client: ClientRow;
  currency: string;
  successUrl: string;
  cancelUrl: string;
  locale?: string | null;
  businessName?: string | null;
  payerType?: "personal" | "business";
  /** Who started it, for the event log: "client" or "owner-request". */
  startedBy: string;
  /** The browser's id for this click: a retry of it gets the same Checkout from Stripe. */
  requestId?: string | null;
  now?: number;
};

/** Setups being started right now, per database and client: a second click joins the first. */
const startingSetups = new WeakMap<
  DatabaseClient,
  Map<string, Promise<{ id: string; url: string }>>
>();

/**
 * Starts a setup-mode Checkout for the client: makes their Stripe customer when they have none,
 * and remembers the session so a missed webhook is caught. Throws when Stripe refuses.
 *
 * Idempotent per client: requests that arrive while one is being made share its answer, and a
 * session started in the last CARD_SETUP_REUSE_MS that's still open in Stripe is reused. Several
 * clicks at once used to make Stripe refuse the duplicates (they shared the customer's idempotency
 * key while the first was still running).
 */
export function startCardSetup(
  deps: CardSetupDeps,
  stripe: StripeConfig,
  input: StartCardSetupInput,
): Promise<{ id: string; url: string }> {
  let running = startingSetups.get(deps.db);
  if (!running) {
    running = new Map();
    startingSetups.set(deps.db, running);
  }
  const key = input.client.sourceId;
  const existing = running.get(key);
  if (existing) return existing;
  const started = startCardSetupOnce(deps, stripe, input).finally(() => running.delete(key));
  running.set(key, started);
  return started;
}

/** The client's recent setup that Stripe still has open, with its page's address, or null. */
async function reusableOpenSetup(
  deps: CardSetupDeps,
  stripe: StripeConfig,
  clientSourceId: string,
  now: number,
): Promise<{ id: string; url: string } | null> {
  const row = deps.db
    .select()
    .from(stripeCardSetups)
    .where(
      and(eq(stripeCardSetups.clientSourceId, clientSourceId), eq(stripeCardSetups.status, "open")),
    )
    .orderBy(desc(stripeCardSetups.createdAt))
    .get();
  if (!row || now - Date.parse(row.createdAt) > CARD_SETUP_REUSE_MS) return null;
  try {
    const session = await getStripeSetupCheckoutSession(stripe, row.sessionId);
    const expires = typeof session?.expires_at === "number" ? session.expires_at * 1000 : 0;
    if (
      session?.status === "open" &&
      typeof session.url === "string" &&
      expires - now > REUSE_MIN_LEFT_MS
    )
      return { id: row.sessionId, url: session.url };
  } catch {
    // Stripe couldn't be read: start a new one.
  }
  return null;
}

async function startCardSetupOnce(
  deps: CardSetupDeps,
  stripe: StripeConfig,
  input: StartCardSetupInput,
): Promise<{ id: string; url: string }> {
  const { db } = deps;
  const { client } = input;
  const reused = await reusableOpenSetup(deps, stripe, client.sourceId, input.now ?? Date.now());
  if (reused) return reused;
  let customerId = stripeCustomerFor(db, client.sourceId);
  if (!customerId) {
    const name =
      client.organization || [client.firstName, client.lastName].filter(Boolean).join(" ") || null;
    customerId = await createStripeCustomer(stripe, {
      name,
      email: client.email || null,
      // A retry within Stripe's idempotency window returns the same customer.
      idempotencyKey: `freshbos-customer-${client.sourceId}`,
      metadata: { freshbos_client_source_id: client.sourceId },
    });
  }
  const session = await createStripeSetupCheckoutSession(stripe, {
    currency: input.currency,
    customerId,
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    locale: input.locale,
    description: input.businessName
      ? `Payment details for automatic payments to ${input.businessName}`
      : "Payment details for automatic payments",
    payerType: input.payerType,
    metadata: { freshbos_kind: CARD_SETUP_KIND, client_source_id: client.sourceId },
    ...(input.requestId
      ? { idempotencyKey: `freshbos-card-setup-${client.sourceId}-${input.requestId}` }
      : {}),
  });
  const now = input.now ?? Date.now();
  const iso = new Date(now).toISOString();
  db.insert(stripeCardSetups)
    .values({
      sessionId: session.id,
      clientSourceId: client.sourceId,
      customerId,
      status: "open",
      setupIntentId: null,
      checkAt: now + CARD_SETUP_FIRST_CHECK_MS,
      createdAt: iso,
      updatedAt: iso,
    })
    .onConflictDoNothing()
    .run();
  deps.recordEvent("clients.card_setup_started", "card-setup", {
    clientSourceId: client.sourceId,
    checkoutSessionId: session.id,
    startedBy: input.startedBy,
  });
  return { id: session.id, url: session.url };
}

function updateSetup(
  db: DatabaseClient,
  where: { sessionId?: string | null; setupIntentId?: string | null },
  patch: Partial<typeof stripeCardSetups.$inferInsert>,
) {
  const set = { ...patch, updatedAt: new Date().toISOString() };
  if (where.sessionId)
    db.update(stripeCardSetups)
      .set(set)
      .where(eq(stripeCardSetups.sessionId, where.sessionId))
      .run();
  else if (where.setupIntentId)
    db.update(stripeCardSetups)
      .set(set)
      .where(eq(stripeCardSetups.setupIntentId, where.setupIntentId))
      .run();
}

/** A SetupIntent that failed (`setup_intent.setup_failed`: a bank account that couldn't be verified). */
export function markSetupIntentFailed(db: DatabaseClient, setupIntentId: string): void {
  updateSetup(db, { setupIntentId }, { status: "failed", checkAt: null });
}

export type SetupRecordResult = "saved" | "duplicate" | "verifying" | "failed" | "ignored";

/**
 * Records the method a SetupIntent saved (`payment_method` expanded) as the client's saved method
 * for AutoPay. Once-only per SetupIntent. A bank account still being verified is "verifying" and
 * recorded when `setup_intent.succeeded` (or the alarm) finds it succeeded.
 */
export async function recordCardSetupIntent(
  deps: CardSetupDeps,
  stripe: StripeConfig | null,
  intent: Record<string, any>,
  opts: { sessionId?: string | null; actor: string; now?: number },
): Promise<SetupRecordResult> {
  const { db, sqlite, recordEvent } = deps;
  const meta = intent.metadata && typeof intent.metadata === "object" ? intent.metadata : {};
  if (meta.freshbos_kind !== CARD_SETUP_KIND) return "ignored";
  const setupIntentId = typeof intent.id === "string" ? intent.id : "";
  if (!setupIntentId) return "ignored";
  const now = opts.now ?? Date.now();
  if (opts.sessionId) updateSetup(db, { sessionId: opts.sessionId }, { setupIntentId });
  // The setup's own row names the client (moved when two clients were merged); else the metadata.
  const row = db
    .select({ clientSourceId: stripeCardSetups.clientSourceId })
    .from(stripeCardSetups)
    .where(eq(stripeCardSetups.setupIntentId, setupIntentId))
    .get();
  // A setup with no business named (#826): only one this business started (its row, by session or
  // SetupIntent), never another business's client with the same id.
  if (!row && !meta[BUSINESS_METADATA_KEY]) {
    const bySession = opts.sessionId
      ? db
          .select({ id: stripeCardSetups.sessionId })
          .from(stripeCardSetups)
          .where(eq(stripeCardSetups.sessionId, opts.sessionId))
          .get()
      : undefined;
    if (!bySession) return "ignored";
  }
  const clientSourceId =
    row?.clientSourceId ?? (typeof meta.client_source_id === "string" ? meta.client_source_id : "");
  if (!clientSourceId) return "ignored";
  const status = String(intent.status ?? "");
  if (status === "processing" || status === "requires_action") {
    // A bank account verified by micro-deposits: setup_intent.succeeded comes days later.
    updateSetup(
      db,
      { sessionId: opts.sessionId, setupIntentId },
      { status: "verifying", checkAt: now + VERIFYING_CHECK_MS },
    );
    return "verifying";
  }
  if (status !== "succeeded") {
    if (status === "canceled" || status === "requires_payment_method") {
      updateSetup(
        db,
        { sessionId: opts.sessionId, setupIntentId },
        { status: "failed", checkAt: null },
      );
      return "failed";
    }
    return "ignored";
  }
  const method = savedMethodFromSetupIntent(intent);
  if (!method) {
    updateSetup(
      db,
      { sessionId: opts.sessionId, setupIntentId },
      { status: "failed", checkAt: null },
    );
    recordEvent("stripe.card_not_saved", opts.actor, {
      clientSourceId,
      setupIntentId,
      message: "The payment method can't be used for automatic payments.",
    });
    return "failed";
  }
  const outcome = inTransaction(db, () => {
    if (!recordStripeEventOnce(sqlite, `setup:${setupIntentId}`, "setup_intent.succeeded")) {
      updateSetup(
        db,
        { sessionId: opts.sessionId, setupIntentId },
        { status: "saved", checkAt: null },
      );
      return { result: "duplicate" as const, replaced: null };
    }
    updateSetup(
      db,
      { sessionId: opts.sessionId, setupIntentId },
      { status: "saved", checkAt: null },
    );
    const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
    // The client was deleted since: nothing to save it on.
    if (!client || (client.visibilityState ?? 0) === 1)
      return { result: "ignored" as const, replaced: null };
    const replaced = storeSavedCard(db, clientSourceId, method);
    recordEvent("clients.card_saved", opts.actor, {
      clientSourceId,
      card: cardLabel(method),
      withoutPayment: true,
      ...(replaced ? { replaced: cardLabel(replaced) } : {}),
    });
    return { result: "saved" as const, replaced };
  });
  // The method it replaced is taken off the Stripe customer too, as when it's removed.
  await detachReplacedMethod(stripe, recordEvent, opts.actor, clientSourceId, outcome.replaced);
  return outcome.result;
}

/**
 * Settles a setup by its id (a webhook carries the SetupIntent with its payment method as an id,
 * so it's read again with the method). Throws when Stripe can't be reached.
 */
export async function settleSetupIntent(
  deps: CardSetupDeps,
  stripe: StripeConfig,
  setupIntentId: string,
  opts: { sessionId?: string | null; actor: string },
): Promise<SetupRecordResult> {
  if (isSetupRecorded(deps.sqlite, setupIntentId)) {
    updateSetup(
      deps.db,
      { sessionId: opts.sessionId, setupIntentId },
      { setupIntentId, status: "saved", checkAt: null },
    );
    return "duplicate";
  }
  const intent = await getStripeSetupIntent(stripe, setupIntentId);
  if (!intent) return "ignored";
  return recordCardSetupIntent(deps, stripe, intent, opts);
}

export function isSetupRecorded(sqlite: SqliteDatabase, setupIntentId: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(`setup:${setupIntentId}`),
  );
}

export type SetupSessionState = SetupRecordResult | "open" | "expired";

/**
 * Reads a setup Checkout from Stripe and settles it: a completed one is recorded now (as the
 * webhook would), an expired one is forgotten. Throws when Stripe can't be reached.
 */
export async function settleCardSetupSession(
  deps: CardSetupDeps,
  stripe: StripeConfig,
  sessionId: string,
  opts: { actor: string; now?: number },
): Promise<SetupSessionState> {
  const now = opts.now ?? Date.now();
  const session = await getStripeSetupCheckoutSession(stripe, sessionId);
  if (!session) {
    updateSetup(deps.db, { sessionId }, { status: "expired", checkAt: null });
    return "expired";
  }
  if (session.status === "complete") {
    const intent = session.setup_intent;
    if (intent && typeof intent === "object") {
      // The session's metadata names the client when the SetupIntent's doesn't (a session made by hand).
      const meta = { ...(session.metadata ?? {}), ...(intent.metadata ?? {}) };
      return recordCardSetupIntent(
        deps,
        stripe,
        { ...intent, metadata: meta },
        {
          sessionId,
          actor: opts.actor,
          now,
        },
      );
    }
    if (typeof intent === "string")
      return settleSetupIntent(deps, stripe, intent, { sessionId, actor: opts.actor });
    return "ignored";
  }
  if (session.status === "open") {
    const expires = typeof session.expires_at === "number" ? session.expires_at * 1000 : 0;
    // Look again just after Stripe expires it; the client may finish until then.
    updateSetup(
      deps.db,
      { sessionId },
      { checkAt: Math.max(now + RETRY_CHECK_MS, expires + 60_000) },
    );
    return "open";
  }
  updateSetup(deps.db, { sessionId }, { status: "expired", checkAt: null });
  return "expired";
}

/** The client's most recent setup that isn't settled yet ("open" or "verifying"), if any. */
export function latestPendingSetup(db: DatabaseClient, clientSourceId: string) {
  return (
    db
      .select()
      .from(stripeCardSetups)
      .where(
        and(
          eq(stripeCardSetups.clientSourceId, clientSourceId),
          inArray(stripeCardSetups.status, ["open", "verifying"]),
        ),
      )
      .orderBy(desc(stripeCardSetups.createdAt))
      .get() ?? null
  );
}

const PENDING = inArray(stripeCardSetups.status, ["open", "verifying"]);

/** When an unsettled setup is next due a look (epoch ms), or null. */
export function cardSetupPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  const row = db
    .select({ at: sql<number | null>`MIN(COALESCE(${stripeCardSetups.checkAt}, 0))` })
    .from(stripeCardSetups)
    .where(PENDING)
    .get();
  if (!row || row.at === null || row.at === undefined) return null;
  return Math.max(Number(row.at), now);
}

/**
 * Alarm step: reads the setups that are due from Stripe, records the completed ones and forgets the
 * expired ones. Returns when to run next (epoch ms) or null. Never throws.
 */
export async function runCardSetupReconcileStep(
  deps: CardSetupDeps & { stripe: StripeConfig | null },
  opts: { now?: number } = {},
): Promise<number | null> {
  const { db, stripe } = deps;
  if (!stripe) return null;
  const now = opts.now ?? Date.now();
  try {
    const due = db
      .select()
      .from(stripeCardSetups)
      .where(and(PENDING, sql`COALESCE(${stripeCardSetups.checkAt}, 0) <= ${now}`))
      .orderBy(sql`COALESCE(${stripeCardSetups.checkAt}, 0)`)
      .limit(BATCH)
      .all();
    for (const row of due) {
      try {
        // A bank account never verified: stop looking (the client can start again).
        if (row.status === "verifying" && now - Date.parse(row.createdAt) > VERIFYING_GIVE_UP_MS) {
          updateSetup(db, { sessionId: row.sessionId }, { status: "failed", checkAt: null });
          continue;
        }
        const result = await settleCardSetupSession(deps, stripe, row.sessionId, {
          actor: "stripe-reconcile",
          now,
        });
        if (result === "saved")
          deps.recordEvent("stripe.card_setup_reconciled", "stripe-reconcile", {
            clientSourceId: row.clientSourceId,
            checkoutSessionId: row.sessionId,
          });
        // Recorded before (a duplicate) or not ours: settled either way.
        if (result === "duplicate" || result === "ignored")
          updateSetup(
            db,
            { sessionId: row.sessionId },
            {
              status: result === "duplicate" ? "saved" : "failed",
              checkAt: null,
            },
          );
      } catch (err) {
        deps.recordEvent("stripe.card_setup_reconcile_failed", "stripe-reconcile", {
          checkoutSessionId: row.sessionId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        updateSetup(db, { sessionId: row.sessionId }, { checkAt: now + RETRY_CHECK_MS });
      }
    }
    return cardSetupPendingAt(db, now);
  } catch (err) {
    console.error("[Freshbos] Reconciling Stripe card setups failed", err);
    return null;
  }
}
