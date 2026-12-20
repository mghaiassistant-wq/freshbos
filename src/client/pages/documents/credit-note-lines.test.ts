import { describe, expect, it } from "vite-plus/test";
import {
  creditDraftProblem,
  creditDraftToApiLines,
  creditDraftTotals,
  creditNotePreviewLines,
  creditNoteToDrafts,
  emptyCreditLine,
} from "./credit-note-lines";

const line = (over: Partial<ReturnType<typeof emptyCreditLine>> = {}) => ({
  ...emptyCreditLine("l1"),
  name: "Design refund",
  rate: "200",
  taxName1: "GST",
  taxPercent1: 5,
  taxName2: "PST",
  taxPercent2: 7,
  ...over,
});

describe("New Credit Note lines", () => {
  it("adds each line's taxes like an invoice (200 + GST 10 + PST 14 = 224)", () => {
    const totals = creditDraftTotals([line()]);
    expect(totals.subtotal).toBe(200);
    expect(totals.taxes.map((t) => [t.name, t.amount])).toEqual([
      ["GST", 10],
      ["PST", 14],
    ]);
    expect(totals.total).toBe(224);
  });

  it("compounds a compound second tax on the line plus the first", () => {
    const totals = creditDraftTotals(
      [line({ rate: "2000", taxName2: "QST", taxPercent2: 9.975 })],
      (n) => n === "QST",
    );
    expect(totals.total).toBe(2309.48);
  });

  it("sends lines with names and percents the API taxes", () => {
    const [api] = creditDraftToApiLines([line(), emptyCreditLine("blank")], "USD");
    expect(creditDraftToApiLines([line(), emptyCreditLine("blank")], "USD")).toHaveLength(1);
    expect(api).toMatchObject({
      name: "Design refund",
      qty: 1,
      unitCost: 200,
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "PST",
      taxPercent2: 7,
    });
  });

  it("refuses an empty credit, a zero rate and the same tax twice", () => {
    expect(creditDraftProblem([emptyCreditLine("x")])).toMatch(/Add a line/);
    expect(creditDraftProblem([line({ rate: "0" })])).toMatch(/rate/);
    expect(creditDraftProblem([line({ taxName2: "gst", taxPercent2: 5 })])).toMatch(/same tax/);
    expect(creditDraftProblem([line()])).toBeNull();
  });
});

describe("credit note preview lines", () => {
  const fallback = { name: "Prepayment / Credit Note", description: "Credit" };

  it("shows the stored lines and taxes when they make the credit's amount", () => {
    const { lines, totals } = creditNotePreviewLines(
      {
        amount: "224.00",
        linesJson: [
          {
            name: "Design refund",
            qty: 1,
            unitCost: 200,
            taxName1: "GST",
            taxRate1: 5,
            taxName2: "PST",
            taxRate2: 7,
          },
        ],
      },
      fallback,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: "Design refund", taxPercent1: 5, taxPercent2: 7 });
    expect(totals.subtotal).toBe(200);
    expect(totals.taxes.map((t) => t.amount)).toEqual([10, 14]);
    expect(totals.total).toBe(224);
  });

  it("falls back to one line for the amount when there's no line detail", () => {
    const { lines, totals } = creditNotePreviewLines({ amount: "190.52", linesJson: [] }, fallback);
    expect(lines).toEqual([expect.objectContaining({ name: fallback.name, rate: 190.52 })]);
    expect(totals).toEqual({ subtotal: 190.52, taxes: [], total: 190.52 });
  });
});

describe("editing a saved credit note", () => {
  it("turns its stored lines back into form lines with their taxes", () => {
    const drafts = creditNoteToDrafts({
      amount: "112.00",
      linesJson: [
        {
          name: "Credit",
          qty: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: 5,
          taxName2: "PST",
          taxPercent2: 7,
        },
      ],
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      name: "Credit",
      qty: "1",
      rate: "100",
      taxName1: "GST",
      taxPercent1: 5,
      taxName2: "PST",
      taxPercent2: 7,
    });
    expect(creditDraftTotals(drafts).total).toBe(112);
  });

  it("makes one line for a credit without line detail", () => {
    const drafts = creditNoteToDrafts({ amount: "40.00", description: "Imported credit" });
    expect(drafts.map((d) => [d.rate, d.taxName1])).toEqual([["40", ""]]);
  });
});
