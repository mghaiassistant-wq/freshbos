import { describe, expect, it } from "vite-plus/test";
import { expenseBilledAmount, unbilledExpenseLines } from "../../../shared/project-expenses";
import { appendLines, candidatesToPaperLines, unbilledCandidates } from "./unbilled-lines";

const time = {
  name: "Website",
  description: "Logged time on 2026-12-01",
  qty: 2,
  unitCost: 100,
  amount: 200,
  modernTimeEntries: ["te-1"],
  projectSourceId: "p-web",
};
const expense = {
  name: "Paper Co",
  description: "2026-12-02",
  qty: 1,
  unitCost: 61.6,
  expenseSourceId: "501",
};

describe("unbilledCandidates", () => {
  it("lists time and expenses the invoice doesn't already bill", () => {
    const all = unbilledCandidates([time], [expense], []);
    expect(all.map((c) => [c.kind, c.amount])).toEqual([
      ["time", 200],
      ["expense", 61.6],
    ]);
    const onInvoice = unbilledCandidates(
      [time],
      [expense],
      [
        { name: "x", rate: 1, qty: 1, modernTimeEntries: ["te-1"] },
        { name: "y", rate: 1, qty: 1, expenseSourceId: "501" },
      ],
    );
    expect(onInvoice).toEqual([]);
  });

  it("offers a flat-rate project with no unbilled time, as Generate Invoice bills it", () => {
    // The preview's line for a flat-rate project with no time: its price, linked to the project.
    const flat = {
      name: "Acme Site",
      description: "Flat-rate project",
      qty: 1,
      unitCost: 2500,
      amount: 2500,
      modernTimeEntries: [],
      projectSourceId: "p-flat",
      rateSource: "flat",
    };
    const all = unbilledCandidates([flat, time], [], []);
    expect(all.map((c) => [c.key, c.amount])).toEqual([
      ["flat:p-flat", 2500],
      ["time:te-1", 200],
    ]);
    expect(candidatesToPaperLines(all, 1)[0]).toMatchObject({
      name: "Acme Site",
      rate: 2500,
      lineTotal: 2500,
      modernTimeEntries: [],
      projectSourceId: "p-flat",
    });
    // Once its line is on the invoice it isn't offered again.
    const again = unbilledCandidates(
      [flat, time],
      [],
      [{ name: "Acme Site", rate: 2500, qty: 1, modernTimeEntries: [], projectSourceId: "p-flat" }],
    );
    expect(again.map((c) => c.key)).toEqual(["time:te-1"]);
    // A time line without entries that isn't a flat-rate project is still left out.
    expect(unbilledCandidates([{ ...flat, rateSource: "project" }], [], [])).toEqual([]);
  });

  it("keeps the links on the editor lines and replaces the empty starter line", () => {
    const lines = candidatesToPaperLines(unbilledCandidates([time], [expense], []), 1);
    expect(lines).toEqual([
      {
        id: "line-1-u0",
        name: "Website",
        description: "Logged time on 2026-12-01",
        rate: 100,
        qty: 2,
        lineTotal: 200,
        modernTimeEntries: ["te-1"],
        projectSourceId: "p-web",
      },
      {
        id: "line-1-u1",
        name: "Paper Co",
        description: "2026-12-02",
        rate: 61.6,
        qty: 1,
        lineTotal: 61.6,
        modernTimeEntries: [],
        expenseSourceId: "501",
      },
    ]);
    const blank = { id: "line-1", name: "", description: "", rate: 0, qty: 1 };
    expect(appendLines([blank], lines)).toEqual(lines);
    const filled = { ...blank, name: "Consulting", rate: 50 };
    expect(appendLines([filled], lines)).toEqual([filled, ...lines]);
  });
});

describe("unbilledExpenseLines", () => {
  it("bills billable, unbilled expenses in the currency, with markup", () => {
    const { lines, otherCurrency } = unbilledExpenseLines(
      [
        { source_id: "1", billable: 1, status: 1, amount: "56", markup_percent: "10" },
        { source_id: "2", billable: 1, status: 1, amount: "5", currency_code: "EUR" },
        { source_id: "3", billable: 1, status: 2, amount: "5", invoice_source_id: "9" },
        { source_id: "4", billable: 0, status: 0, amount: "5" },
        { source_id: "5", billable: 1, status: 1, amount: "5", visibility_state: 1 },
      ],
      "USD",
    );
    expect(lines.map((l) => [l.expenseSourceId, l.unitCost])).toEqual([["1", 61.6]]);
    expect(otherCurrency).toBe(1);
    expect(expenseBilledAmount({ amount: "217.00", markup_percent: "10" })).toBe(238.7);
  });
});
