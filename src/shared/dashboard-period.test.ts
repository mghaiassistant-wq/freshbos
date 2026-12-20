import { describe, expect, it } from "vite-plus/test";
import {
  chartBuckets,
  customPeriod,
  isPeriod,
  parseCustomPeriod,
  resolvePeriod,
} from "./dashboard-period";

const CAL = { month: 1, day: 1 };
const JULY = { month: 7, day: 1 };

describe("dashboard periods (#565)", () => {
  it("resolves FreshBooks' presets on a calendar year", () => {
    const today = "2026-05-14";
    expect(resolvePeriod("thisMonth", today, CAL)).toEqual({
      start: "2026-05-01",
      end: "2026-05-31",
    });
    expect(resolvePeriod("lastMonth", "2026-01-10", CAL)).toEqual({
      start: "2025-12-01",
      end: "2025-12-31",
    });
    expect(resolvePeriod("thisQuarter", today, CAL)).toEqual({
      start: "2026-04-01",
      end: "2026-06-30",
    });
    expect(resolvePeriod("lastQuarter", "2026-02-01", CAL)).toEqual({
      start: "2025-10-01",
      end: "2025-12-31",
    });
    expect(resolvePeriod("thisYear", today, CAL)).toEqual({
      start: "2026-01-01",
      end: "2026-12-31",
    });
    expect(resolvePeriod("lastYear", today, CAL)).toEqual({
      start: "2025-01-01",
      end: "2025-12-31",
    });
    expect(resolvePeriod("all", today, CAL)).toBeNull();
  });

  it("uses fiscal years and quarters", () => {
    expect(resolvePeriod("thisQuarter", "2026-08-03", JULY)).toEqual({
      start: "2026-07-01",
      end: "2026-09-30",
    });
    expect(resolvePeriod("lastQuarter", "2026-08-03", JULY)).toEqual({
      start: "2026-04-01",
      end: "2026-06-30",
    });
    expect(resolvePeriod("thisYear", "2026-03-01", JULY)).toEqual({
      start: "2025-07-01",
      end: "2026-06-30",
    });
    expect(resolvePeriod("2024", "2026-03-01", JULY)).toEqual({
      start: "2024-07-01",
      end: "2025-06-30",
    });
  });

  it("reads and checks custom ranges", () => {
    const p = customPeriod("2026-01-15", "2026-03-10");
    expect(isPeriod(p)).toBe(true);
    expect(parseCustomPeriod(p)).toEqual({ start: "2026-01-15", end: "2026-03-10" });
    expect(parseCustomPeriod("custom:2026-03-10:2026-01-15")).toBeNull();
    expect(parseCustomPeriod("custom:2026-02-30:2026-03-01")).toBeNull();
    expect(isPeriod("nextYear")).toBe(false);
  });

  it("lays out chart bars by month or quarter, from any start day", () => {
    const year = { start: "2026-01-01", end: "2026-12-31" };
    expect(chartBuckets(year, "month").map((b) => b.label)).toHaveLength(12);
    expect(chartBuckets(year, "quarter").map((b) => b.label)).toEqual([
      "Jan–Mar",
      "Apr–Jun",
      "Jul–Sep",
      "Oct–Dec",
    ]);
    const odd = chartBuckets({ start: "2025-11-15", end: "2026-02-10" }, "month");
    expect(odd.map((b) => [b.label, b.start, b.end])).toEqual([
      ["Nov 25", "2025-11-15", "2025-12-14"],
      ["Dec 25", "2025-12-15", "2026-01-14"],
      ["Jan 26", "2026-01-15", "2026-02-10"],
    ]);
    expect(chartBuckets({ start: "2000-01-01", end: "2026-01-01" }, "month")).toEqual([]);
  });
});
