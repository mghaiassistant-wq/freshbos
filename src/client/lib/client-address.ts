/** Billing and shipping address fields of a client's raw JSON, in the same order. */
const PARTS = ["street", "street2", "city", "province", "code", "country"] as const;

/**
 * Whether the Edit Client form shows "Same as billing address" on: no shipping address at all, or
 * one that matches the billing address field for field (saving with the toggle on copies it in).
 */
export function shippingSameAsBilling(raw: Record<string, unknown>): boolean {
  const v = (key: string) => String(raw[key] ?? "").trim();
  if (PARTS.every((p) => !v(`s_${p}`))) return true;
  return PARTS.every((p) => v(`s_${p}`) === v(`p_${p}`));
}
