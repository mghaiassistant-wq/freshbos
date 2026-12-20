import { describe, expect, it } from "vite-plus/test";
import { profitabilityFigures } from "./project-reports";
import { projectBilledByCurrency } from "./projects";

describe("a project's figures across currencies (#682)", () => {
  it("lists each invoice currency, the project's own first", () => {
    const p = {
      sourceId: "p-1",
      billedAmount: "273.33",
      rawJson: { billed_by_currency: { EUR: 10, USD: 263.33 } },
    } as never;
    expect(projectBilledByCurrency(p, "USD")).toEqual([
      { currency: "USD", amount: 263.33 },
      { currency: "EUR", amount: 10 },
    ]);
    expect(projectBilledByCurrency(p, "EUR")[0]).toEqual({ currency: "EUR", amount: 10 });
    // Not totalled by currency yet: the one total, in the project's currency.
    expect(
      projectBilledByCurrency({ sourceId: "p-2", billedAmount: "50" } as never, "USD"),
    ).toEqual([{ currency: "USD", amount: 50 }]);
  });

  it("reads Project Profitability's total: revenue, expenses, labour and net profit", () => {
    expect(
      profitabilityFigures({
        rows: [
          { kind: "line", cells: ["Acme Inc.", "1.0h", 0, 0, 80, -80, "—"] },
          { kind: "total", cells: ["", "1.0h", 0, 0, 80, -80, "—"] },
        ],
      }),
    ).toEqual({ revenue: 0, expenses: 0, labour: 80, profit: -80 });
    expect(profitabilityFigures(undefined)).toBeNull();
  });
});
