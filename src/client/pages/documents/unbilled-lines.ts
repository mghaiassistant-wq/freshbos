// The invoice editor's "Add Unbilled Time & Expenses" (FreshBooks: Add a Line → Import Unbilled Time,
// Expenses and Projects, https://support.freshbooks.com/hc/en-us/articles/231963968). The server
// works out the lines (generate_invoice with preview: true and includeExpenses), so the editor bills
// the same amounts as Generate Invoice; this turns them into editor lines.
import type { PaperLineItem } from "../../components/kit/PaperDocument";

/** A line the preview returns: time (lists time entries) or an expense (has expenseSourceId). */
export type UnbilledPreviewLine = {
  name: string;
  description?: string;
  qty: number;
  unitCost: number;
  amount?: number;
  modernTimeEntries?: string[];
  projectSourceId?: string | null;
  expenseSourceId?: string | null;
  rateSource?: string;
};

export type UnbilledCandidate = {
  key: string;
  kind: "time" | "expense";
  line: UnbilledPreviewLine;
  amount: number;
};

/**
 * The time and expense lines that can still be added: those whose time or expense the invoice
 * doesn't already bill (it's on a line now, or was on one when the invoice was opened).
 */
export function unbilledCandidates(
  timeLines: UnbilledPreviewLine[],
  expenseLines: UnbilledPreviewLine[],
  current: PaperLineItem[],
): UnbilledCandidate[] {
  const billedTime = new Set(current.flatMap((l) => l.modernTimeEntries ?? []));
  const billedExpenses = new Set(current.map((l) => l.expenseSourceId).filter(Boolean));
  // A flat-rate project's line with no time on it: the project's price, billed by its project link.
  const flatOnInvoice = new Set(
    current
      .filter((l) => l.projectSourceId && !(l.modernTimeEntries ?? []).length && !l.expenseSourceId)
      .map((l) => l.projectSourceId),
  );
  const out: UnbilledCandidate[] = [];
  for (const l of timeLines) {
    const ids = l.modernTimeEntries ?? [];
    // A flat-rate project with no unbilled time still bills its price, as Generate Invoice does.
    const flatWithoutTime = ids.length === 0 && l.rateSource === "flat" && !!l.projectSourceId;
    if (flatWithoutTime) {
      if (flatOnInvoice.has(l.projectSourceId!)) continue;
    } else if (ids.length === 0 || ids.some((id) => billedTime.has(id))) continue;
    out.push({
      key: flatWithoutTime ? `flat:${l.projectSourceId}` : `time:${ids.join(",")}`,
      kind: "time",
      line: l,
      amount: l.amount ?? l.qty * l.unitCost,
    });
  }
  for (const l of expenseLines) {
    if (!l.expenseSourceId || billedExpenses.has(l.expenseSourceId)) continue;
    out.push({
      key: `expense:${l.expenseSourceId}`,
      kind: "expense",
      line: l,
      amount: l.amount ?? l.qty * l.unitCost,
    });
  }
  return out;
}

/** Editor lines for the picked candidates, keeping the links the server bills them by. */
export function candidatesToPaperLines(picked: UnbilledCandidate[], now = Date.now()) {
  return picked.map((c, i): PaperLineItem => ({
    id: `line-${now}-u${i}`,
    name: c.line.name,
    description: c.line.description ?? "",
    rate: c.line.unitCost,
    qty: c.line.qty,
    lineTotal: c.amount,
    modernTimeEntries: c.kind === "time" ? [...(c.line.modernTimeEntries ?? [])] : [],
    ...(c.line.projectSourceId ? { projectSourceId: c.line.projectSourceId } : {}),
    ...(c.kind === "expense" && c.line.expenseSourceId
      ? { expenseSourceId: c.line.expenseSourceId }
      : {}),
  }));
}

/** Replaces the editor's single empty starter line, else appends. */
export function appendLines(current: PaperLineItem[], added: PaperLineItem[]): PaperLineItem[] {
  const blank = (l: PaperLineItem) =>
    !l.name && !l.description && !l.rate && !(l.modernTimeEntries?.length || l.expenseSourceId);
  return current.length === 1 && blank(current[0]) ? added : [...current, ...added];
}
