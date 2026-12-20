// #352: Revenue Streams and Spending add up to the report's total, with an "Other" row for the rest.
import { describe, expect, it } from "vite-plus/test";
import { revenueStreamsOf, topWithOther } from "./dashboard-data";

describe("topWithOther", () => {
  it("keeps the top rows and puts the rest in Other, so percentages reach 100", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ name: `Cat ${i}`, amount: 10 + i }));
    const total = rows.reduce((s, r) => s + r.amount, 0);
    const out = topWithOther(rows, total, 6);
    expect(out).toHaveLength(7);
    expect(out[6]).toMatchObject({ name: "Other", amount: 21, other: true });
    expect(out.reduce((s, r) => s + r.pct, 0)).toBeCloseTo(100, 6);
  });

  it("has no Other row when everything fits", () => {
    expect(topWithOther([{ name: "A", amount: 5 }], 5, 6)).toEqual([
      { name: "A", amount: 5, pct: 100 },
    ]);
  });
});

describe("revenueStreamsOf", () => {
  const line = (label: string, amount: number) => ({
    label,
    cells: [amount],
    kind: "line",
    clickable: true,
  });

  it("puts a client below zero on its own row, and the percentages add up to 100", () => {
    const report = {
      currency: "CAD",
      rows: [
        ...[700, 600, 500, 400, 300, 200].map((a, i) => line(`Client ${i}`, a)),
        line("Client minus", -50),
        { label: "Total Revenue (CAD)", cells: [2650], kind: "total" },
      ],
    };
    const { list, total } = revenueStreamsOf(report);
    expect(total).toBe(2650);
    expect(list).toHaveLength(7);
    expect(list[0].pct).toBeCloseTo((700 / 2650) * 100, 6);
    expect(list[5]).toMatchObject({ name: "Other", amount: 200, other: true });
    expect(list[6]).toMatchObject({ name: "Client minus", amount: -50 });
    expect(list[6].pct).toBeCloseTo((-50 / 2650) * 100, 6);
    expect(list.reduce((s, r) => s + r.amount, 0)).toBe(2650);
    expect(list.reduce((s, r) => s + r.pct, 0)).toBeCloseTo(100, 6);
  });

  // #660: 100 and 50 above zero and one client at -30 showed 83% and 42% (125%).
  it("adds up to 100% with five clients or fewer and one below zero", () => {
    const report = {
      currency: "USD",
      rows: [
        line("Acme Inc.", 100),
        line("Globex", 50),
        line("Initech", -30),
        { label: "Total Revenue (USD)", cells: [120], kind: "total" },
      ],
    };
    const { list, total } = revenueStreamsOf(report);
    expect(total).toBe(120);
    expect(list.map((r) => r.name)).toEqual(["Acme Inc.", "Globex", "Initech"]);
    expect(list.map((r) => Math.round(r.pct * 10) / 10)).toEqual([83.3, 41.7, -25]);
    expect(list.reduce((s, r) => s + r.pct, 0)).toBeCloseTo(100, 6);
  });
});
