/**
 * One "Uncategorized Expenses" row in reports (#315). An expense can be uncategorized several ways:
 * no category, FreshBooks' imported "Uncategorized Expenses" category, the "Uncategorized" category
 * bank imports create, or a Reconcile "Expense refund" with no category. All of them are reported
 * together under this label, as FreshBooks does.
 */
export const UNCATEGORIZED_LABEL = "Uncategorized Expenses";

/** A category name with its runs of whitespace (non-breaking spaces too) collapsed to one space. */
function normalizedName(name: string | null | undefined): string {
  return (name ?? "").replaceAll(/\s+/g, " ").trim();
}

/**
 * True for a category named Uncategorized, Uncategorised or Uncategorized Expense(s), ignoring case
 * and extra or non-breaking spaces (#763).
 */
export function isUncategorizedName(name: string | null | undefined): boolean {
  return /^uncategori[sz]ed(?: expenses?)?$/i.test(normalizedName(name));
}

/**
 * The one "Uncategorized Expenses" category (#430) among `categories`: a category with an
 * Uncategorized name that isn't deleted, preferring one named exactly "Uncategorized Expenses",
 * then one that isn't hidden, then the first. Null when there is none.
 */
export function canonicalUncategorized<
  T extends { category?: string | null; visibilityState?: number | null },
>(categories: readonly T[]): T | null {
  const candidates = categories.filter(
    (c) => (c.visibilityState ?? 0) !== 1 && isUncategorizedName(c.category),
  );
  const rank = (c: T) =>
    (normalizedName(c.category).toLowerCase() === UNCATEGORIZED_LABEL.toLowerCase() ? 0 : 2) +
    ((c.visibilityState ?? 0) === 0 ? 0 : 1);
  let best: T | null = null;
  for (const c of candidates) if (!best || rank(c) < rank(best)) best = c;
  return best;
}

/**
 * A category picker lists Uncategorized Expenses once (#430): the categories without the ones
 * named Uncategorized, plus the value of the single "Uncategorized Expenses" choice. That value is
 * the selected category when it is one of them (so saving keeps it), else "" (no category).
 * `canonicalId` is the category to use when a choice must be a category (bulk edit).
 */
export function foldUncategorized<T>(
  items: readonly T[],
  nameOf: (item: T) => string | null | undefined,
  idOf: (item: T) => string,
  selected?: string | null,
): { items: T[]; uncategorizedValue: string; canonicalId: string | null } {
  const folded = items.filter((item) => isUncategorizedName(nameOf(item)));
  const selectedFolded = Boolean(selected) && folded.some((item) => idOf(item) === selected);
  const canonical =
    folded.find(
      (item) => normalizedName(nameOf(item)).toLowerCase() === UNCATEGORIZED_LABEL.toLowerCase(),
    ) ?? folded[0];
  return {
    items: items.filter((item) => !isUncategorizedName(nameOf(item))),
    uncategorizedValue: selectedFolded ? String(selected) : "",
    canonicalId: canonical ? idOf(canonical) : null,
  };
}
