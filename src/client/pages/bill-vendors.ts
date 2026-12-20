/** Which bills and expenses are a vendor's, and the vendor's contact name (the Vendors page). */

type Row = { sourceId: string; title?: string | null; rawJson?: unknown; raw_json?: unknown };

function rawOf(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== "object") return {};
  const r = row as Record<string, unknown>;
  const raw = r.rawJson ?? r.raw_json;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

const norm = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

/**
 * A bill is the vendor's when its vendor ID is the vendor's. Only a bill with no vendor ID (an
 * older import) is matched by the vendor name it carries. The bill number is never used.
 */
export function billVendorMatches(bill: unknown, vendor: Row): boolean {
  const id = (bill as { vendorSourceId?: string | number | null }).vendorSourceId;
  if (id !== null && id !== undefined && id !== "") return String(id) === String(vendor.sourceId);
  const raw = rawOf(bill);
  const billVendor = norm(raw.vendor ?? raw.vendor_name);
  const vendorName = norm(vendor.title ?? rawOf(vendor).vendor_name);
  return Boolean(billVendor && vendorName && billVendor === vendorName);
}

/** An expense is the vendor's when its merchant is the vendor's name (expenses keep no vendor ID). */
export function expenseVendorMatches(expense: { vendor?: string | null }, vendor: Row): boolean {
  const name = norm(vendor.title ?? rawOf(vendor).vendor_name);
  return Boolean(name) && norm(expense.vendor) === name;
}

/** A vendor's primary contact: one name, or first and last names (older vendors and imports). */
export function vendorContactName(vendor: unknown): string {
  const raw = rawOf(vendor);
  const whole = String(raw.primary_contact_name ?? "").trim();
  if (whole) return whole;
  return [raw.primary_contact_first_name, raw.primary_contact_last_name]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(" ");
}
