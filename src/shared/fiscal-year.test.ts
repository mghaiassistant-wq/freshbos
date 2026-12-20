import { describe, expect, it } from "vite-plus/test";
import {
  fiscalMonthLabels,
  fiscalPeriod,
  fiscalStartOf,
  periodMonths,
  fiscalStartFromEnd,
  fiscalStartMonthFromEnd,
  fiscalYearLabel,
  fiscalYearOf,
  fiscalYearRange,
  fiscalYearStartOf,
  isValidFiscalYearEnd,
  parseFiscalYearEndDay,
  parseFiscalYearEndMonth,
} from "./fiscal-year";

describe("fiscal year", () => {
  it("reads every stored form of the fiscal year end", () => {
    expect(parseFiscalYearEndMonth("June 30")).toBe(6);
    expect(parseFiscalYearEndMonth("Jun 30")).toBe(6);
    expect(parseFiscalYearEndMonth("september")).toBe(9);
    expect(parseFiscalYearEndMonth("06")).toBe(6);
    expect(parseFiscalYearEndMonth("06-30")).toBe(6);
    expect(parseFiscalYearEndMonth("2026-03-31")).toBe(3);
    expect(parseFiscalYearEndMonth("13")).toBeNull();
    expect(parseFiscalYearEndMonth("Ju 30")).toBeNull();
    expect(parseFiscalYearEndMonth("")).toBeNull();
    expect(parseFiscalYearEndDay("June 30")).toBe(30);
    expect(parseFiscalYearEndDay("06-15")).toBe(15);
    expect(parseFiscalYearEndDay("June")).toBeNull();
  });

  it("derives the start month, ranges and labels", () => {
    expect(fiscalStartMonthFromEnd(6)).toBe(7);
    expect(fiscalStartMonthFromEnd(12)).toBe(1);
    expect(fiscalStartMonthFromEnd(null)).toBe(1);
    expect(fiscalYearOf("2026-12-16", 7)).toBe(2026);
    expect(fiscalYearOf("2026-03-01", 7)).toBe(2025);
    expect(fiscalYearOf("2026-03-01", 1)).toBe(2026);
    expect(fiscalYearRange(2026, 7)).toEqual({ start: "2026-07-01", end: "2027-06-30" });
    expect(fiscalYearRange(2024, 3)).toEqual({ start: "2024-03-01", end: "2025-02-28" });
    expect(fiscalYearRange(2026, 1)).toEqual({ start: "2026-01-01", end: "2026-12-31" });
    expect(fiscalMonthLabels(7)[0]).toBe("Jul");
    expect(fiscalMonthLabels(7)[11]).toBe("Jun");
    expect(fiscalYearLabel(2026, 7)).toBe("2026–27");
    expect(fiscalYearLabel(2026, 1)).toBe("2026");
  });

  it("honours a fiscal year end that isn't a month end (QA round 2, bug 12)", () => {
    // A month end starts the next month on the 1st; February's 28th and 29th are both its end.
    expect(fiscalStartFromEnd(12, 31)).toEqual({ month: 1, day: 1 });
    expect(fiscalStartFromEnd(6, 30)).toEqual({ month: 7, day: 1 });
    expect(fiscalStartFromEnd(2, 28)).toEqual({ month: 3, day: 1 });
    expect(fiscalStartFromEnd(2, 29)).toEqual({ month: 3, day: 1 });
    expect(fiscalStartFromEnd(12, 30)).toEqual({ month: 12, day: 31 });
    expect(fiscalStartFromEnd(6, 15)).toEqual({ month: 6, day: 16 });
    // December 30: the year runs Dec 31 to Dec 30.
    expect(fiscalYearRange(2022, 12, 31)).toEqual({ start: "2022-12-31", end: "2023-12-30" });
    expect(fiscalYearOf("2022-12-30", 12, 31)).toBe(2021);
    expect(fiscalYearOf("2022-12-31", 12, 31)).toBe(2022);
    expect(fiscalYearStartOf("2022-12-30", 12, 31)).toBe("2021-12-31");
    expect(fiscalYearStartOf("2022-03-31", 1, 1)).toBe("2022-01-01");
    expect(fiscalYearRange(2026, 6, 16)).toEqual({ start: "2026-06-16", end: "2027-06-15" });
    expect(fiscalYearLabel(2022, 12, 31)).toBe("2022–23");
  });

  it("validates the end day against its month", () => {
    expect(isValidFiscalYearEnd(12, 31)).toBe(true);
    expect(isValidFiscalYearEnd(2, 29)).toBe(true);
    expect(isValidFiscalYearEnd(2, 30)).toBe(false);
    expect(isValidFiscalYearEnd(6, 31)).toBe(false);
    expect(isValidFiscalYearEnd(6, 0)).toBe(false);
    expect(isValidFiscalYearEnd(13, 1)).toBe(false);
  });
});

describe("fiscal periods (one helper for the reports and the dashboard)", () => {
  it("a December 30 year end: the year starts December 31, not December 1", () => {
    const fiscal = fiscalStartOf({ fiscalYearStartMonth: 12, fiscalYearStartDay: 31 });
    expect(fiscalPeriod("2026-12-19", fiscal)).toEqual({
      year: 2025,
      start: "2025-12-31",
      end: "2026-12-30",
    });
    expect(fiscalPeriod("2026-12-31", fiscal).year).toBe(2026);
    expect(fiscalStartOf({})).toEqual({ month: 1, day: 1 });
  });

  it("splits a period into months on its start day, named by the month most days are in", () => {
    const calendar = periodMonths("2026-01-01", "2026-12-31")!;
    expect(calendar.map((m) => [m.label, m.start, m.end]).slice(0, 2)).toEqual([
      ["Jan", "2026-01-01", "2026-01-31"],
      ["Feb", "2026-02-01", "2026-02-28"],
    ]);
    const dec31 = periodMonths("2025-12-31", "2026-12-30")!;
    expect(dec31).toHaveLength(12);
    expect(dec31[0]).toMatchObject({ label: "Jan", start: "2025-12-31", end: "2026-01-30" });
    expect(dec31[1]).toMatchObject({ label: "Feb", start: "2026-01-31", end: "2026-02-27" });
    expect(dec31[11]).toMatchObject({ label: "Dec", start: "2026-11-30", end: "2026-12-30" });
    const jun20 = periodMonths("2026-06-20", "2027-06-19")!;
    expect(jun20.map((m) => m.label)).toEqual(fiscalMonthLabels(6, 20));
    expect(jun20[0].label).toBe("Jul");
    expect(fiscalMonthLabels(12, 31)[0]).toBe("Jan");
    expect(fiscalMonthLabels(7)[0]).toBe("Jul");
    // Not 2 to 12 months: no monthly columns.
    expect(periodMonths("2026-01-01", "2026-01-31")).toBeNull();
    expect(periodMonths("2025-12-01", "2026-12-31")).toBeNull();
  });
});
