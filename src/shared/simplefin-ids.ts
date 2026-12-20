/**
 * Freshbos ids for SimpleFIN accounts and transactions (#309). SimpleFIN bridges may use any text
 * as an id ("Demo Checking" on the demo bridge), and ids with spaces or punctuation are fragile in
 * URLs, logs, CSV exports and API scripts. An id part that is already URL-safe is kept as is (real
 * bridges send ids like `ACT-1234abcd`); anything else becomes `b64.` + its base64url form. The
 * mapping is one-to-one: a safe id that happens to start with `b64.` is encoded too.
 *
 * The SimpleFIN account id is also kept in bank_connections.raw_json.simplefinAccountId, and the
 * transaction's own id in bank_transactions.raw_json.raw.id. Migration 38 renamed older ids.
 */

const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const ENCODED_PREFIX = "b64.";

function base64Url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A SimpleFIN id as it appears inside a Freshbos id: URL-safe, and different for different ids. */
export function simplefinIdPart(id: string): string {
  if (id && SAFE_ID.test(id) && !id.startsWith(ENCODED_PREFIX)) return id;
  return `${ENCODED_PREFIX}${base64Url(id)}`;
}

/** The bank connection id of a SimpleFIN account. */
export function simplefinConnectionId(accountId: string): string {
  return `simplefin-${simplefinIdPart(accountId)}`;
}

/** The bank transaction id of a SimpleFIN transaction. */
export function simplefinTransactionId(accountId: string, transactionId: string): string {
  return `sfin-${simplefinIdPart(accountId)}-${simplefinIdPart(transactionId)}`;
}

/** The ids used before #309 (the SimpleFIN ids as they were), to find rows an older version stored. */
export function legacySimplefinConnectionId(accountId: string): string {
  return `simplefin-${accountId}`;
}

export function legacySimplefinTransactionId(accountId: string, transactionId: string): string {
  return `sfin-${accountId}-${transactionId}`;
}
