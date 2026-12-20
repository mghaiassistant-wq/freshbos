/**
 * Per-project settings kept on the project's raw JSON (#578), read by the server and the client:
 * - `expense_markup_percent`: the markup new expenses on the project start with (FreshBooks: a
 *   project's default markup for rebilled expenses). Each expense keeps its own markup after that.
 * - `service_budgets`: an hours budget per service (service source id → hours), shown on the
 *   project's Services & Rates tab against the hours logged to each service.
 */

export const MAX_MARKUP_PERCENT = 1000;
export const MAX_SERVICE_BUDGET_HOURS = 100000;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v.trim()) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? n : Number.NaN;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function rawOf(project: unknown): Record<string, unknown> {
  if (!project || typeof project !== "object") return {};
  const p = project as Record<string, unknown>;
  const raw = p.rawJson;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : p;
}

/** The project's default expense markup percent (0 when not set). */
export function projectExpenseMarkup(project: unknown): number {
  const n = num(rawOf(project).expense_markup_percent);
  return n > 0 ? round2(n) : 0;
}

/** The project's hours budget per service (service source id → hours), positive budgets only. */
export function projectServiceBudgets(project: unknown): Record<string, number> {
  const value = rawOf(project).service_budgets;
  const out: Record<string, number> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, hours] of Object.entries(value)) {
    const h = num(hours);
    if (id && h > 0) out[id] = round2(h);
  }
  return out;
}

/** A markup percent from a form or API body, or an error message. Blank = 0. */
export function parseMarkupPercent(value: unknown): number | string {
  if (value === null || value === undefined || value === "") return 0;
  const n = num(value);
  if (!Number.isFinite(n) || n < 0 || n > MAX_MARKUP_PERCENT)
    return `Markup must be between 0 and ${MAX_MARKUP_PERCENT}%`;
  return round2(n);
}

/**
 * Service budgets from an API body (`{ [serviceSourceId]: hours }` or
 * `[{ serviceSourceId, hours }]`), or an error message. Blank or 0 hours removes a budget.
 */
export function parseServiceBudgets(value: unknown): Record<string, number> | string {
  if (value === null || value === undefined || value === "") return {};
  const pairs: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((v) => {
        const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
        return [String(o.serviceSourceId ?? o.serviceId ?? ""), o.hours];
      })
    : typeof value === "object"
      ? Object.entries(value as Record<string, unknown>)
      : [];
  if (!Array.isArray(value) && typeof value !== "object") return "Service budgets must be a list";
  if (pairs.length > 500) return "Too many service budgets";
  const out: Record<string, number> = {};
  for (const [id, hours] of pairs) {
    const sid = id.trim();
    if (!sid || sid.length > 200) return "Each service budget needs a service";
    if (hours === null || hours === undefined || hours === "") continue;
    const h = num(hours);
    if (!Number.isFinite(h) || h < 0 || h > MAX_SERVICE_BUDGET_HOURS)
      return `A service budget must be between 0 and ${MAX_SERVICE_BUDGET_HOURS} hours`;
    if (h > 0) out[sid] = round2(h);
  }
  return out;
}
