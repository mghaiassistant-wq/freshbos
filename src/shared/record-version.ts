/**
 * Optimistic concurrency for edit forms: a record's version is a hash of the record as the API
 * returns it (GET /api/resources/:resource/:id answers it as `version`). An edit form sends the
 * version it loaded as `expectedVersion`; when the record changed since (another tab, another
 * person, a payment), the save is refused with 409 instead of silently overwriting that change.
 */

/**
 * The body key a new-document form sends with one id per document, so a repeated create (Save
 * clicked twice) makes one record (src/server/ops/domain-resources.ts create).
 */
export const CLIENT_REQUEST_ID_KEY = "clientRequestId";

/** The body key an edit form sends with the version it loaded. */
export const EXPECTED_VERSION_KEY = "expectedVersion";

/** JSON with object keys sorted, so the same record always hashes the same. */
function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

/** A short version token for a record: two 32-bit FNV-1a hashes of its stable JSON. */
export function recordVersion(record: unknown): string {
  const text = stableJson(record);
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

const NOUNS: Record<string, string> = {
  invoices: "invoice",
  estimates: "estimate",
  creditNotes: "credit note",
  recurringProfiles: "recurring template",
  clients: "client",
  expenses: "expense",
  bills: "bill",
  projects: "project",
  items: "item",
  payments: "payment",
  otherIncomes: "income entry",
};

/** The 409 message for a stale save. */
export function editConflictMessage(resource: string): string {
  const noun = NOUNS[resource] ?? "record";
  return `This ${noun} was changed somewhere else (another tab or another person) after you opened it, so your edits weren't saved. Reload to see the latest version, then make your changes again.`;
}
