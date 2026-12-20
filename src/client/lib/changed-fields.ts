/**
 * The fields of an edit form's body that differ from what the form opened with. An edit sends only
 * these, so a value shown from a cached list (and changed elsewhere since) isn't written back over
 * the newer one just because it was on the form (#427).
 */
export function changedFields<T extends Record<string, unknown>>(
  before: Partial<T>,
  after: T,
): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(after) as Array<keyof T>) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null))
      out[key] = after[key];
  }
  return out;
}
