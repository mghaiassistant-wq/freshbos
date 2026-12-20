import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_REVIEW,
  hoursLabel,
  rangeDates,
  rankClientsForInvoicing,
  reviewBody,
  reviewError,
  reviewForProject,
  summaryParams,
  timeFiguresLabel,
  toggleProject,
} from "./generate-invoice-review";
import type { UnbilledClientSummary } from "./generate-invoice-review";

const summary = (clientSourceId: string, v: Partial<UnbilledClientSummary>) =>
  ({
    clientSourceId,
    currencyCode: "USD",
    seconds: 0,
    amount: 0,
    entries: 0,
    unratedSeconds: 0,
    expenseCount: 0,
    expenseAmount: 0,
    expensesOtherCurrency: 0,
    projects: [],
    ...v,
  }) satisfies UnbilledClientSummary;

describe("date ranges", () => {
  it("this month, last month (across a year), custom and all time", () => {
    expect(rangeDates({ ...DEFAULT_REVIEW, range: "this_month" }, "2026-02-14")).toEqual({
      dateFrom: "2026-02-01",
      dateTo: "2026-02-28",
    });
    expect(rangeDates({ ...DEFAULT_REVIEW, range: "last_month" }, "2026-01-05")).toEqual({
      dateFrom: "2025-12-01",
      dateTo: "2025-12-31",
    });
    expect(rangeDates({ ...DEFAULT_REVIEW, range: "last_month" }, "2024-03-31")).toEqual({
      dateFrom: "2024-02-01",
      dateTo: "2024-02-29",
    });
    expect(
      rangeDates({ ...DEFAULT_REVIEW, range: "custom", from: "2026-01-10", to: "" }, "2026-12-18"),
    ).toEqual({ dateFrom: "2026-01-10", dateTo: "" });
    expect(rangeDates(DEFAULT_REVIEW, "2026-12-18")).toEqual({ dateFrom: "", dateTo: "" });
  });

  it("refuses a custom range that ends before it starts, and no projects", () => {
    expect(
      reviewError({ ...DEFAULT_REVIEW, range: "custom", from: "2026-02-01", to: "2026-01-01" }),
    ).toMatch(/start date/);
    expect(reviewError({ ...DEFAULT_REVIEW, projects: [] })).toMatch(/project/);
    expect(reviewError(DEFAULT_REVIEW)).toBe("");
  });
});

describe("the review body", () => {
  it("sends the range, the picked projects and the expense choice", () => {
    expect(
      reviewBody(
        "c-1",
        { ...DEFAULT_REVIEW, range: "last_month", projects: ["p-1", ""], expenses: "projects" },
        "2026-12-18",
      ),
    ).toEqual({
      clientSourceId: "c-1",
      dateFrom: "2026-11-01",
      dateTo: "2026-11-30",
      projectSourceIds: ["p-1", ""],
      includeExpenses: "projects",
      format: "detailed",
    });
    // Every project: no list, so time on any project is billed.
    expect(reviewBody("c-1", DEFAULT_REVIEW, "2026-12-18")).toEqual({
      clientSourceId: "c-1",
      includeExpenses: "all",
      format: "detailed",
    });
  });

  it("from a project: only that project and its expenses", () => {
    expect(reviewForProject("p-1")).toMatchObject({ projects: ["p-1"], expenses: "projects" });
  });

  it("toggles projects, back to every project when all are ticked", () => {
    const keys = ["p-1", "p-2", ""];
    const one = toggleProject(DEFAULT_REVIEW, "p-2", keys);
    expect(one).toEqual(["p-1", ""]);
    expect(toggleProject({ ...DEFAULT_REVIEW, projects: one }, "p-2", keys)).toBeNull();
  });
});

describe("the client step", () => {
  it("lists clients with something to bill first, each group by name", () => {
    const clients = [
      { sourceId: "a", name: "Acme Inc." },
      { sourceId: "b", name: "Beta LLC" },
      { sourceId: "z", name: "Zed Co." },
      { sourceId: "y", name: "Yonder" },
    ];
    const ranked = rankClientsForInvoicing(
      clients,
      [
        summary("z", { entries: 1, seconds: 3600, amount: 100 }),
        summary("y", { expenseCount: 1, expenseAmount: 10 }),
      ],
      (c) => c.name,
    );
    expect(ranked.map((r) => r.client.sourceId)).toEqual(["y", "z", "a", "b"]);
    expect(ranked[1].summary?.amount).toBe(100);
    expect(ranked[2].summary).toBeUndefined();
  });

  it("shows hours as h and m", () => {
    expect(hoursLabel(9000)).toBe("2h 30m");
    expect(hoursLabel(3599)).toBe("1h 00m");
    expect(hoursLabel(0)).toBe("0h 00m");
  });
});

describe("client and project figures (#242)", () => {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  it("says time with no rate has no rate instead of $0.00", () => {
    expect(
      timeFiguresLabel({ seconds: 7200, amount: 0, entries: 2, unratedSeconds: 7200 }, usd),
    ).toBe("2h 00m has no rate");
    expect(
      timeFiguresLabel({ seconds: 9000, amount: 50, entries: 3, unratedSeconds: 7200 }, usd),
    ).toBe("0h 30m · $50.00 · 2h 00m has no rate");
    expect(
      timeFiguresLabel({ seconds: 3600, amount: 100, entries: 1, unratedSeconds: 0 }, usd),
    ).toBe("1h 00m · $100.00");
  });

  it("shows a flat-rate project with no time at its price", () => {
    expect(timeFiguresLabel({ seconds: 0, amount: 500, entries: 0, unratedSeconds: 0 }, usd)).toBe(
      "$500.00 flat rate",
    );
    expect(timeFiguresLabel({ seconds: 0, amount: 0, entries: 0, unratedSeconds: 0 }, usd)).toBe(
      "",
    );
    // Time with no rate on a flat-rate project: the price still shows (#684).
    expect(
      timeFiguresLabel({ seconds: 5400, amount: 500, entries: 1, unratedSeconds: 5400 }, usd),
    ).toBe("$500.00 flat rate · 1h 30m has no rate");
  });

  it("asks unbilled_summary for the review's date range and format", () => {
    expect(
      summaryParams({ ...DEFAULT_REVIEW, range: "last_month", format: "grouped" }, "2026-12-18"),
    ).toEqual({ dateFrom: "2026-11-01", dateTo: "2026-11-30", format: "grouped" });
    expect(summaryParams(DEFAULT_REVIEW, "2026-12-18")).toEqual({ format: "detailed" });
  });
});
