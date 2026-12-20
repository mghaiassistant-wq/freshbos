/**
 * Save, Send and Charge stop while a number field refuses its text (a DecimalInput or MoneyInput
 * with a pasted "77.777" in a 2-decimal field, a refused key): the field gets focus and the reason
 * is said, so nothing is saved from an amount the person can see is wrong (#717).
 *
 * apiSend runs this check before every change it sends, for the form of the control that started
 * it; a save that calls fetch itself calls assertNoRefusedAmount first.
 */

/** Thrown when a save is stopped by a refused number field. Its message says what to fix. */
export class RefusedAmountError extends Error {
  field: HTMLInputElement;
  constructor(field: HTMLInputElement, reason: string) {
    super(`Fix the highlighted field first: ${reason}`);
    this.name = "RefusedAmountError";
    this.field = field;
  }
}

/** Where a save started from `from` looks for refused fields: its dialog, form or page. */
function scopeOf(from: Element | null): Element | null {
  if (!from || from === document.body || from === document.documentElement) {
    // A keyboard shortcut (nothing focused): the open dialog, else the page.
    const dialogs = document.querySelectorAll('[role="dialog"]');
    return dialogs[dialogs.length - 1] ?? document.querySelector("main");
  }
  return from.closest('[role="dialog"], form, main') ?? null;
}

/** The first number field in `scope` that refuses its text, or null. */
export function refusedAmountField(scope: Element | Document | null): HTMLInputElement | null {
  return scope?.querySelector<HTMLInputElement>("input[data-refused]") ?? null;
}

/**
 * Before a save: when a number field in the same dialog, form or page as `from` (the focused
 * control by default) refuses its text, focuses it and throws a RefusedAmountError that says why.
 */
export function assertNoRefusedAmount(
  from: Element | null = typeof document === "undefined" ? null : document.activeElement,
): void {
  if (typeof document === "undefined") return;
  const field = refusedAmountField(scopeOf(from));
  if (!field) return;
  const reason = field.dataset.refused || field.title || "it can't be saved as it is.";
  field.focus();
  field.scrollIntoView?.({ block: "center" });
  throw new RefusedAmountError(field, reason);
}

/**
 * assertNoRefusedAmount for a handler that shows its own error: the message to show (the field is
 * focused) when a save must stop, else null.
 */
export function stopForRefusedAmount(from?: Element | null): string | null {
  try {
    assertNoRefusedAmount(from);
    return null;
  } catch (err) {
    if (err instanceof RefusedAmountError) return err.message;
    throw err;
  }
}
