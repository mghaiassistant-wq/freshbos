import type { ReactNode } from "react";

/**
 * A row's amount and status, repeated under its first cell on narrow screens (#523). A phone shows
 * only the first column or two of a wide list, so without this the amount and status sit past the
 * right edge. Hidden from screen readers: the row's own Amount / Status cell already reads them.
 */
export function NarrowRowSummary({ children }: { children: ReactNode }) {
  return (
    <div className="list-narrow-summary" aria-hidden="true">
      {children}
    </div>
  );
}
